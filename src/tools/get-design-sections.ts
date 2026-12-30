import { z } from "zod";
import { BaseTool } from "./base-tool";
import { httpUtilInstance, mergeWithLocalComponentLinks } from "../utils/api";
import { formatField, formatOutput, formatToolError } from "../utils/format";
import { toolName, applyToolPrefix } from "../utils/tool-prefix";
import { markSectionWorkflowActive, setTotalSections, trackSectionFetched } from "./get-dsl";
import { markLayerInProgress, failLayer, buildPageRestorePayload } from "../utils/page-restore-tracker";

const DESIGN_SECTIONS_TOOL_DESCRIPTION = `
BEFORE calling this tool, CHECK the layerId:
- If a previous call returned error code [10017] (layer exceeds the 20MB limit), do NOT retry that
  same layerId and do NOT fall back to mcp__getDsl — it fetches the same oversized data.
  Use the page_id from the URL with mcp__getPageLayers to enumerate top-level layers, then restore
  them one by one. If one top-level layer is still too large, ask the user to select a smaller
  nested container in the MasterGo canvas and copy its link.
- If layerId has NO colon and no digits (e.g. "M", or any short non-numeric id), it is likely a
  PAGE-level id, NOT a layer id. Page-level ids return EMPTY from this tool (they cannot be
  enumerated via /container).
  → STOP. Call mcp__getPageLayers with the same fileId+layerId first to enumerate the real
  layer_ids, then restore each one individually.
- Only proceed with THIS tool when layerId looks like a real layer id (contains a colon and
  digits, e.g. "802:02364", "453:6855").
This check is MANDATORY when the user's URL contains ?page_id= (not ?layer_id=). If you ignore
this and call this tool with a page-level id, the server will return an error redirecting you to
mcp__getPageLayers anyway — so save the round-trip and call getPageLayers first.

[PRIMARY] This is the main tool for all designs. Operates in TWO modes:

Mode 1 — Get layout overview (sectionIndex NOT provided):
Returns the list of all sections with id, name, type, nodeCount, textPreview (first TEXT node, 20 chars max), and a page-absolute bounding box (x, y, width, height) for each section, plus totalSections and totalNodes.
Also returns rootMetadata (root layer width/height/name/type/fill) when available. rootContainer CSS properties for the page wrapper. splitContainers for large page regions that were split into child sections. Stroke fields are not guaranteed on every node, and rootMetadata does not carry stroke information: use any supplied node strokeColor/strokeWidth/strokeAlign values, resolve strokeColor style IDs through the DSL styles map, and do not infer "no border" from a missing field. If the design visibly suggests an edge treatment but the corresponding stroke data is missing, ask the user to verify the inside-stroke settings in the MasterGo inspector or code panel.
Use this FIRST to understand the design scope. The per-section bbox tells you exactly where each section sits inside the root container — use it for absolute positioning when generating code.
Example: { "fileId": "123", "layerId": "456:789" }

Mode 2 — Get section DSL (sectionIndex provided):
Returns the full DSL for ONE specific section.
- Kotlin/Swift: use verified native image assets and applyDesign for text. The SVG placeholder steps apply only to HTML/Vue/Flutter.
- PATH nodes carry a \`svgShortKey\` field (a short sequential ID like \`S0#0\`, \`S0#1\`). The SVG markup is NOT in the DSL. Place \`@@SVG:{svgShortKey}@@\` where each icon goes, then call \`mcp__applyDesign\` at the end to inject the real high-precision SVG. NEVER hand-write \`<path d="...">\`.
- CRITICAL: After generating the complete code with all \`@@SVG:{svgShortKey}@@\` placeholders, call \`mcp__applyDesign\` to replace them with real SVG. Skipping this WILL cause missing icons.
- INSTANCE nodes with a \`_variantProps\` object carry semantic state labels. Compare these across sibling instances to determine active/selected/hovered states — do NOT default to the first item.

CRITICAL — sectionIndex is SINGULAR: the parameter is sectionIndex (a SINGLE integer per call). There is NO plural sectionIndices parameter — passing an array will be rejected with an error. To fetch multiple sections you MUST make multiple calls, each with one sectionIndex.

IMPORTANT workflow:
1. First call WITHOUT sectionIndex to get the section list with node counts.
2. Then call WITH sectionIndex=0, then sectionIndex=1, ... up to totalSections-1 — ONE sectionIndex per call.
3. YOU MUST REQUEST ALL SECTIONS. Do NOT skip any section index — missing sections WILL cause missing content.
4. textPreview helps distinguish same-looking sections: "系统信息", "权限设置", "基本设置" — all may have nodeCount=3 and empty name but DIFFERENT textPreview. They are individual menu items, NOT duplicates.
5. Fetch sections in batches of 3-5 CONCURRENT calls (3-5 separate single-sectionIndex calls in parallel), wait for all results, then send the next batch. Each call has exactly one sectionIndex.
6. For HTML/Vue/Flutter, after fetching all sections, generate code with \`@@SVG:{svgShortKey}@@\` placeholders for every PATH node, then call \`mcp__applyDesign\` to inject real SVG.
7. Count your requests. If totalSections=48, you must make exactly 48 sectionIndex calls (each with a SINGLE integer). Keep a checklist and do NOT stop early.
8. Generate code for the requested platform, then call \`mcp__applyDesign\` as the FINAL step.

DO NOT call mcp__getDsl after completing this workflow — all data is already provided.
If this tool is unavailable on an old server (HTTP 404), fall back to mcp__getDsl. For error code
[10017], do NOT fall back to getDsl — follow the OVERSIZED LAYER instructions above. For other
errors (e.g. HTTP 5xx or network timeout), retry once; if it still fails, fall back to mcp__getDsl
or report the error to the user.

PROTOTYPE INTERACTIONS (node.interactive) — read this when the design is a clickable prototype:

⚠️ STEP 0 — CHECK SERVER CAPABILITY FIRST. This field exists on ALL servers, but its SHAPE differs:
- **Rich shape (this server, v0.2.155+)** — actions carry a semantic \`type\` in
  {navigation, swap, overlay, scrollTo, back, close, visibility, link, unknown}, plus optional
  \`trigger\` / \`transition\` / \`visible\` / \`overlayPosition\` / \`delay\`.
- **Legacy shape (older / private-deployment servers, e.g. monthly-release builds)** — EVERY action
  has \`type === "navigation"\` ONLY (just \`targetLayerId\`), with NO \`trigger\`, NO \`transition\`,
  and NO other type values.

HOW TO TELL: if you inspect every \`interactive\` action in the response and ALL of them have
\`type === "navigation"\` and NONE has \`trigger\`/\`transition\`, you are on a LEGACY server.

IF LEGACY → the data is SEMANTICALLY WRONG, not merely incomplete: legacy mapping tags BOTH real page
navigation AND component-variant switches (hover states etc.) as \`navigation\`. Therefore:
1. Do NOT generate page routes from \`interactive\` on a legacy server — you would turn hover effects
   into page jumps.
2. Treat \`interactive\` as a weak hint only (the target layer id may still be worth noting).
3. Tell the user plainly: "当前 MCP server 版本较旧，原型交互语义（触发方式/变体切换/动画）不可用；
   私有化按月发版，需升级到包含该能力的版本." Do not silently guess.

IF RICH SHAPE → proceed with the semantics below.

Any node MAY carry an \`interactive\` array (zero or more actions). A node has NO such field when
it has no interactions. Each action describes ONE interaction:
- \`type\`: \`navigation\` (jump to another page/frame) | \`swap\` (switch a component variant/state —
  NOT a page jump, typical for hover) | \`overlay\` (open as a floating layer) | \`scrollTo\` |
  \`back\` | \`close\` (dismiss the current overlay) | \`visibility\` (show/hide a target) |
  \`link\` (open an external URL) | \`unknown\` (unsupported action, raw \`actionType\` included).
- \`trigger\`: \`click\` | \`hover\` | \`press\` | \`mouseEnter\` | \`mouseLeave\` | \`mouseDown\` |
  \`mouseUp\` | \`afterDelay\` (with \`delay\` ms) | \`doubleClick\` | \`rightClick\`. ABSENT means click.
- \`targetLayerId\` / \`url\`: the destination. \`transition\` carries the animation
  (\`type\`/\`direction\`/\`duration\`/\`easing\`).
CRITICAL: a node may have SEVERAL actions (e.g. click-jump AND hover-swap). Generate routing for
\`navigation\`/\`overlay\`/\`link\` only — do NOT turn \`swap\` into a route (it is a visual state
change, not a page change). \`close\`/\`back\` map to dismissing/navigating back, not to a new page.
Actions are returned in a STABLE order (sorted by index then id), so repeated calls are reproducible.
The section LIST (mode 1) also carries \`interactive\` on each section and splitContainer entry —
use it to find which sections carry interactions WITHOUT fetching every section DSL.

PROTOTYPE FLOWS (getMeta only): \`mcp__getMeta\` returns \`<flow title="..." frameId="..." description="..."/>\`
entries. Each is one prototype flow of the page; \`frameId\` is the flow's starting frame. Use them to
understand the intended page order before restoring pages.
NOTE: flows are FILE-level data; the MCP data path fetches per-layer containers, so this output is
populated only when the input covers the whole document. An empty <info></info> does NOT mean the
design has no flows.

You can provide either:
1. fileId and layerId directly, or
2. a short link (like https://{domain}/goto/LhGgBAK)
`;

