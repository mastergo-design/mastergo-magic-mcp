import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import axios from "axios";
import { isAllowedHttpUrl } from "./security";

const DOWNLOAD_TIMEOUT = 15_000;
const MAX_RETRIES = 2;
const DOWNLOAD_CONCURRENCY = 2;
const MAX_DOWNLOAD_SIZE = 50 * 1024 * 1024;

// CDN 可能用 200 返回错误页。按扩展名检查文件结构和结束标记，不信任响应头，也不解码像素。
function matchesDrawable(data: Buffer, ext: string): boolean {
  switch (ext) {
    case ".png": {
      if (data.length < 57 || data.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
          data.readUInt32BE(8) !== 13 || data.toString("latin1", 12, 16) !== "IHDR" ||
          !data.readUInt32BE(16) || !data.readUInt32BE(20)) return false;
      let hasPixels = false;
      for (let offset = 33; offset + 12 <= data.length;) {
        const size = data.readUInt32BE(offset);
        const type = data.toString("latin1", offset + 4, offset + 8);
        offset += size + 12;
        if (type === "IDAT" && size > 0) hasPixels = true;
        if (type === "IEND") return hasPixels && size === 0 && offset === data.length;
      }
      return false;
    }
    case ".jpg":
    case ".jpeg":
      return data.length >= 32 && data.toString("hex", 0, 3) === "ffd8ff" &&
        data.readUInt16BE(data.length - 2) === 0xffd9;
    case ".gif":
      return data.length >= 27 && ["GIF87a", "GIF89a"].includes(data.toString("latin1", 0, 6)) &&
        !!data.readUInt16LE(6) && !!data.readUInt16LE(8) && data[data.length - 1] === 0x3b;
    case ".webp":
      return data.length >= 26 && data.toString("latin1", 0, 4) === "RIFF" &&
        data.readUInt32LE(4) + 8 === data.length && data.toString("latin1", 8, 12) === "WEBP" &&
        ["VP8 ", "VP8L", "VP8X"].includes(data.toString("latin1", 12, 16)) &&
        data.readUInt32LE(16) + 20 <= data.length;
    default:
      return false;
  }
}

async function fetchImage(url: string): Promise<Buffer> {
  const check = isAllowedHttpUrl(url);
  if (!check.ok) throw new Error("Blocked unsafe image URL");
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const resp = await axios.get(url, {
        responseType: "arraybuffer",
        timeout: DOWNLOAD_TIMEOUT,
        maxRedirects: 5,
        beforeRedirect: (options) => {
          if (!options.href || !isAllowedHttpUrl(options.href).ok) throw new Error("Blocked unsafe image redirect");
        },
        maxContentLength: MAX_DOWNLOAD_SIZE,
      });
      return Buffer.isBuffer(resp.data) ? resp.data : Buffer.from(resp.data ?? []);
    } catch (err: any) {
      lastError = err;
      const status = err?.response?.status;
      if (status && status >= 400 && status < 500) throw lastError;
      if (attempt < MAX_RETRIES) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const pool = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(pool);
  return results;
}

// 原生解码器按需加载，避免缺少平台二进制时影响其他 MCP 工具。
const loadCodec = createRequire(__filename);
const MAX_PIXELS = 16_777_216;
interface HeicFrame {
  width: number;
  height: number;
  decode(): Promise<{ data: Uint8ClampedArray }>;
}

// 只处理出码服务内联的 SVG。libvips 会把小于半像素的边长取整为零。
// 保留 viewBox 与布局规格，等比增加采样像素，限制极端长宽比造成的内存开销。
function sampleSmallVector(svg: string): Buffer | undefined {
  const head = /^<svg\s[^>]*>/.exec(svg.slice(0, 1024))?.[0];
  if (!head || !/\sviewBox="/.test(head)) return;
  const width = Number(/\swidth="([^"]+)"/.exec(head)?.[1]);
  const height = Number(/\sheight="([^"]+)"/.exec(head)?.[1]);
  const edge = Math.min(width, height);
  if (!(edge > 0 && edge < 1)) return;
  const scale = 4 / edge;
  if (!(Math.max(width, height) * scale <= 4096)) throw new Error("Invalid subpixel SVG dimensions");
  const scaled = head.replace(/(\s(?:width|height))="([^"]+)"/g, (_, key, size) => `${key}="${Number(size) * scale}"`);
  return Buffer.from(scaled + svg.slice(head.length));
}

