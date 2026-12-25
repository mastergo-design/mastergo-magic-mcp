import { z } from "zod";
import fs from "fs";
import { randomUUID } from "node:crypto";
import path from "path";
import axios from "axios";
import https from "https";
import { BaseTool } from "./base-tool";
import { httpUtilInstance } from "../utils/api";
import { toolName, applyToolPrefix } from "../utils/tool-prefix";
import { isWritableWorkspaceRoot, sanitizeFileName, isAllowedHttpUrl } from "../utils/security";
import composeWorkflow from "../markdown/android-compose-workflow.md";
import swiftuiWorkflow from "../markdown/ios-swiftui-workflow.md";
import uikitWorkflow from "../markdown/ios-uikit-workflow.md";

/**
 * 参数化代码生成编排（工单 14200 Stage4）。
 *
 * 取代「每端一个 workflow 工具」的复制模式：一个工具按 target 分发。
 * - android-xml：确定性路径。调服务端 POST /mcp/render-code 拿 {xml, shape, svg, img}，
 *   资源落盘到 src/main/res/drawable（shape 和 vector 直写，图片下载失败时用透明色占位），
 *   写 assets-manifest.json，LLM 只做命名/结构润色，不改布局语义。
 * - 其余 target（android-compose/ios-swiftui/ios-uikit）：LLM 生成路径（Stage5）：
 *   本工具取 style JSON 落盘为组件 spec、投递对应端薄规范 md，并回 rules 引导
 *   section 工作流 + 对应 targetLang（kotlin/swift）的 applyDesign 收尾。
 * - flutter/component：历史别名（见 get-flutter-workflow / get-component-workflow），
 *   工具名不变、行为不变，不经本工具。
 */

const CODE_GENERATOR_TOOL_DESCRIPTION = `
Generate native client code from a MasterGo design layer for a chosen target platform.
Targets:
- "android-xml": DETERMINISTIC. Calls the server render pipeline (DSL → JsonDom → Android XML); returns layout XML plus shape drawables and image/vector resources, persisted into your Android project (src/main/res/layout and src/main/res/drawable). Use this when the user asks for Android XML / Android layout code. Do NOT hand-write the XML from DSL JSON — call this tool.
- "android-compose" / "ios-swiftui" / "ios-uikit": LLM-generated code path. This tool writes the platform spec + component JSON into .mastergo/ and returns rules; then follow getDesignSections → generate code → applyDesign with targetLang kotlin/swift.
You must provide an absolute rootPath of the target project (Android app module root or iOS project root).
When Android XML / Compose / iOS code is mentioned, actively call this tool with the matching target.
`;

const DOWNLOAD_TIMEOUT = 15_000;
const MAX_RETRIES = 2;
const DOWNLOAD_CONCURRENCY = 6;
const MAX_DOWNLOAD_SIZE = 50 * 1024 * 1024;