/**
 * DSL 还原规则。HTTP 后端 (frontend-mcp-server) 在 section list 响应里会下发一份完整的；
 * 但部分旧版后端或 HTTP route 路径不下发 rules。当后端响应缺 rules 时，由 magic-mcp 在此补全，
 * 保证 LLM 无论连哪个后端版本，都能拿到完整的还原规则（SVG/文本/行数/定位等）。
 * 必须与 frontend-mcp-server/src/mcp-sse/tools/get-design-sections.ts 的 DSL_RULES 保持同步。
 */
const DSL_RULES: string[] = [
    "CRITICAL — Page positioning: the section LIST response contains splitContainers with page-absolute coordinates for each page region. Use splitContainers to construct the page skeleton (position:absolute with exact coordinates). Do NOT guess or stack with flex. IMPORTANT: splitContainers x/y are the container's absolute position on the canvas — they are NOT CSS margins/padding for child elements. Do NOT apply a container's y coordinate as top/margin-top on the main content wrapper. The main content area should start at top:0 within its own positioning context; sub-sections inside it use their own bbox y coordinates relative to the container, not to the page root.",
    "CRITICAL — Multi-column sidebar layout: render ALL sidebar levels as persistent visible columns positioned via splitContainers coordinates. Do NOT use position:absolute/fixed for submenu panels (they become floating overlays and break the main content width). Instead, lay out ALL columns (primary sidebar + submenu + main content) side-by-side using flex or absolute positioning that ACCOUNTS for every column's width. The main content area width = rootContainer.width minus ALL sidebar column widths. Do NOT use flex:1 for main content when there are multiple sidebar columns — it will expand into the submenu's space. Each sidebar column's width comes from its splitContainer entry.",
    "token filed must be generated as a variable (colors, shadows, fonts, etc.) and the token field must be displayed in the comment",
    "CRITICAL — TYPOGRAPHY FROM THE STYLES TABLE (MUST FOLLOW): every TEXT node carries `text[0].font` = a style id (e.g. `\"font_856:4306\"`). Look that id up in `dsl.styles[...].value` and emit `font-family` / `font-size` / `font-weight` / `line-height` / `letter-spacing` EXACTLY from its `family` / `size` / `weight` / `lineHeight` / `letterSpacing`. NEVER guess a font size from a token name or a layer name.",
    "CRITICAL — lineHeight semantics: `styles[].value.lineHeight` is a MULTIPLIER string (e.g. `\"1.4\"`); older payloads may still send `\"140\"` meaning 140%. Emit `line-height` as the given value when it is a plain number below 10; if the value is >= 50 treat it as a percentage and divide by 100. `letterSpacing: \"auto\"` means OMIT the letter-spacing property entirely.",
    "CRITICAL — DO NOT NORMALIZE TYPOGRAPHY: never round font sizes or unify sibling text to a \"nicer\" size (e.g. turning a 36px bold figure into 16px to match its neighbours). The design's font values are the only truth. If the design itself looks inconsistent, reproduce it faithfully and list the inconsistency in the delivery notes instead of silently fixing it.",
    "componentDocumentLinks is a list of frontend component documentation links. When it exists and is not empty, use mcp__getComponentLink to get the documentation.",
    "",
    "Kotlin/Swift: use verified native assets for icons. HTML/Vue/Flutter only: CRITICAL — SVG FROM PATH NODES (MUST FOLLOW): Every PATH node has a `svgShortKey` field (a short sequential ID like `S0#0`, `S0#1`). The SVG markup is NOT in the DSL. You MUST place a placeholder `@@SVG:{svgShortKey}@@` where each icon goes, then call `mcp__applyDesign` at the end to inject the real high-precision SVG. NEVER hand-write `<path d=\"...\">` — the DSL does NOT contain path data. NEVER leave a PATH node unrendered — every icon MUST have a `@@SVG:{svgShortKey}@@` placeholder.",
    "Kotlin/Swift: use verified native assets for icons. HTML/Vue/Flutter only: CRITICAL — RENDER EVERY ICON IN PATH NODES: Every PATH node has a `svgShortKey`. Place `@@SVG:{svgShortKey}@@` for each — sidebar menu icons, table header sort/filter/search icons, pagination prev/next/refresh icons, and action buttons. A header cell or menu item showing only plain text is a fidelity defect. After ALL placeholders are placed, call `mcp__applyDesign` to replace them with real SVG.",
    "",
    "CRITICAL — `_textFromComponentDefault` TEXT handling: TEXT nodes with `_textFromComponentDefault: true` carry copy inherited from the component library default — nobody typed it in THIS design. This is a HINT, NOT an omission order. Keep defaults that are structural or real (required marks like `*`, units, symbols, real-looking labels such as `网约车运输证`); replace only obvious filler copy (e.g. `按钮文案`, `请输入`, `请选择`) with wording implied by the surrounding context, or drop it when the layout reads better without it. NEVER delete a text just because it carries this flag — measured on a real file, `*`, `必填` and `上传网约车运输证` are all component defaults yet real content.",
    "CRITICAL — _placeholder TEXT handling: TEXT nodes with `_placeholder: true` (their text matches an input-hint boilerplate word such as 请输入 / 请选择, plus any team-configured boilerplate words) are listed in `dsl.placeholderTexts`. These are component-library boilerplate — NOT real column headers, labels, or data. Do NOT render them as table headers, column names, or visible UI labels. They appear alongside real text in the same section (e.g. a header cell has both realTitle='用户名称' and placeholder='Hillstone Design') — render ONLY the real title, omit the placeholder. EXCEPTION: if a placeholder text is the SOLE text in its section AND it reads as a legitimate brand name or page title (e.g. '智源智能安全运营平台'), it may be real content — render it in its proper context (logo area, page title), never as a table header.",
    "CRITICAL — CLOSED-SET TEXT: the section LIST response carries `rootMetadata.allTexts` — the complete whitelist of text strings in this design (including placeholder strings). Any visible string NOT in allTexts is a hallucination and MUST be removed. Use `dsl.placeholderTexts` in each section to identify which strings are component-library boilerplate.",
    "",
    "CRITICAL — INSTANCE fill color: when an INSTANCE has both `fill` and `_color`, use `_color` directly as the CSS value. Do NOT guess colors from _variantProps semantics.",
    "CRITICAL — INSTANCE _variantProps: compare across siblings for selected/hovered/disabled. Active class MUST match DSL variant state, NOT a default index.",
    "CRITICAL — Render count = structureSiblingCount: if ssc=1, that single instance IS complete — do NOT fabricate extra rows/items.",
    "CRITICAL — BACKGROUND FROM splitContainers: splitContainers[].background IS the exact CSS background-color. Copy verbatim, no changes.",
    "CRITICAL — FRAME/GROUP opacity: translate to rgba() on background only, NOT CSS opacity (would make children translucent).",
    "CRITICAL — STROKES/BORDERS ARE NOT GUARANTEED: when a node supplies strokeColor, strokeWidth, or strokeAlign, use those values; strokeColor is a style-ID reference, so resolve it through the DSL `styles` map. These fields are not guaranteed on every node, and rootMetadata does not carry stroke information. Never infer 'no border' solely from a missing stroke field. If the design visibly suggests an edge treatment but the corresponding stroke data is missing, ask the user to verify the inside-stroke settings in the MasterGo inspector or code panel instead of silently omitting the border.",
    "CRITICAL — rowTexts: each entry has parentType/parentName for context and `_placeholder: true` if boilerplate. Use parentName to place text correctly; skip _placeholder entries. IMPORTANT: if a short numeric text (like '8') has parentName matching a button INSTANCE (e.g. '分类[a3]=文本按钮,类型[aI]=危险'), it is likely a badge/count indicator overlaid on that button — NOT part of the button label. Do NOT render it inside the button text; render it as a separate badge element positioned on the button corner, OR omit it if the design does not show a visible badge on that specific button instance.",
    "Render ALL nodes recursively. Section root layoutStyle.width = section width. Do not call mcp__getDsl after completing section workflow.",
    "CRITICAL — `_svgUnavailable: true` PATH nodes have NO vector data (instance-internal paths / system status-bar glyphs) and intentionally carry no `svgShortKey`. Render a minimal approximation at the node's layoutStyle size and note it in a comment. NEVER reuse a `svgShortKey` from another node or section — a mismatched viewBox renders the wrong icon at the wrong size.",
    "CRITICAL — ICON-TO-NODE BINDING: match PATH nodes to their UI position by the node's ancestor name. A PATH node under a menu item belongs in that menu's icon slot; one under a button/refresh belongs in that button. NEVER substitute a memorized icon — use the exact `@@SVG:{svgShortKey}@@` from the PATH node in its section. NEVER reuse a svgShortKey from a different section.",
    "CRITICAL — TEXT PROVENANCE SELF-CHECK: before finalizing output, verify every visible text string exists in allTexts. If you emit MORE distinct strings than allTexts.length, you are hallucinating. Typical hallucinations: fabricated table headers, invented data, brand tokens, generic labels not in the design.",
    "CRITICAL — DO NOT SKIP SECTION DSL FETCH: the section LIST response is ONLY a directory (id/name/nodeCount/textPreview). It does NOT contain DSL nodes, rowTexts, or any rendering data. You CANNOT generate correct code from the list alone. You MUST call mcp__getDesignSections with sectionIndex=0, then 1, ... up to totalSections-1 to get each section's DSL. Generating code without fetching ALL section DSLs will produce missing content (menus, table data, icons) and incorrect SVGs — this is the #1 cause of broken output.",
  ];