async function toPng(data: Buffer, checkAlpha = false): Promise<Buffer> {
  const sharp: typeof import("sharp") = loadCodec("sharp");
  const options = { limitInputPixels: MAX_PIXELS, failOn: "warning" as const };
  let png: Buffer;
  // 预编译 libvips 对 HEVC 支持不统一。先读尺寸，再解码主图，结束时释放 WASM 缓冲区。
  if (/^ftyp(heic|heix|hevc|hevx|mif1|msf1)$/.test(data.toString("latin1", 4, 12))) {
    const frames: HeicFrame[] & { dispose(): void } = await loadCodec("heic-decode").all({ buffer: data });
    try {
      const { width, height } = frames[0];
      if (!(width > 0 && height > 0 && width * height <= MAX_PIXELS)) throw new Error("Invalid HEIF size");
      const pixels = await frames[0].decode();
      png = await sharp(Buffer.from(pixels.data.buffer), { raw: { width, height, channels: 4 } }).png().toBuffer();
    } finally {
      frames.dispose();
    }
  } else {
    png = await sharp(data, options).rotate().png().toBuffer();
  }
  if (png.length > MAX_DOWNLOAD_SIZE || !matchesDrawable(png, ".png")) throw new Error("Invalid PNG output");
  if (checkAlpha) {
    const { channels } = await sharp(png, options).ensureAlpha().stats();
    if (channels[channels.length - 1].max === 0) throw new Error("Empty subpixel SVG after rasterization");
  }
  return png;
}