const relaxedAgent = new https.Agent({
  rejectUnauthorized: false,
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 50,
  maxFreeSockets: 8,
});

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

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
  if (!check.ok) throw new Error(`Blocked unsafe URL: ${url} (${check.reason})`);
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const resp = await axios.get(url, {
        responseType: "arraybuffer",
        timeout: DOWNLOAD_TIMEOUT,
        httpsAgent: relaxedAgent,
        maxRedirects: 5,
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

async function downloadFile(url: string, destPath: string): Promise<void> {
  const data = await fetchImage(url);
  if (!matchesDrawable(data, path.extname(destPath))) throw new Error("Invalid or mismatched drawable image");
  const tmpPath = `${destPath}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, data, { flag: "wx" });
    await fs.promises.rename(tmpPath, destPath);
  } finally {
    await fs.promises.rm(tmpPath, { force: true });
  }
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

type CodeTarget = "android-xml" | "android-compose" | "ios-swiftui" | "ios-uikit";

// 统一前缀规避数字开头和语言关键字，资源名同时用于文件名和 R.layout 字段。
function layoutResourceName(feature: string): string {
  const stem = feature.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return "mg_" + (stem || "render");
}

const TARGETS: Record<CodeTarget, { resourceDir: string; specFile: string; ext: string }> = {
  "android-xml": { resourceDir: "src/main/res/drawable", specFile: "android-xml-workflow.md", ext: "xml" },
  "android-compose": { resourceDir: "src/main/res/drawable", specFile: "android-compose-workflow.md", ext: "kt" },
  "ios-swiftui": { resourceDir: "Assets.xcassets", specFile: "ios-swiftui-workflow.md", ext: "swift" },
  "ios-uikit": { resourceDir: "Assets.xcassets", specFile: "ios-uikit-workflow.md", ext: "swift" },
};

export class GetCodeGeneratorTool extends BaseTool {
  get name() {
    return toolName("getCodeGenerator");
  }
  description = CODE_GENERATOR_TOOL_DESCRIPTION;

  schema = z.object({
    rootPath: z
      .string()
      .describe(
        "Absolute path of the target project root (Android app module root, or iOS project root). Relative paths are rejected."
      ),
    fileId: z.string().describe("MasterGo design file ID (format: file/<fileId> in MasterGo URL)"),
    layerId: z
      .string()
      .describe("Layer ID of the design/container to render (format: ?layer_id=<layerId> in MasterGo URL)"),
    sourceLayerId: z
      .string()
      .optional()
      .describe(
        "Source layer ID from URL parameter source_layer_id. When provided, use this instead of layerId for all queries."
      ),
    target: z
      .enum(["android-xml", "android-compose", "ios-swiftui", "ios-uikit"])
      .describe(
        "Target platform. 'android-xml' is deterministic (server-rendered). Others are LLM-generated with platform specs."
      ),
    featureName: z
      .string()
      .optional()
      .describe("Optional feature name. Android layouts use mg_<normalized_name>.xml and default to the layer ID."),
  });

  async execute({
    rootPath,
    fileId,
    layerId,
    sourceLayerId,
    target,
    featureName,
  }: z.infer<typeof this.schema>) {
    const warnings: string[] = [];
    const failedAssets: Array<{ name: string; url: string; error: string }> = [];

    const rootCheck = isWritableWorkspaceRoot(rootPath);
    if (!rootCheck.ok) {
      return {
        isError: true,
        content: [
          { type: "text" as const, text: JSON.stringify({ error: "Invalid rootPath", reason: rootCheck.reason }) },
        ],
      };
    }

    const spec = TARGETS[target as CodeTarget];
    const effectiveLayerId = sourceLayerId || layerId;
    const featureDirName = sanitizeFileName(featureName ?? "", "") || sanitizeFileName(effectiveLayerId, "render");

    // ---------------------------------------------------------------------
    // android-* / ios-* LLM 路径（Stage5）：取 style JSON + 投递薄规范，
    // LLM 按规范写代码，最后用对应 targetLang 的 applyDesign 确定性回填。
    // ---------------------------------------------------------------------
    if (target !== "android-xml") {
      const lang = target === "android-compose" ? "kotlin" : "swift";
      const workflowText =
        target === "android-compose" ? composeWorkflow : target === "ios-swiftui" ? swiftuiWorkflow : uikitWorkflow;
      const baseDir = path.resolve(rootPath, ".mastergo");
      ensureDir(baseDir);

      // 组件 spec：style JSON（与 flutter 工具同源；只读，不改写 URL —— 资源落盘由
      // LLM 按规范执行，manifest 汇总阶段记录）。
      let componentName = featureDirName;
      let specWritten = false;
      try {
        const jsonData = await httpUtilInstance.getComponentStyleJson(fileId, effectiveLayerId, sourceLayerId);
        const rootNode = Array.isArray(jsonData) ? jsonData[0] : undefined;
        if (rootNode) {
          componentName = sanitizeFileName(String(rootNode.name ?? ""), "") || featureDirName;
          fs.writeFileSync(path.join(baseDir, `${componentName}.json`), JSON.stringify(rootNode, null, 2));
          specWritten = true;
        }
      } catch (e: any) {
        warnings.push(`getComponentStyleJson failed (${e?.message ?? String(e)}); fall back to getDesignSections DSL.`);
      }

      // 用新路径投递修订后的规范，保留工作区中已有的旧版文件。
      const workflowFilePath = path.join(baseDir, spec.specFile.replace(".md", "-v2.md"));
      if (!fs.existsSync(workflowFilePath)) fs.writeFileSync(workflowFilePath, workflowText);
      const componentSpecPath = specWritten ? path.join(baseDir, `${componentName}.json`) : null;

      const manifestPath = path.join(baseDir, "assets-manifest.json");
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            fileId,
            layerId: effectiveLayerId,
            target,
            featureName: featureDirName,
            generatedAt: new Date().toISOString(),
            assetsDownloaded: false,
            status: specWritten ? "spec-ready" : "spec-fallback-sections",
            summary: { discovered: 0, downloaded: 0, skipped: 0, failed: 0 },
            assets: [],
          },
          null,
          2,
        ),
      );
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              files: {
                workflow: workflowFilePath,
                componentSpec: componentSpecPath,
                assetManifest: manifestPath,
              },
              message: applyToolPrefix(
                `Target '${target}' ready. Follow the workflow at ${workflowFilePath}, then the section workflow (getDesignSections → generate ${target} code → applyDesign with targetLang "${lang}", outDir = your code output dir). Deterministic android-xml is available via target "android-xml".`,
              ),
              rules: [
                `Read the spec at ${workflowFilePath} carefully before writing code (mapping, placeholder placement, validation checklist).`,
                componentSpecPath
                  ? `Component spec JSON at ${componentSpecPath} holds the style tree; also fetch section DSLs via getDesignSections for layout/icon/text fidelity.`
                  : `Component spec unavailable; use getDesignSections DSL as the source of truth.`,
                `Place T{si}|{nodeId} text placeholders inside double-quoted strings and call applyDesign with targetLang: "${lang}" and outputFileName ending in .${spec.ext}.`,
                `No images or icons were downloaded. Export assets first, verify each file, then record it in ${manifestPath}. Never use SVG markup as an accessibility label.`,
                target === "android-compose"
                  ? `Put PNG/WebP or VectorDrawable XML directly in ${spec.resourceDir}/. Only reference verified R.drawable names.`
                  : `Add each asset to ${spec.resourceDir}/<name>.imageset/ with Contents.json before using it.`,
              ],
              warnings,
            }),
          },
        ],
      };
    }

    // ---------------------------------------------------------------------
    // android-xml 确定性路径
    // ---------------------------------------------------------------------
    let rendered: any;
    try {
      rendered = await httpUtilInstance.renderCode({
        fileId,
        layerId,
        sourceLayerId,
        target: "android-xml",
      });
    } catch (err: any) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              error: `renderCode failed: ${err?.message ?? String(err)}`,
              hint: err?.response?.status === 400
                ? "Check the file and layer IDs. The layer may have no renderable nodes."
                : "If the server is older than the render-code API, upgrade frontend-mcp-server first (server-first release order).",
            }),
          },
        ],
      };
    }

    if (!rendered || typeof rendered.xml !== "string" || !rendered.xml.trim()) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              error: `No Android XML returned from render pipeline for fileId=${fileId} layerId=${effectiveLayerId}. Verify the ids are correct.`,
              warnings: rendered?.warnings ?? [],
            }),
          },
        ],
      };
    }

    // Android 文件名必须与布局引用完全一致。旧版输出的相对路径和 SVG 不能直接交给 aapt2。
    const shapes: Record<string, string> = rendered.resources?.shape ?? rendered.shape ?? {};
    const vectors: Record<string, string> = rendered.resources?.vector ?? {};
    const images: Record<string, string> = rendered.resources?.img ?? rendered.img ?? {};
    const imgEntries = Object.entries(images);
    const xmlAssets = [
      ...Object.entries(shapes).map(([name, content]) => ({ name, content, kind: "shape" })),
      ...Object.entries(vectors).map(([name, content]) => ({ name, content, kind: "vector" })),
    ];
    const names = [...xmlAssets.map(({ name }) => name), ...Object.keys(images)];
    const drawableIds = new Set(names.map((name) => name.split(".")[0]));
    const references = [...rendered.xml.matchAll(/android:(?:src|background)="@drawable\/([^"]+)"/g)];
    if (
      /android:(?:src|background)="\.\//.test(rendered.xml) ||
      xmlAssets.some(({ name }) => !/^[a-z][a-z0-9_]*\.xml$/.test(name)) ||
      imgEntries.some(([name, url]) => !/^[a-z][a-z0-9_]*\.(png|jpe?g|webp|gif)$/.test(name) || !url) ||
      drawableIds.size !== names.length ||
      references.some(([, id]) => !drawableIds.has(id))
    ) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: JSON.stringify({
          error: "Invalid or missing Android drawable. Update the render-code server and try again.",
        }) }],
      };
    }

    const baseDir = path.resolve(rootPath, ".mastergo");
    const drawableDir = path.join(rootPath, spec.resourceDir);
    ensureDir(baseDir);
    ensureDir(drawableDir);

    const assetRecords: Array<Record<string, any>> = [];
    const summary = { discovered: 0, downloaded: 0, skipped: 0, failed: 0, byFormat: {} as Record<string, number> };

    // 原始 SVG 仅用于预览，Android 资源目录只写入服务端生成的 XML。
    for (const { name, content, kind } of xmlAssets) {
      const dest = path.join(drawableDir, name);
      fs.writeFileSync(dest, content);
      summary.discovered++;
      summary.downloaded++;
      summary.byFormat.xml = (summary.byFormat.xml ?? 0) + 1;
      assetRecords.push({ name, kind, localPath: dest, status: "downloaded" });
    }

    summary.discovered += imgEntries.length;
    await runWithConcurrency(imgEntries, DOWNLOAD_CONCURRENCY, async ([safe, url]) => {
      const dest = path.join(drawableDir, safe);
      try {
        await downloadFile(String(url), dest);
        summary.downloaded++;
        const ext = safe.split(".").pop() ?? "png";
        summary.byFormat[ext] = (summary.byFormat[ext] ?? 0) + 1;
        assetRecords.push({ name: safe, kind: "image", sourceUrl: url, localPath: dest, status: "downloaded" });
      } catch (err: any) {
        summary.failed++;
        const errorMsg = err?.message ?? String(err);
        failedAssets.push({ name: safe, url: String(url), error: errorMsg });
        warnings.push(`Failed to download ${safe}: ${errorMsg}`);
        assetRecords.push({ name: safe, kind: "image", sourceUrl: url, localPath: "", status: "failed", error: errorMsg });
      }
    });

    // 只替换失败图片的属性，保留同名文本以及正常下载的资源。
    const missing = new Set(failedAssets.map(({ name }) => name.split(".")[0]));
    const xml = (rendered.xml as string).replace(
      /(android:(?:src|background)=)"@drawable\/([a-z0-9_]+)"/g,
      (attr, prefix, id) => missing.has(id) ? `${prefix}"@android:color/transparent"` : attr,
    );
    for (const w of rendered.warnings ?? []) warnings.push(String(w));

    const layoutDir = path.join(rootPath, "src", "main", "res", "layout");
    ensureDir(layoutDir);
    const finalXmlPath = path.join(layoutDir, layoutResourceName(featureDirName) + ".xml");
    fs.writeFileSync(finalXmlPath, xml.endsWith("\n") ? xml : `${xml}\n`);

    const manifestPath = path.join(baseDir, "assets-manifest.json");
    const manifest = {
      fileId,
      layerId: effectiveLayerId,
      target,
      featureName: featureDirName,
      generatedAt: new Date().toISOString(),
      summary,
      assets: assetRecords,
      failedAssets,
      warnings,
      stats: rendered.stats ?? {},
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            files: {
              layoutXml: finalXmlPath,
              drawableDir,
              assetManifest: manifestPath,
            },
            assetSummary: summary,
            failedAssets,
            warnings,
            message: applyToolPrefix(
              `Android XML rendered deterministically. ${summary.downloaded} resource(s) written to ${spec.resourceDir}/, ${summary.failed} failed. Layout: ${path.relative(rootPath, finalXmlPath)}.`,
            ),
            rules: [
              `The layout XML at ${finalXmlPath} is the deliverable skeleton — you may polish ids/names/comments but do NOT change layout structure, sizes, or resource references.`,
              `Shape and vector drawables are written under ${spec.resourceDir}/; image files were downloaded there too (see manifest).`,
              `An asset manifest is available at ${manifestPath} listing every resource and its status.`,
              ...(failedAssets.length > 0
                ? [`WARNING: ${failedAssets.length} image(s) failed to download. Transparent placeholders were used. See failedAssets for details.`]
                : []),
            ],
          }),
        },
      ],
    };
  }
}
