import { z } from "zod";
import fs from "fs";
import { deliverAssets, scopeKey, writeGenerated, writeManifest, type RenderResult } from "../utils/native-assets";
import { buildNextLayerInstruction, completeLayer } from "../utils/page-restore-tracker";
import path from "path";
import { BaseTool } from "./base-tool";
import { httpUtilInstance } from "../utils/api";
import { toolName, applyToolPrefix } from "../utils/tool-prefix";
import { isWritableWorkspaceRoot, sanitizeFileName } from "../utils/security";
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
- "android-compose" / "ios-swiftui" / "ios-uikit": LLM-generated code path. This tool writes the platform spec and available assets, with a per-layer manifest in .mastergo/; then follow getDesignSections → generate code → applyDesign with targetLang kotlin/swift.
You must provide an absolute rootPath of the target project (Android app module root or iOS project root).
When Android XML / Compose / iOS code is mentioned, actively call this tool with the matching target.
`;

type CodeTarget = "android-xml" | "android-compose" | "ios-swiftui" | "ios-uikit";

// 统一前缀规避数字开头和语言关键字，资源名同时用于文件名和 R.layout 字段。
function layoutResourceName(feature: string): string {
  const stem = feature.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return "mg_" + (stem || "render").slice(0, 64);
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
      .describe("Optional feature name. Android layouts use mg_<normalized_name>_<scope>.xml (scope includes the file and layer IDs)."),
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
    const rootCheck = isWritableWorkspaceRoot(rootPath);
    if (!rootCheck.ok) {
      return {
        isError: true,
        content: [
          { type: "text" as const, text: JSON.stringify({ error: "Invalid rootPath", reason: rootCheck.reason }) },
        ],
      };
    }

    fileId = this.normalizeFileId(fileId) ?? "";
    const spec = TARGETS[target];
    const effectiveLayerId = sourceLayerId || layerId;
    const feature = sanitizeFileName(featureName ?? "", "") || sanitizeFileName(effectiveLayerId, "render");
    const scope = scopeKey(fileId, effectiveLayerId, featureName ?? "");
    const baseDir = path.join(rootPath, ".mastergo", target, scope);
    const manifestPath = path.join(baseDir, "assets-manifest.json");
    const drawableDir = path.join(rootPath, spec.resourceDir);
    const xml = target === "android-xml";
    const respond = (data: object, error = false) => ({
      ...(error ? { isError: true } : {}),
      content: [{ type: "text" as const, text: JSON.stringify(data) }],
    });

    // 各端共用原始图片和矢量资源。仅 XML 目标使用服务端布局，其他端不依赖此接口成功。
    let result: RenderResult | undefined;
    try {
      result = await httpUtilInstance.renderCode({ fileId, layerId, sourceLayerId, target: "android-xml" });
    } catch (err: any) {
      if (xml) return respond({
        error: "renderCode failed: " + err.message,
        hint: err.response?.status === 404 || /API not available/.test(err.message)
          ? "Please upgrade frontend-mcp-server to enable render-code."
          : "Check file access, layer IDs and the render budget.",
      }, true);
      warnings.push("Resource export unavailable: " + err.message);
    }
    const renderedXml = typeof result?.xml === "string" ? result.xml : "";
    if (xml && !renderedXml.trim()) {
      return respond({ error: "No Android XML returned from render pipeline", warnings: result?.warnings ?? [] }, true);
    }
    warnings.push(...(result?.warnings ?? []));
    let delivery: Awaited<ReturnType<typeof deliverAssets>>;
    try {
      delivery = await deliverAssets(result ?? {}, target, drawableDir);
    } catch (err) {
      if (xml) return respond({ error: String(err) }, true);
      warnings.push("Invalid resource response: " + String(err));
      delivery = await deliverAssets({}, target, drawableDir);
    }
    const { summary, assets, failedAssets } = delivery;
    for (const item of failedAssets) warnings.push(item.name + ": " + item.error);
    const manifest = {
      fileId, layerId: effectiveLayerId, target, featureName: featureName || feature,
      generatedAt: new Date().toISOString(), summary, assets, failedAssets, warnings, stats: result?.stats ?? {},
    };
    const common = { assetSummary: summary, failedAssets, warnings };
    try {
      fs.mkdirSync(baseDir, { recursive: true });
      if (xml) {
        const missing = new Set(failedAssets.map(item => item.resourceName));
        const layout = renderedXml.replace(
          /(android:(?:src|background|foreground)=)"@drawable\/([a-z0-9_]+)"/g,
          (attr, prefix, id) => missing.has(id) ? prefix + '"@android:color/transparent"' : attr,
        );
        const layoutXml = path.join(rootPath, "src/main/res/layout", layoutResourceName(feature) + "_" + scope + ".xml");
        writeGenerated(layoutXml, layout.endsWith("\n") ? layout : layout + "\n");
        writeManifest(manifestPath, { ...manifest, layoutXml });
        const plan = completeLayer(fileId, effectiveLayerId);
        return respond({
          ...common,
          files: { layoutXml, drawableDir, assetManifest: manifestPath },
          message: `Android XML rendered. ${summary.downloaded} resource(s) written, ${summary.failed} failed.`,
          ...(plan ? { nextAction: buildNextLayerInstruction(plan).instruction } : {}),
          rules: [
            "Keep the generated layout structure, sizes and resource references. Check the asset manifest before use.",
            ...(failedAssets.length ? ["WARNING: Failed assets use transparent placeholders. Resolve them before delivery."] : []),
          ],
        });
      }

      const lang = target === "android-compose" ? "kotlin" : "swift";
      const workflowText = target === "android-compose" ? composeWorkflow : target === "ios-swiftui" ? swiftuiWorkflow : uikitWorkflow;
      const workflow = path.join(baseDir, spec.specFile.replace(".md", "-" + scopeKey(workflowText) + ".md"));
      writeGenerated(workflow, workflowText);
      let componentSpec: string | null = null;
      try {
        const json = await httpUtilInstance.getComponentStyleJson(fileId, effectiveLayerId, sourceLayerId);
        if (Array.isArray(json) && json[0]) {
          const data = JSON.stringify(json[0], null, 2);
          const file = path.join(baseDir, "component-" + scopeKey(data) + ".json");
          writeGenerated(file, data);
          componentSpec = file;
        }
      } catch (err) {
        warnings.push("Component spec unavailable, use getDesignSections: " + String(err));
      }
      writeManifest(manifestPath, {
        ...manifest, assetsDownloaded: summary.downloaded > 0,
        status: componentSpec ? "spec-ready" : "spec-fallback-sections",
      });
      return respond({
        ...common,
        files: { workflow, componentSpec, assetManifest: manifestPath },
        message: applyToolPrefix(`Target '${target}': read the workflow, fetch all sections with mcp__getDesignSections, generate source, then call mcp__applyDesign with targetLang "${lang}".`),
        rules: [
          `Read ${workflow} and ${manifestPath}. Match nodeIds to downloaded resourceName entries. Verify missing mappings against the design.`,
          `Use double-quoted T{si}|{nodeId} text placeholders. Set outputFileName to a .${spec.ext} file. Never put raw SVG in native labels.`,
          summary.downloaded ? "Use only verified assets. Export missing icons separately and report unresolved items."
            : "No images or icons were downloaded. Export and verify any required assets before referencing them.",
          lang === "kotlin" ? "Use R.drawable in the app module." : "Verify each imageset and Contents.json in the app's Assets.xcassets catalog.",
        ],
      });
    } catch (err) {
      return respond({ ...common, error: String(err) }, true);
    }
  }
}