export function scopeKey(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

// 不覆盖未知文件或人工改动。内容完全相同的产物可复用，临时文件不能被构建系统当作资源读取。
export function writeGenerated(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), "." + randomUUID() + ".tmp");
  try {
    fs.writeFileSync(temp, data, { flag: "wx" });
    fs.linkSync(temp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    if (!fs.lstatSync(file).isFile() || !fs.readFileSync(file).equals(Buffer.from(data))) {
      throw new Error("Output conflict, existing file was preserved: " + file);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// 同一任务的清单允许刷新，写到临时文件后整体替换，避免截断或跟随已有文件软链。
export function writeManifest(file: string, value: object): void {
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

type Table = Record<string, string>;
export interface RenderResult {
  xml?: string;
  img?: Table;
  shape?: Table;
  svg?: Table;
  resources?: {
    img?: Table;
    vector?: Table;
    shape?: Table;
    svg?: Table;
    imageConversions?: Table;
    assetNodes?: Record<string, string[]>;
  };
  warnings?: string[];
  stats?: Record<string, unknown>;
}

type Asset = {
  name: string;
  source: string;
  kind: "shape" | "vector" | "image";
  content: string;
};

function planAssets(result: RenderResult, xml: boolean, ios: boolean): Asset[] {
  const resources = result.resources ?? {};
  const conversions = resources.imageConversions ?? {};
  const assets: Asset[] = [];
  const ids = new Set<string>();
  const add = (source: string, name: string, kind: Asset["kind"], content: string) => {
    const id = name.split(".")[0];
    if (ids.has(id) || typeof content !== "string" || !content) throw new Error("Invalid or duplicate drawable");
    ids.add(id);
    assets.push({ source, name, kind, content });
  };
  const vectors = ios ? resources.svg ?? result.svg : resources.vector;
  for (const [source, content] of Object.entries(vectors ?? {})) {
    if (!(ios ? /^[a-z][a-z0-9_]*\.svg$/ : /^[a-z][a-z0-9_]*\.xml$/).test(source)) throw new Error("Invalid icon name");
    add(source, ios ? source.replace(/\.svg$/, ".png") : source, "vector", content);
  }
  if (xml) {
    for (const [name, content] of Object.entries(resources.shape ?? result.shape ?? {})) {
      if (!/^[a-z][a-z0-9_]*\.xml$/.test(name)) throw new Error("Invalid shape name");
      add(name, name, "shape", content);
    }
  }
  const images = resources.img ?? result.img ?? {};
  for (const [source, output] of Object.entries(conversions)) {
    if (!Object.prototype.hasOwnProperty.call(images, source) || output !== source.replace(/\.[^.]+$/, ".png")) {
      throw new Error("Invalid image conversion mapping");
    }
  }
  for (const [source, url] of Object.entries(images)) {
    if (!/^[a-z][a-z0-9_]*\.[a-z0-9]+$/.test(source)) throw new Error("Invalid source name");
    const name = conversions[source] ?? source;
    if (!/^[a-z][a-z0-9_]*\.(png|jpe?g|webp|gif)$/.test(name)) throw new Error("Missing image conversion mapping");
    add(source, ios ? name.replace(/\.[^.]+$/, ".png") : name, "image", url);
  }
  if (xml) {
    const layout = result.xml ?? "";
    for (const match of layout.matchAll(/android:(?:src|background|foreground)="@drawable\/([^"]+)"/g)) {
      if (!ids.has(match[1])) throw new Error("Missing Android drawable: " + match[1]);
    }
    if (/android:(?:src|background|foreground)="\.\//.test(layout)) throw new Error("Invalid drawable path");
  }
  return assets;
}

function writeImageset(dir: string, name: string, png: Buffer): string {
  const folder = path.join(dir, path.parse(name).name + ".imageset");
  const contents = JSON.stringify({
    images: [{ idiom: "universal", filename: name, scale: "1x" }],
    info: { author: "xcode", version: 1 },
  }, null, 2);
  const file = path.join(folder, name);
  if (!fs.existsSync(path.join(dir, "Contents.json"))) {
    writeGenerated(path.join(dir, "Contents.json"), JSON.stringify({ info: { author: "xcode", version: 1 } }));
  }
  if (fs.existsSync(folder)) {
    if (!fs.readFileSync(file).equals(png) || fs.readFileSync(path.join(folder, "Contents.json"), "utf8") !== contents) {
      throw new Error("Existing imageset was preserved: " + folder);
    }
    return file;
  }
  const tmp = fs.mkdtempSync(path.join(dir, ".mg-"));
  try {
    fs.writeFileSync(path.join(tmp, name), png);
    fs.writeFileSync(path.join(tmp, "Contents.json"), contents);
    fs.renameSync(tmp, folder);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return file;
}

export async function deliverAssets(result: RenderResult, target: string, dir: string) {
  const ios = target.startsWith("ios-");
  const assets = planAssets(result, target === "android-xml", ios);
  const nodes = result.resources?.assetNodes ?? {};
  const records = await runWithConcurrency(assets, DOWNLOAD_CONCURRENCY, async (asset) => {
    const { name, source, kind, content } = asset;
    const nodeIds = nodes[kind === "vector" ? source.replace(/\.xml$/, ".svg") : source] ?? [];
    const info = { name, source, kind, nodeIds, resourceName: path.parse(name).name };
    try {
      const sampled = ios && kind === "vector" ? sampleSmallVector(content) : undefined;
      let data = kind === "image" ? await fetchImage(content) : sampled ?? Buffer.from(content);
      if (ios || source !== name) data = await toPng(data, !!sampled);
      else if (kind === "image" && !matchesDrawable(data, path.extname(name))) throw new Error("Invalid or mismatched drawable image");
      const localPath = ios ? writeImageset(dir, name, data) : path.join(dir, name);
      if (!ios) writeGenerated(localPath, data);
      return { ...info, status: "downloaded" as const, localPath };
    } catch (err) {
      return { ...info, status: "failed" as const, localPath: "", error: err instanceof Error ? err.message : String(err) };
    }
  });
  const failedAssets = records.filter(r => r.status === "failed");
  const byFormat: Record<string, number> = {};
  for (const record of records) {
    const ext = path.extname(record.name).slice(1);
    if (record.status === "downloaded") byFormat[ext] = (byFormat[ext] ?? 0) + 1;
  }
  const summary = { discovered: assets.length, downloaded: assets.length - failedAssets.length, skipped: 0, failed: failedAssets.length, byFormat };
  return { assets: records, failedAssets, summary };
}