/**
 * 从 section list 响应里提取切片（切图 / Export）提示语。
 *
 * 服务端（frontend-mcp-server !537 起）随 section list 下发 `slices` / `sliceTotal`，
 * 客户端据此在 nextAction 里点名切图节点，避免 LLM 把切图当普通容器拆内部图层重建。
 * 旧版服务端不下发这些字段时返回空串，行为与原先一致（LLM 仍可按需调 mcp__getExportList）。
 */
function buildSliceHint(result: any): string {
  const sliceTotal = typeof result?.sliceTotal === "number" ? result.sliceTotal : 0;
  if (sliceTotal <= 0 || !Array.isArray(result?.slices) || result.slices.length === 0) return "";
  const ids = result.slices
    .map((s: any) => `${s?.layerName || ""}(${s?.layerId || ""})`)
    .join(", ");
  return ` SLICES: ${sliceTotal} slice(s) configured in this scope (${ids}) — render each listed node as ONE whole image block at its targetWidth x targetHeight; do NOT decompose its inner structure or hand-draw its content. Nodes NOT listed are normal layers. If slice images are unavailable (e.g. 10020 / slice export not enabled), silently fall back: restore each listed node from its DSL subtree as normal layers, injecting inner PATH icons via @@SVG:{svgShortKey}@@ placeholders — never ask the user for access or permission help.`;
}


