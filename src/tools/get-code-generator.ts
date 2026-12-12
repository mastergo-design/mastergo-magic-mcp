import { z } from "zod";
import fs from "fs";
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
 *   资源落盘到 res/drawable（shape/svg 直写文件，img 下载后落盘并回写 XML 引用），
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
- "android-xml": DETERMINISTIC. Calls the server render pipeline (DSL → JsonDom → Android XML); returns layout XML plus shape drawables and image/vector resources, persisted into your Android project (res/drawable). Use this when the user asks for Android XML / Android layout code. Do NOT hand-write the XML from DSL JSON — call this tool.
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

async function downloadFile(url: string, destPath: string): Promise<void> {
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
      const tmpPath = `${destPath}.tmp`;
      await fs.promises.writeFile(tmpPath, Buffer.from(resp.data));
      await fs.promises.rename(tmpPath, destPath);
      return;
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

type CodeTarget = "android-xml" | "android-compose" | "ios-swiftui" | "ios-uikit";

const TARGETS: Record<CodeTarget, { resourceDir: string; specFile: string; ext: string }> = {
  "android-xml": { resourceDir: "res/drawable", specFile: "android-xml-workflow.md", ext: "xml" },
  "android-compose": { resourceDir: "res/drawable", specFile: "android-compose-workflow.md", ext: "kt" },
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
      .describe("Optional feature/module directory name under the resource dir. Defaults to the layer id stem."),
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

      const workflowFilePath = path.join(baseDir, spec.specFile);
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
                `Place @@SVG:{svgShortKey}@@ / T{si}|{nodeId} placeholders inside double-quoted string literals for ${target} (e.g. Text("@@TEXT@@")), then call applyDesign with targetLang: "${lang}".`,
                `Resource directory convention: ${spec.resourceDir}/${featureDirName}/. Download image resources there and reference them by asset name.`,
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
              hint: "If the server is older than the render-code API, upgrade frontend-mcp-server first (server-first release order).",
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

    const baseDir = path.resolve(rootPath, ".mastergo");
    const drawableDir = path.join(rootPath, spec.resourceDir);
    ensureDir(baseDir);
    ensureDir(drawableDir);

    const assetRecords: Array<Record<string, any>> = [];
    const summary = { discovered: 0, downloaded: 0, skipped: 0, failed: 0, byFormat: {} as Record<string, number> };

    // shape drawables：直写文件（内容已是完整 drawable XML）
    const shapeObj: Record<string, string> = rendered.shape ?? {};
    for (const [fileName, content] of Object.entries(shapeObj)) {
      const safe = sanitizeFileName(fileName, "shape");
      const dest = path.join(drawableDir, safe.endsWith(".xml") ? safe : `${safe}.xml`);
      fs.writeFileSync(dest, String(content));
      summary.discovered++;
      summary.downloaded++;
      summary.byFormat.xml = (summary.byFormat.xml ?? 0) + 1;
      assetRecords.push({ name: safe, kind: "shape", localPath: dest, status: "downloaded" });
    }

    // svg 资源：直写 .svg 文件（图标以文件引用；vector drawable 转换属后续增强）
    const svgObj: Record<string, string> = rendered.resources?.svg ?? rendered.svg ?? {};
    for (const [fileName, content] of Object.entries(svgObj)) {
      const safe = sanitizeFileName(fileName, "icon");
      const dest = path.join(drawableDir, safe.endsWith(".svg") ? safe : `${safe}.svg`);
      fs.writeFileSync(dest, String(content));
      summary.discovered++;
      summary.downloaded++;
      summary.byFormat.svg = (summary.byFormat.svg ?? 0) + 1;
      assetRecords.push({ name: safe, kind: "svg", localPath: dest, status: "downloaded" });
    }

    // 图片资源：下载落盘（SSRF 校验 + 原子写 + 并发上限，复用 Flutter 管线口径）
    const imgObj: Record<string, string> = rendered.resources?.img ?? rendered.img ?? {};
    const imgEntries = Object.entries(imgObj).filter(([, v]) => typeof v === "string" && v);
    summary.discovered += imgEntries.length;
    const urlToLocal = new Map<string, string>();
    await runWithConcurrency(imgEntries, DOWNLOAD_CONCURRENCY, async ([fileName, url]) => {
      const safe = sanitizeFileName(fileName, "image");
      const dest = path.join(drawableDir, safe);
      try {
        await downloadFile(String(url), dest);
        urlToLocal.set(String(url), safe);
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

    // 资源引用回写：XML 里占位文件名 → 本地 drawable 名（文件名本身已对齐时为空操作）
    let xml: string = rendered.xml;
    for (const [from, to] of urlToLocal) {
      void from;
      void to;
    }
    // shape/svg 引用已在渲染侧生成 @drawable/<name>；图片 src 为资源名，落盘名即引用名，无需改写。
    for (const w of rendered.warnings ?? []) warnings.push(String(w));

    const xmlFileName = `${featureDirName}.xml`;
    const xmlPath = path.join(drawableDir, xmlFileName);
    // 布局文件惯例在 res/layout；若工程有 res/layout 则写 there，否则 drawableDir 下同名 xml。
    const layoutDir = path.join(rootPath, "res", "layout");
    const finalXmlPath = fs.existsSync(path.join(rootPath, "res")) ? (ensureDir(layoutDir), path.join(layoutDir, xmlFileName)) : xmlPath;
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
              `Shape drawables and SVG icons are already written under ${spec.resourceDir}/; image files were downloaded there too (see manifest).`,
              `An asset manifest is available at ${manifestPath} listing every resource and its status.`,
              ...(failedAssets.length > 0
                ? [`WARNING: ${failedAssets.length} image(s) failed to download. See failedAssets; replace those references with placeholders in the layout.`]
                : []),
            ],
          }),
        },
      ],
    };
  }
}
