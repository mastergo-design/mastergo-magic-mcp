import { z } from "zod";
import { BaseTool } from "./base-tool";
import { httpUtilInstance } from "../utils/api";
import { formatField, formatOutput, formatToolError } from "../utils/format";
import { startPageRestore, suggestFileName } from "../utils/page-restore-tracker";

const PAGE_LAYERS_TOOL_NAME = "mcp__getPageLayers";
const PAGE_LAYERS_TOOL_DESCRIPTION = `
List ALL layers under a given page (or any container layer) of a MasterGo design file.
This is the ENUMERATION step of the multi-layer restoration workflow — it only lists
layer_ids; it does NOT restore designs.

**Workflow (enumerate → build URLs → restore one by one):**
  1. Call this tool with the page_id / parent layerId to get the full layer list.
  2. Pick the top-level restorable layers from the result (FRAME/COMPONENT/INSTANCE at
     depth 0/1). For each, build a URL: https://mastergo.com/file/{fileId}?layer_id={id}
     (URL-encode the id, e.g. 802:02364 → 802%3A02364).
  3. For native output, keep the requested platform and restore each layer separately. Pass target for native plans.
     For HTML only, restore them SEQUENTIALLY — take one layer_id, run the full single-layer restoration
     (mcp__getDesignSections → fetch all sections → mcp__applyDesign), write its HTML to its
     OWN separate .html file (a complete standalone document with <!DOCTYPE html>/<head>/<body>),
     THEN move to the next. Do NOT batch-restore. Do NOT merge multiple layers into one HTML file —
     ONE layer = ONE standalone .html file.

  AUTOMATED PROGRESS TRACKING: once this tool returns layers, a page restore plan is created
  automatically. Every subsequent getDesignSections response carries a \`pageRestore\` position,
  and every applyDesign success response carries \`pageRestore.next\` with the NEXT layer to
  restore (layerId + suggested file name). Follow those fields instead of tracking manually —
  they are the authoritative progress record for the whole page.

OVERSIZED PARENT LAYER (a previous call to getDesignSections/getDsl/getMeta returned error
code [10017] "layer data exceeds the 20MB limit"):
Do NOT pass the same oversized container layerId to this tool — that downloads the same layer data
and hits the same limit. Use the page-level ID from the URL (page_id) to list that page's top-level
layers, then restore them individually via getDesignSections. If a top-level layer is still too
large, ask the user to select a smaller nested container in the MasterGo canvas and copy its link.

You can provide either:
1. fileId and layerId directly (layerId = the page's layerId, i.e. page_id), or
2. a short link (like https://{domain}/goto/LhGgBAK), or
3. fileId ONLY (no layerId): the server returns the document's PAGE LIST instead of a
   layer list (\`mode: "filePages"\`, with \`pages[]\` each carrying id/name/isDefault and
   \`defaultPageId\`). Use it when the user only gave a bare file URL without page_id:
   pick a page from pages[] (single-page file → take the default page directly; multi-page
   → show the page names and ask the user which one), then call this tool again with
   \`layerId=<that page id>\` to enumerate its layers. \`layerId=M\` always works for the
   default page.

The returned layer list is lightweight: each entry has id, name, type, depth, parentId,
childrenCount, width, height. It does NOT contain DSL/styles/SVG paths — use the section
or DSL tools to restore each layer.

The URL marker \`page_id=M\` means the file's DEFAULT page and IS supported — do NOT ask the
user for "a real layer_id URL" just because the page_id is \`M\`.

EMPTY RESULT — TWO DISTINCT CASES (must distinguish):
1. **Page genuinely has no layers** (\`totalLayers: 0\` + \`pageName\` present + NO \`needsCanvasVisit\`):
   the page EXISTS in this file but contains no restorable layers. This is a real empty page —
   do NOT tell the user to visit the canvas; report it as an empty page.
2. **Page not found / data unavailable** (\`needsCanvasVisit: true\` + \`guidance\` field present):
   the page_id is not a page of this file (e.g. it is a container/layer id, or the page was deleted),
   OR the page data could not be loaded (too large / timeout). Relay the \`guidance\` text to the user.
Do NOT silently treat an empty result without checking which case it is.
`;

export class GetPageLayersTool extends BaseTool {
  name = PAGE_LAYERS_TOOL_NAME;
  description = PAGE_LAYERS_TOOL_DESCRIPTION;

  constructor() {
    super();
  }

  schema = z.object({
    fileId: z
      .string()
      .optional()
      .describe(
        "MasterGo design file ID (format: file/<fileId> in MasterGo URL). Required if shortLink is not provided."
      ),
    layerId: z
      .string()
      .optional()
      .describe(
        "Page layer ID to enumerate. This is the page_id from the MasterGo URL (e.g. \"40:015\"). \"M\" = the file's default page. Omit it (with fileId) to get the document's page list instead (mode=filePages). Required if shortLink is not provided, unless you want the page list."
      ),
    sourceLayerId: z
      .string()
      .optional()
      .describe(
        "Source layer ID from URL parameter source_layer_id. When provided, use this instead of layerId for all queries."
      ),
    shortLink: z
      .string()
      .optional()
      .describe("Short link (like https://{domain}/goto/LhGgBAK)."),
    target: z.enum(["html", "android-xml", "android-compose", "ios-swiftui", "ios-uikit", "flutter"]).optional()
      .describe("Output platform for the entire plan. Defaults to html."),
    format: formatField(),
  }).passthrough();