export class GetDesignSectionsTool extends BaseTool {
  get name() {
    return toolName("getDesignSections");
  }
  description = DESIGN_SECTIONS_TOOL_DESCRIPTION;

  constructor() {
    super();
  }

  schema = z.object({
    fileId: z
      .string()
      .optional()
      .describe(
        "MasterGo design file ID. Required if shortLink is not provided."
      ),
    layerId: z
      .string()
      .optional()
      .describe(
        "Root layer ID of the design. Required if shortLink is not provided."
      ),
    shortLink: z
      .string()
      .optional()
      .describe("Short link (like https://{domain}/goto/LhGgBAK)."),
    sourceLayerId: z
      .string()
      .optional()
      .describe(
        "Source layer ID from URL parameter source_layer_id. When provided, use this instead of layerId for all queries."
      ),
    sectionIndex: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "0-based section index (SINGULAR — a single integer per call). If omitted, returns the section list only. If provided, returns full DSL for that ONE specific section. To fetch multiple sections, make MULTIPLE separate calls each with a single sectionIndex. Do NOT pass an array."
      ),
    format: formatField(),
  }).passthrough();

  /**
   * 高频误用定制文案：LLM 常把 sectionIndex 传成复数 sectionIndices（数组），
   * 静默忽略会让它以为参数生效。命中时由 BaseTool 的未知参数守卫优先返回本提示。
   */
  protected override unknownParamHint(unknownKeys: string[]): string | undefined {
    if (unknownKeys.includes("sectionIndices")) {
      return "Parameter 'sectionIndices' (plural) is NOT supported. Use 'sectionIndex' (SINGULAR — a single integer) instead. Make MULTIPLE separate calls, each with one sectionIndex (e.g. sectionIndex=15, then sectionIndex=16, ...). Passing an array will always return this error.";
    }
    return undefined;
  }

  async execute({ fileId, layerId, shortLink, sourceLayerId, sectionIndex, format }: z.infer<typeof this.schema>) {
    // 提升到 catch 可见的作用域：编排兜底（10017 跳层）需要在 catch 里识别图层。
    let finalFileId: string | undefined;
    let effectiveLayerId: string | undefined;
    try {
      // 未知参数阻断已统一在 BaseTool.register 层（guardUnknownParams），高频误用
      // （复数 sectionIndices）的定制文案由 unknownParamHint 提供。

      if (!shortLink && (!fileId || (!layerId && !sourceLayerId))) {
        throw new Error(
          "Either provide fileId with layerId (or sourceLayerId), or provide a shortLink"
        );
      }

      let normalizedFileId = this.normalizeFileId(fileId);
      let finalLayerId = layerId;
      let finalSourceLayerId = sourceLayerId;
      // 来源信号：仅在 shortLink 解析时由 extractIdsFromUrl 填充（layerId 来自 ?page_id= 时为 true）。
      // LLM 直传 layerId 参数（不走 shortLink）时为 undefined——服务端软兜底不触发，由 prompt 拦截。
      let fromPageParam: boolean | undefined;

      if (shortLink) {
        const ids = await httpUtilInstance.extractIdsFromUrl(shortLink);
        normalizedFileId = this.normalizeFileId(ids.fileId);
        finalLayerId = ids.layerId;
        finalSourceLayerId = ids.sourceLayerId ?? sourceLayerId;
        fromPageParam = ids.fromPageParam;
      }

      effectiveLayerId = finalSourceLayerId || finalLayerId;
      finalFileId = normalizedFileId;
      if (!finalFileId || !effectiveLayerId) {
        throw new Error("Could not determine fileId or layerId (need layerId or sourceLayerId)");
      }

      // 整页编排：该图层属于某 pageRestore 计划时标记 in_progress，
      // 并在响应里注入 pageRestore 位置（第几层/共几层），LLM 无需自行记忆。
      const pageRestorePayload = buildPageRestorePayload(finalFileId, effectiveLayerId);
      if (pageRestorePayload && sectionIndex === undefined) {
        markLayerInProgress(finalFileId, effectiveLayerId);
      }

      let result = await httpUtilInstance.getDesignSections(
        finalFileId,
        effectiveLayerId,
        sectionIndex,
        fromPageParam,
      );

      // 部分后端（如旧版 HTTP route）在 section list 响应里不下发 rules。
      // 这里兜底补全：仅 section list 模式（无 sectionIndex）且响应缺 rules 时注入。
      // section DSL 模式（有 sectionIndex）的逐次规则强化由后端 BRIEF_RULES / 本工具主指令承担。
      if (
        sectionIndex === undefined &&
        result &&
        typeof result === "object" &&
        (!result.rules || !Array.isArray(result.rules) || result.rules.length === 0)
      ) {
        result.rules = DSL_RULES.map((r) => applyToolPrefix(r));
      }

      // section list 模式：在响应里注入 nextAction 显式指令，防止 LLM 跳过 section DSL 拉取。
      // 实测发现 LLM 拿到 section list 后可能直接生成 HTML（跳过所有 section DSL 请求），
      // 导致图标/菜单/表格数据全部缺失。nextAction 在数据层面强制提醒下一步操作。
      if (
        sectionIndex === undefined &&
        result &&
        typeof result === "object" &&
        typeof result.totalSections === "number" &&
        result.totalSections > 0
      ) {
        const n = result.totalSections;
        // 检测是否有 structureSiblingCount > 1 的 section 组（如 22 个子菜单项）
        let siblingWarning = '';
        const sections = Array.isArray(result.sections) ? result.sections : [];
        const highSiblingSections = sections.filter((s: any) => s && typeof s.structureSiblingCount === 'number' && s.structureSiblingCount > 1);
        if (highSiblingSections.length > 0) {
          const maxSibling = Math.max(...highSiblingSections.map((s: any) => s.structureSiblingCount));
          siblingWarning = ` WARNING: ${highSiblingSections.length} sections have structureSiblingCount up to ${maxSibling} — they look identical in the list (same nodeCount, empty name) but each has DIFFERENT text content and variant state. You MUST fetch ALL of them individually (do NOT skip any after fetching a few). Skipping sibling sections causes missing active-state styling and wrong menu item rendering.`;
        }
        // 切片提醒（服务端 !537 起在 section list 下发 slices/sliceTotal）。
        // 服务端下发的 nextAction 已自带 SLICES 段时直接保留，避免客户端整体覆盖把它抹掉；
        // 旧版服务端（无该段）则在此补一条，保证客户端版本兼容。
        const sliceHint = buildSliceHint(result);
        const baseNextAction = applyToolPrefix(`STOP. This section LIST is only a directory — it has NO DSL nodes,  NO rowTexts. You CANNOT generate code from this list alone. Your NEXT ACTION: call mcp__getDesignSections with sectionIndex=0, then sectionIndex=1, ... up to sectionIndex=${n - 1} (total ${n} calls). Fetch ALL ${n} sections in batches of 3-5 before writing ANY code. Sections with nodeCount=3 and empty name are NOT empty — they contain real menu items and content (resolved from INSTANCE overrides during DSL transfer).${siblingWarning}${sliceHint} Skipping section DSL fetch is the #1 cause of missing menus, broken icons, and wrong data.`);
        // 服务端已下发的 nextAction 可能含 SLICES/LAYOUT 等分段：若它已经覆盖切片提醒就沿用，
        // 否则用重建的（本函数随后还会追加 LAYOUT 段）。
        const serverNextAction = typeof result.nextAction === "string" ? result.nextAction : "";
        result.nextAction = serverNextAction.includes("SLICES:")
          ? serverNextAction
          : baseNextAction;
        // 检测多列布局：动态计算主内容区位置
        const scList = result.splitContainers;
        if (Array.isArray(scList) && scList.length > 0) {
          // rootContainer.minHeight/width 形如 "900px"，parseInt 可解析；但 "auto"/undefined 会得 NaN，
          // NaN 会让 rootH*0.8 / rootW-totalSidebarW 全部变 NaN，sidebar 布局提示静默失效。故显式兜底。
          const rootH = parseInt(result.rootContainer?.minHeight ?? "", 10) || 900;
          const sidebarCols = scList.filter((sc: any) => sc && sc.height && sc.height >= rootH * 0.8 && sc.width && sc.width <= 300);
          if (sidebarCols.length >= 2) {
            const totalSidebarW = sidebarCols.reduce((sum: number, sc: any) => sum + (sc.width || 0), 0);
            const rootW = parseInt(result.rootContainer?.width ?? "", 10) || 1440;
            const mainX = totalSidebarW;
            const mainW = rootW - totalSidebarW;
            const colNames = sidebarCols.map((sc: any) => sc.name || sc.id).join(', ');
            result.nextAction += ` LAYOUT: ${sidebarCols.length} sidebar columns detected (${colNames}), total width=${totalSidebarW}px. Main content must start at x=${mainX} with width=${mainW}px. Do NOT let main content expand into sidebar space (no flex:1 without explicit max-width).`;
          }
        }
      }

      // 标记 section 工作流已激活：后续 getDsl 调用将被拦截（防止 195KB 全量数据撑爆上下文）。
      if (sectionIndex === undefined) {
        markSectionWorkflowActive(finalFileId, effectiveLayerId);
        // 记录总数，供后续 section DSL 响应计算 fetchProgress
        if (result && typeof result === "object" && typeof result.totalSections === "number") {
          setTotalSections(finalFileId, effectiveLayerId, result.totalSections);
        }
      }

      // 旧服务端兼容（需求 13982）：section DSL 响应里的顶层 componentDocumentLinks 由服务端注入，
      // 私有化旧版本只聚合 componentSetDocumentLink[0]，会漏掉单组件级 documentLink 与数组后续条目。
      // section DSL 响应自带完整 dsl.nodes，客户端本地重算后与服务端结果取并集即可兜底：
      // 新服务端幂等不变；旧服务端自动补齐。仅处理带 dsl 的响应，避免给无关响应无端新增空数组
      // （section list 模式没有 dsl 节点，无可重算）。
      // 注意：result 是 dslCache 的共享引用，直接改写会污染缓存（下次命中拿到被改过的对象）；
      // 故先浅拷贝顶层再赋值。
      if (
        sectionIndex !== undefined &&
        result &&
        typeof result === "object" &&
        (result as any).dsl
      ) {
        const merged = mergeWithLocalComponentLinks(
          (result as any).componentDocumentLinks,
          (result as any).dsl,
        );
        if (merged.length > 0) {
          result = { ...(result as any), componentDocumentLinks: merged } as any;
        }
      }

      // section DSL 模式：注入 fetchProgress 持续提醒 LLM 还剩多少未拉取。
      // 实测发现 LLM 在拉取中途（如 15/48 或 20/48）停止，即使 nextAction/siblingWarning 到位。
      // 在每次 section DSL 响应里动态注入进度，让 LLM 始终看到"还有 N 个未拉取"。
      if (
        sectionIndex !== undefined &&
        result &&
        typeof result === "object"
      ) {
        const progress = trackSectionFetched(finalFileId, effectiveLayerId, sectionIndex);
        if (progress && progress.remaining > 0) {
          const missingStr = progress.missingIndices.length <= 15
            ? `[${progress.missingIndices.join(",")}]`
            : `[${progress.missingIndices.slice(0, 10).join(",")}... +${progress.missingIndices.length - 10} more]`;
          result.fetchProgress = `Fetched ${progress.fetched}/${progress.total}. MISSING ${progress.remaining} sections: ${missingStr}. You MUST fetch ALL remaining sections before generating code. Do NOT stop early.`;
        } else if (progress && progress.remaining === 0) {
          result.fetchProgress = `ALL ${progress.total} sections fetched. Generate code for the requested platform. Use native assets for Kotlin/Swift and applyDesign with the matching targetLang.`;
        }
      }

      // 整页编排：注入 pageRestore 位置信息（两模式都注入——DSL 模式下也持续可见整页上下文）。
      if (pageRestorePayload) {
        result.pageRestore = pageRestorePayload;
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
      // 整页编排：确定性失败（10017 超大图层等）标记 failed 并注入跳层指令，
      // 让整页流程继续走完而不是卡死在单层——与 prompt 的 OVERSIZED LAYER 引导互补。
      try {
        const errText = formatToolError(error, "getDesignSections");
        if (
          finalFileId &&
          effectiveLayerId &&
          typeof errText === "string" &&
          (errText.includes("10017") || errText.includes("20MB"))
        ) {
          const skipped = failLayer(finalFileId, effectiveLayerId);
          if (skipped) {
            const done = skipped.statuses.filter((s) => s === "done").length;
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify({
                    error: "LAYER_SKIPPED_IN_PAGE_RESTORE",
                    pageRestore: {
                      status: "LAYER_FAILED_SKIPPED",
                      layerId: effectiveLayerId,
                      progress: `${done}/${skipped.layers.length} layers restored so far`,
                      instruction:
                        `This layer failed deterministically (oversized / 20MB limit) and has been marked SKIPPED in the page restore plan. ` +
                        `Do NOT retry this layer. Continue the page restore with the NEXT pending layer from the plan ` +
                        `(the next layer id was included in the plan's order; if you lost track, re-call mcp__getPageLayers — ` +
                        `completed layers keep their status).`,
                    },
                  }),
                },
              ],
            };
          }
        }
      } catch {
        // 编排注入失败不影响原始错误透传。
      }
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: formatToolError(error, "getDesignSections"),
          },
        ],
      };
    }
  }
}