  async execute({ fileId, layerId, shortLink, sourceLayerId, format, target = "html" }: z.infer<typeof this.schema>) {
    // catch 块可见：标记本次请求是否为 fileId-only（未带 layerId），用于识别
    // 旧 server（page-layers v2 之前）对 fileId-only 的 HTTP 400 / 10019 拒绝并追加降级引导。
    let fileIdOnlyRequest = false;
    try {
      // 未知参数阻断已统一在 BaseTool.register 层（guardUnknownParams），execute 无需再查 rest。
      // layerId 可省略（fileId-only 模式）：服务端返回页面列表（mode=filePages）供先选页再枚举。

      if (!shortLink && !fileId) {
        throw new Error(
          "Either provide fileId (with optional layerId, or without it to list the document's pages), " +
          "or provide a shortLink"
        );
      }

      let finalFileId = this.normalizeFileId(fileId);
      let finalLayerId = layerId;
      let finalSourceLayerId = sourceLayerId;

      if (shortLink) {
        const ids = await httpUtilInstance.extractIdsFromUrl(shortLink);
        finalFileId = this.normalizeFileId(ids.fileId);
        finalLayerId = ids.layerId;
        finalSourceLayerId = ids.sourceLayerId ?? sourceLayerId;
      }

      const effectiveLayerId = finalSourceLayerId || finalLayerId;
      fileIdOnlyRequest = !effectiveLayerId;
      if (!finalFileId) {
        throw new Error("Could not determine fileId");
      }

      const result = await httpUtilInstance.getPageLayers(
        finalFileId,
        effectiveLayerId || undefined
      );

      // fileId-only：服务端返回页面列表（mode=filePages），透传 nextAction 引导 LLM
      // 选页后再以 layerId=<pageId> 重新调用。此时不应建立 pageRestore 还原计划。
      if (result?.mode === "filePages") {
        return {
          content: [
            {
              type: "text" as const,
              text: formatOutput(result, format),
            },
          ],
        };
      }

      if (!effectiveLayerId) {
        // 理论不可达：有 layerId 才可能拿到图层列表响应；防御性兜底。
        throw new Error("Could not determine layerId");
      }

      // 整页编排：枚举非空 → 建立还原计划（pageRestore），后续 getDesignSections /
      // applyDesign 响应会持续注入进度与下一步指令，LLM 无需自行记忆整页流程。
      if (result && Array.isArray(result.layers) && result.layers.length > 0) {
        const planned = result.layers.map((l: any) => ({
          layerId: String(l.id),
          name: String(l.name ?? ""),
          type: String(l.type ?? ""),
        }));
        startPageRestore(finalFileId, effectiveLayerId, planned, result.pageName, target);
        const first = planned[0];
        if (first && target !== "html") {
          result.pageRestore = {
            plan: `${planned.length} layers queued for ${target}`,
            firstLayerId: first.layerId,
            ...(target === "android-xml" ? {} : { firstFileName: suggestFileName(first.name, first.layerId, target) }),
          };
          result.nextAction = `Restore ${planned.length} layers sequentially. Start with fileId=${finalFileId}, layerId=${first.layerId}. ` +
            (target === "flutter" ? "Use the Flutter workflow." : `Call getCodeGenerator with target ${target} for each layer.`);
        } else if (first) {
          result.pageRestore = {
            plan: `${planned.length} layers queued for sequential restoration (ONE layer = ONE standalone .html file)`,
            firstLayerId: first.layerId,
            firstFileName: suggestFileName(first.name, first.layerId),
          };
          // 覆盖服务端通用 nextAction：给出具体首图层 + fileId，消除 LLM 自行拼 URL 的出错面。
          result.nextAction =
            `PAGE RESTORE PLAN created: ${planned.length} layers. START with layer 1: "${first.name}" ` +
            `(layerId=${first.layerId}). Call getDesignSections(fileId=${finalFileId}, layerId=${first.layerId}) ` +
            `→ fetch ALL its sections → generate standalone HTML → applyDesign writing file "${suggestFileName(first.name, first.layerId)}". ` +
            `After applyDesign succeeds, the response's pageRestore.next tells you the next layer. ` +
            `Do NOT merge layers into one file. Do NOT stop after the first layer.`;
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text: formatOutput(result, format),
          },
        ],
      };
    } catch (error: any) {
      const formatted = formatToolError(error, "getPageLayers");

      // 旧 server 兼容引导（fileId-only 仅在 page-layers v2 之后支持）：识别 HTTP 400 /
      // code 10019 的参数拒绝响应，提示 LLM 该 server 版本不支持 fileId-only 页面列表，
      // 回退为向用户索要带 page_id 的链接。仅对 fileId-only 请求生效，不影响其它路径。
      if (
        fileIdOnlyRequest &&
        error?.response?.status === 400 &&
        String(error?.response?.data?.code ?? "") === "10019"
      ) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text:
                formatted +
                "\nNote: listing the document's pages with fileId alone is NOT supported by this " +
                "frontend-mcp-server version (requires page-layers v2, MR !554). Ask the user for a " +
                "MasterGo URL that contains page_id (e.g. https://mastergo.com/file/{fileId}?page_id={id}) " +
                "and retry with layerId=<page_id>.",
            },
          ],
        };
      }

      // Preserve structured server errors (especially HTTP 413 / code 10017) instead of
      // reducing them to the generic "getPageLayers failed" envelope.
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: formatted,
          },
        ],
      };
    }
  }
}
