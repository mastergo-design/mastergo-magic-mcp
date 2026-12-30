import { scheduleSection } from "./section-queue";
import { currentSessionKey, sessionKey, sessionValue } from "../auth/tool-session";
import axios, { AxiosRequestConfig } from "axios";
import { parseRules, parseNoRule, parseProxy, getEffectiveHeaders } from "./args";
import { resolveBaseUrl, resolveAccessToken, maybeProactiveRefresh, forceRefreshTokens, isExpiredForRetry, wasRefreshed } from "../auth/token-source";
import { loginCommand, patMigrationHint } from "../auth/auth-gate";
import { create401RetryHandler } from "./api-401-retry";
import { loadCredential } from "../auth/credential-store";
import { applyToolPrefix } from "./tool-prefix";
import https from "https";
import { HttpsProxyAgent } from "https-proxy-agent";

/**
 * OAuth 凭证的 401 单次重试——逻辑在 ./api-401-retry（独立模块，可测），
 * 这里只做 axios 接线：响应拦截器对全局 axios 生效，一处覆盖所有请求点。
 */
axios.interceptors.response.use(
  (resp) => resp,
  create401RetryHandler({
    resolveCredential: (baseUrl) => {
      const cred = resolveAccessToken(baseUrl);
      return cred ? { token: cred.token, source: cred.source, sessionId: cred.cred?.sessionId } : null;
    },
    wasRefreshed,
    forceRefresh: (baseUrl, sent) => forceRefreshTokens(baseUrl, sent).then((r) => r?.accessToken ?? null),
    getBaseUrl: () => {
      try {
        return getBaseUrl();
      } catch {
        return "";
      }
    },
    isCredentialExpired: (baseUrl) => {
      const cred = loadCredential(baseUrl);
      return !!cred && isExpiredForRetry(cred);
    },
    // PAT 撞 401：错误原样抛出的同时附迁移引导（error.mgAuthHint → formatToolError 透出）
    patMigrationHint: (baseUrl) => patMigrationHint(baseUrl),
    oauthLoginHint: (baseUrl) => `OAuth 授权未通过，请重新登录：${loginCommand(baseUrl)}`,
  })
);

// Configure proxy from --proxy arg or HTTP_PROXY/HTTPS_PROXY env vars
const proxyUrl =
  parseProxy() ||
  process.env.HTTPS_PROXY ||
  process.env.https_proxy ||
  process.env.HTTP_PROXY ||
  process.env.http_proxy;

if (proxyUrl) {
  try {
    // keepAlive：stdio 长驻进程对同 baseUrl 高频调用，复用 TCP+TLS 连接降低 P99 延迟。
    const proxyAgent = new HttpsProxyAgent(proxyUrl, {
      rejectUnauthorized: false,
      keepAlive: true,
      keepAliveMsecs: 30_000,
      maxSockets: 50,
      maxFreeSockets: 8,
    });
    axios.defaults.httpAgent = proxyAgent;
    axios.defaults.httpsAgent = proxyAgent;
    // Disable axios built-in proxy to avoid double-proxying via proxy-from-env
    axios.defaults.proxy = false;
  } catch {
    throw new Error(`Invalid proxy URL: ${proxyUrl}`);
  }
} else {
  axios.defaults.httpsAgent = new https.Agent({
    rejectUnauthorized: false,
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 50,
    maxFreeSockets: 8,
  });
}

// DSL response interface
export interface DslResponse {
  [key: string]: any;
}

// ---- Section / SVG / Text / applyDesign response types ----
// 服务端返回的结构化响应。字段较多且部分由 LLM 工具动态注入(rules/nextAction/fetchProgress),
// 故统一用宽松基类(允许任意扩展),再在已确定结构的字段上标注类型。

/** section 列表/单片 DSL 响应(消费方会动态加 rules/nextAction/fetchProgress) */
export interface DesignSectionsResponse {
  sections?: any[];
  totalSections?: number;
  rootMetadata?: { allTexts?: string[]; width?: number; height?: number; [k: string]: any };
  rootContainer?: { minHeight?: string; width?: string; [k: string]: any };
  splitContainers?: any[];
  allTexts?: string[];
  nextAction?: string;
  fetchProgress?: string;
  sectionIndex?: number;
  dsl?: any;
  nodeCount?: number;
  svgNodeCount?: number;
  hasStrippedSvgs?: boolean;
  structureSiblingCount?: number;
  /** 允许动态注入 rules 等字段 */
  [k: string]: any;
}

/** getPageLayers 响应：某 page 下的全部图层级摘要列表 */
export interface PageLayersResponse {
  fileId: string;
  pageLayerId?: string;
  pageName?: string;
  pageType?: string;
  totalLayers?: number;
  layers?: Array<{
    id: string;
    name: string;
    type: string;
    depth: number;
    parentId?: string;
    childrenCount: number;
    width?: number;
    height?: number;
  }>;
  /** fileId-only 模式：服务端返回 mode=filePages 时为 true，此时是页面列表而非图层列表 */
  mode?: string;
  pages?: Array<{ id: string; name?: string; index?: string; isDefault?: boolean }>;
  defaultPageId?: string;
  /** 超过 MAX_LAYERS 上限时为 true，layers 被截断 */
  partial?: boolean;
  message?: string;
  [k: string]: any;
}

/** 切图字节缓存清单响应（GET /mcp/export-asset 不带 exportId 时返回） */
export interface ExportAssetListResponse {
  fileId: string;
  layerId: string;
  total: number;
  assets: Array<{
    exportId: string;
    layerId: string;
    format: string;
    width?: number;
    height?: number;
    bytes: number;
    fileName: string;
  }>;
  [k: string]: any;
}

/** 单个切图配置项（GET /mcp/export-list 的 exports[] 元素） */
export interface ExportListItem {
  /** 导出项自身 id（如 "2:0"），下载时用作 exportId */
  id: string;
  /** 承载该导出项的图层 id（如 "1:3"） */
  layerId: string;
  layerName?: string;
  layerType?: string;
  fileType: number;
  /** 人类可读格式名：PNG / JPG / SVG / PDF / WEBP / AVIF */
  format?: string;
  sizeType?: number;
  sizeValue?: number;
  sizeRule?: string;
  isSuffix?: boolean;
  exportQuality?: number;
  isBKVisible?: boolean;
  width?: number;
  height?: number;
  targetWidth?: number;
  targetHeight?: number;
  [k: string]: any;
}

/** 切图配置清单响应（GET /mcp/export-list） */
export interface ExportListResponse {
  fileId: string;
  layerId: string;
  scope?: string;
  resolvedPageId?: string;
  pageName?: string;
  total: number;
  skipped?: { missingLayer: number; removedLayer: number };
  /** 切图子树内图片填充的 imageRef（渲染时服务端据此带图） */
  imageRefs?: string[];
  exports: ExportListItem[];
  note?: string;
  guidance?: string;
  [k: string]: any;
}

/** POST /mcp/render-layers 的响应（形状与切图渲染一致，exportId === layerId）。 */
export interface RenderLayersResponse {
  fileId: string;
  scope: string;
  total: number;
  dir?: string;
  assets: ExportAssetListResponse["assets"];
  skipped: Array<{ layerId: string; reason: string }>;
  images?: { loaded: number; skipped: Array<{ ref: string; reason: string }> };
  server?: {
    successCount?: number;
    itemCount?: number;
    payloadBytes?: number;
    imageLoaded?: number;
    elapsedMs?: number;
  };
  note?: string;
  truncated?: boolean;
  guidance?: string;
  [k: string]: any;
}

/** 渲染结果（POST /mcp/export-render） */
export interface ExportRenderResponse {
  fileId: string;
  layerId: string;
  scope?: string;
  total: number;
  dir?: string;
  assets: ExportAssetListResponse["assets"];
  skipped: Array<{ exportId?: string; layerId?: string; reason: string }>;
  images?: { loaded: number; skipped: Array<{ ref: string; reason: string }> };
  server?: {
    successCount?: number;
    itemCount?: number;
    payloadBytes?: number;
    imageLoaded?: number;
    elapsedMs?: number;
  };
  note?: string;
  truncated?: boolean;
  guidance?: string;
  [k: string]: any;
}

/** extractSvg 响应(分页) */
export interface ExtractSvgResponse {
  totalCount: number;
  count: number;
  svgs: Array<{
    name: string;
    id: string;
    svg: string;
    /** L5a：SVG 源节点在父容器坐标系下的尺寸与偏移（相对坐标，非页面绝对坐标） */
    layout?: { width: number; height: number; relativeX: number; relativeY: number };
  }>;
  page?: number;
  pageSize?: number;
  hasMore?: boolean;
  [k: string]: any;
}

/** applyDesign 替换报告 */
export interface ApplyDesignReport {
  svgTotal?: number;
  svgReplaced?: number;
  svgUnresolved?: string[];
  textTotal?: number;
  textReplaced?: number;
  textUnresolved?: string[];
  fabricatedPaths?: string[];
  [k: string]: any;
}

/** applyDesign 响应 */
export interface ApplyDesignResponse {
  patchedCode: string;
  report?: ApplyDesignReport;
  note?: string;
  warning?: string;
  error?: string;
  [k: string]: any;
}

// Code generation response interface
export interface CodeResponse {
  code: string;
  [key: string]: any;
}

/**
 * 客户端自报身份：User-Agent 与 X-MG-Client，供服务端做来源统计。
 *
 * 背景：服务端（frontend-mcp-server）此前不读 UA、CLI 也不自报，导致
 * "用户从哪个客户端来"无法归因——见《MagicMCP用户来源分析构建方案-20261126.md》。
 * 本 CLI 是唯一有升级通道的形态，自报版本号后服务端可按真实版本占比
 * 数据驱动地推进 PAT 退役（P3 五步渐退）。
 *
 * 安全约束：自报头可被任何调用方伪造，仅用于服务端日志分析与统计，
 * 不构成鉴权或限流豁免依据（IP 类元数据不可信原则）。
 */
// 静态头缓存：Content-Type/Accept/UA/自报头/自定义头在进程启动后不变，memo 安全。
// ⚠ `X-MG-UserAccessToken` **不在**缓存里——OAuth 模式下 refresh 会轮换 token，
// boot memo 会导致刷新后仍带旧 token（401 循环直到重启）。鉴权头每次请求现场求值。
let _staticHeaderCache: Record<string, string> | null = null;

function getStaticHeaders(): Record<string, string> {
  if (_staticHeaderCache) return _staticHeaderCache;
  _staticHeaderCache = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": `${CLIENT_SELF_ID.name}/${CLIENT_SELF_ID.version} node/${process.version}${HOST_SUFFIX}`,
    "X-MG-Client": `${CLIENT_SELF_ID.name}/${CLIENT_SELF_ID.version}${HOST_SUFFIX}`,
    ...getEffectiveHeaders(),
  };
  return _staticHeaderCache;
}

// 导出：getComponentLink 等工具需要按「仅同域携带凭据」策略自行组头（SSRF 防护配套）。
export const getCommonHeader = (): Record<string, string> => {
  const headers = { ...getStaticHeaders() };
  // 每次请求求值鉴权 token（OAuth 凭证文件优先，回落 PAT）。
  // 临期（<5min）时 fire-and-forget 触发主动续期，下一次请求即带新 token。
  const baseUrl = getBaseUrl();
  const resolved = resolveAccessToken(baseUrl);
  const expected = currentSessionKey();
  if (expected && (!resolved || expected !== sessionKey(baseUrl, resolved))) {
    throw new Error("授权已变化，请重新调用工具。");
  }
  if (resolved?.source === "oauth_device") maybeProactiveRefresh(baseUrl);
  if (resolved?.token) headers["X-MG-UserAccessToken"] = resolved.token;
  return headers;
};
// 与 src/index.ts 的 McpServer version 同源（esbuild resolveJsonModule 打包）。
import packageJson from "../../package.json";
import { getHostInfo } from "./host-detect";
const CLIENT_SELF_ID = {
  name: "magic-mcp-cli",
  version: packageJson.version ?? "unknown",
} as const;

/**
 * 宿主标识（谁启动了本 CLI）。
 *
 * ## 双字段设计：`host=` + `hostRaw=`
 *
 * - **`host=<短名>`**：已知平台的可读短名（`vscode` / `trae` / `workbuddy`），
 *   服务端可直接按它聚合统计；
 * - **`hostRaw=<原始值>`**：原始标识（macOS bundle id / 命中的环境变量前缀 /
 *   TERM_PROGRAM）。**未知平台靠它兜底**——日志里出现新的 raw 值时，
 *   事后在服务端起短名即可，**不需要再发一版 CLI**。
 *
 * 为什么需要 raw：2026-12-01 教训——早期只报短名，遇到未知平台（如未来的
 * Trae CN）只能返回 null，必须改代码 + 发版 + 等用户升级才能统计到。
 * 加 raw 后，新平台自动出现在日志里（形如 `hostRaw=com.bytedance.trae.cn`），
 * 你翻日志时就能发现「有新平台来了」。
 *
 * ## ⚠ 字节预算（硬约束）
 *
 * 服务端对 `X-MG-Client` 截断到 **64 字节**（`MAX_SELF_REPORT_BYTES`）。
 * 前缀 `magic-mcp-cli/0.2.25` 已占约 21 字节，剩余约 43 字节要装两个字段。
 * 实测 `host=workbuddy hostRaw=com.tencent.workbuddy.mac` 会撑到 69 字节 →
 * **raw 被截断成半截值，比不报更糟**（截断后的 bundle id 无法回溯）。
 *
 * 因此：**raw 只在「短名缺失」时才报**（短名已知时 raw 只是冗余信息，
 * 而未知平台恰恰是短名为 null 的情况——正好是 raw 唯一真正有用的场景）。
 * 两者互斥，字节预算始终够用。
 *
 * 格式（追加在 X-MG-Client 尾部）：
 * ```
 * X-MG-Client: magic-mcp-cli/0.2.26 host=vscode                     ← 已知平台
 * X-MG-Client: magic-mcp-cli/0.2.26 hostRaw=com.byteDance.trae.cn    ← 未知平台
 * ```
 * ⚠ 绝不能改到 `/` 之前——服务端 `.split('/')[1]` 取版本号，主机名塞进 name 段
 * 会污染版本统计。
 */
/** 服务端对 X-MG-Client 的截断阈值（与 request-source.ts 的 MAX_SELF_REPORT_BYTES 对齐）。 */
const SELF_REPORT_MAX_BYTES = 64;

const HOST_SUFFIX = (() => {
  const info = getHostInfo();
  // 优先报短名；短名缺失时才报 raw（互斥，见上方字节预算说明）
  if (info.short) return ` host=${info.short}`;
  if (info.raw) {
    const safeRaw = info.raw.replace(/[^\w.-]/g, "");
    if (safeRaw) {
      // **动态**计算剩余字节预算——不写死长度，因为版本号会变
      // （0.2.25 是 20B 前缀，0.2.100 会多 1B），且 raw 可能含非 ASCII。
      const prefix = `${CLIENT_SELF_ID.name}/${CLIENT_SELF_ID.version} hostRaw=`;
      const budget = SELF_REPORT_MAX_BYTES - Buffer.byteLength(prefix, "utf8");
      if (budget <= 0) return "";
      // 按**字节**截断（slice 是字符，非 ASCII 会超）
      let trimmed = safeRaw;
      while (trimmed.length > 0 && Buffer.byteLength(trimmed, "utf8") > budget) {
        trimmed = trimmed.slice(0, -1);
      }
      return trimmed ? ` hostRaw=${trimmed}` : "";
    }
  }
  return "";
})();

// Memoized: the base URL is fixed at process boot (API_BASE_URL env / --url argv)
// and this is called on every HTTP request. A parse failure is NOT cached, so the
// next call re-evaluates (and re-throws) — caching an error would make a bad state
// permanent.
let _baseUrlCache: string | null = null;
// 导出：getComponentLink 需用它构造 SSRF 校验的 allowHosts（放行用户配置的部署地址）。
export const getBaseUrl = (): string => {
  if (_baseUrlCache !== null) return _baseUrlCache;
  const url = resolveBaseUrl();
  try {
    // 解析URL
    const urlObj = new URL(url);

    // 提取域名和协议
    const protocol = urlObj.protocol;
    const hostname = urlObj.hostname;
    const port = urlObj.port;

    // 构建基础URL
    let baseUrl = `${protocol}//${hostname}`;
    if (port) {
      baseUrl += `:${port}`;
    }

    _baseUrlCache = baseUrl;
    return _baseUrlCache;
  } catch {
    throw new Error(
      `无效的URL格式: ${url}。请提供正确的URL格式，例如: https://mastergo.com`
    );
  }
};

// Compare only the host (hostname + port) of two URLs, ignoring protocol/path.
// Returns false on any parse error rather than throwing. Exported for unit tests.
// SECURITY: this gates whether a user/LLM-supplied shortLink may receive our
// credentials — a wrong `true` here leaks X-MG-UserAccessToken (and custom gateway
// auth) to an attacker-controlled host.
export const isSameHost = (a: string, b: string): boolean => {
  try {
    return new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
};

// shortLink → 解析结果 LRU 缓存：避免 section 工作流里同一短链重复 redirect。
// stdio 长驻进程，缓存条目极少（一次会话只涉及少数设计稿），设 32 条上限防无限增长。
const SHORT_LINK_CACHE_MAX = 32;
const shortLinkCache = sessionValue(() => new Map<string, { fileId: string; layerId: string; sourceLayerId?: string; fromPageParam?: boolean }>());
/** LRU 写入：已有 key 先 delete 再 set 移到末尾；超容量淘汰最久未访问的 key。 */
function cacheShortLink(key: string, value: { fileId: string; layerId: string; sourceLayerId?: string; fromPageParam?: boolean }): void {
  if (shortLinkCache().has(key)) shortLinkCache().delete(key);
  else if (shortLinkCache().size >= SHORT_LINK_CACHE_MAX) {
    const oldest = shortLinkCache().keys().next().value;
    if (oldest !== undefined) shortLinkCache().delete(oldest);
  }
  shortLinkCache().set(key, value);
}

// getPageLayers 枚举结果缓存：LLM 拿到列表后常会「枚举→逐个还原」多次调用同一 page，
// 超大 page 重复拉取数万条 layer 摘要开销显著。枚举结果是只读快照，缓存安全（不会脏读）。
// 短 TTL（60s）：兼顾「避免重复拉」与「画布上报后能较快看到新数据」。
const PAGE_LAYERS_CACHE_TTL_MS = 60000;
const PAGE_LAYERS_CACHE_MAX = 32;
const pageLayersCache = sessionValue(() => new Map<string, { data: PageLayersResponse; ts: number }>());
function getCachedPageLayers(key: string): PageLayersResponse | undefined {
  const entry = pageLayersCache().get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.ts >= PAGE_LAYERS_CACHE_TTL_MS) {
    pageLayersCache().delete(key);
    return undefined;
  }
  // LRU：命中后移到末尾。
  pageLayersCache().delete(key);
  pageLayersCache().set(key, entry);
  return entry.data;
}
function setCachedPageLayers(key: string, data: PageLayersResponse): void {
  if (pageLayersCache().has(key)) pageLayersCache().delete(key);
  else if (pageLayersCache().size >= PAGE_LAYERS_CACHE_MAX) {
    const oldest = pageLayersCache().keys().next().value;
    if (oldest !== undefined) pageLayersCache().delete(oldest);
  }
  pageLayersCache().set(key, { data, ts: Date.now() });
}

/**
 * DSL 响应缓存 + in-flight 请求去重。
 *
 * 场景：LLM 在 section 工作流中可能重试同一 sectionIndex，或并发批量请求时重复打 HTTP。
 * 缓存命中直接返回，in-flight 请求复用同一 Promise，避免重复网络+Server 计算。
 *
 * 设计：
 * - LRU + TTL：缓存上限 64 条（stdio 长驻进程一次会话涉及的设计稿/section 数有限），
 *   TTL 5 分钟（与 Server 端 dslCache TTL 对齐，过期后 Server 可能已更新）。
 * - in-flight Map：同 key 并发请求复用同一 Promise，首个完成后所有等待者共享结果。
 * - 失败不缓存：异常时删除 in-flight，下次请求重试。
 */
const DSL_RESPONSE_CACHE_MAX = 64;
const DSL_RESPONSE_CACHE_TTL_MS = 5 * 60 * 1000;

interface DslCacheEntry<T> {
  value: T;
  expiresAt: number;
}
const dslResponseCache = sessionValue(() => new Map<string, DslCacheEntry<any>>());
const inflightRequests = sessionValue(() => new Map<string, Promise<any>>());

function dslCacheKey(method: string, fileId: string, layerId: string, extra?: string): string {
  return `${method}:${fileId}:${layerId}${extra ? `:${extra}` : ''}`;
}

/** LRU 读取：命中时 delete+set 移到末尾；过期返回 undefined。 */
function getDslCache<T>(key: string): T | undefined {
  const entry = dslResponseCache().get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    dslResponseCache().delete(key);
    return undefined;
  }
  // LRU promote
  dslResponseCache().delete(key);
  dslResponseCache().set(key, entry);
  return entry.value as T;
}

/** LRU 写入：超容量淘汰最久未访问的 key。 */
function setDslCache<T>(key: string, value: T): void {
  if (dslResponseCache().has(key)) {
    dslResponseCache().delete(key);
  } else if (dslResponseCache().size >= DSL_RESPONSE_CACHE_MAX) {
    const oldest = dslResponseCache().keys().next().value;
    if (oldest !== undefined) dslResponseCache().delete(oldest);
  }
  dslResponseCache().set(key, { value, expiresAt: Date.now() + DSL_RESPONSE_CACHE_TTL_MS });
}

/**
 * 带缓存 + in-flight 去重的请求执行器。
 * - 缓存命中：直接返回缓存值
 * - in-flight 命中：复用进行中的 Promise
 * - 否则：执行 fetcher，成功后写入缓存，失败时清理 in-flight
 */
async function withDslCache<T>(
  key: string,
  fetcher: () => Promise<T>,
): Promise<T> {
  // 1. 缓存命中
  const cached = getDslCache<T>(key);
  if (cached !== undefined) return cached;

  // 2. in-flight 去重：同 key 并发请求复用同一 Promise
  const inflight = inflightRequests().get(key);
  if (inflight) return inflight as Promise<T>;

  // 3. 执行请求
  const promise = fetcher()
    .then((result) => {
      setDslCache(key, result);
      return result;
    })
    .finally(() => {
      inflightRequests().delete(key);
    });

  inflightRequests().set(key, promise);
  return promise;
}

/**
 * 判断缓存 key 是否匹配给定的 fileId（和可选的 layerId）。
 *
 * 纯函数（无副作用），供 invalidateDslResponseCache 与单元测试共用。
 *
 * key 格式约定：`method:fileId:layerId[:extra]`（见 dslCacheKey）。
 * 按段精确比对，避免 `String.includes` 子串误删
 * （例如 fileId=123 会误命中 key 含 1234 的条目）。
 */
export function matchCacheKey(key: string, fileId: string, layerId?: string): boolean {
  // 段切分：[method, fileId, layerId, extra?]
  const segs = key.split(':');
  if (segs.length < 3) return false;
  const [, segFileId, segLayerId] = segs;
  if (segFileId !== fileId) return false;
  if (layerId !== undefined && segLayerId !== layerId) return false;
  return true;
}

/**
 * 清理 DSL 响应缓存（用于强制刷新场景，如 applyDesign 成功后清理 section 缓存）。
 *
 * key 格式约定：`method:fileId:layerId[:extra]`（见 dslCacheKey）。
 * 委托 matchCacheKey 按段精确比对 fileId（和可选的 layerId），避免 `String.includes`
 * 子串误删（例如 fileId=123 会误命中 key 含 1234 的条目）。
 */
export function invalidateDslResponseCache(fileId?: string, layerId?: string): void {
  if (!fileId) {
    dslResponseCache().clear();
    return;
  }
  for (const key of Array.from(dslResponseCache().keys())) {
    if (matchCacheKey(key, fileId, layerId)) {
      dslResponseCache().delete(key);
    }
  }
}

/**
 * 从 DSL 中提取组件文档链接，返回去重后的数组（顶层 componentDocumentLinks 字段）。
 *
 * 两级都收集（需求 13982）：
 * - componentSetDocumentLink：组件集（variant 父级）级链接
 * - documentLink：单组件级链接 —— 文档只配在组件上时，旧实现只收组件集级，
 *   顶层聚合为空，LLM 被引导只看顶层会漏抓。且 documentationLinks 本是数组，
 *   旧实现只取 [0] 丢其余条目。与 frontend-mcp-server utils/component-links.ts 对齐。
 * 纯函数（无副作用），供 getDsl 与单元测试共用。
 */
export const extractComponentDocumentLinks = (dsl: DslResponse): string[] => {
  const documentLinks = new Set<string>();

  const traverse = (node: any) => {
    const ci = node?.componentInfo;
    for (const link of ci?.componentSetDocumentLink ?? []) {
      if (link) documentLinks.add(link);
    }
    for (const link of ci?.documentLink ?? []) {
      if (link) documentLinks.add(link);
    }
    node.children?.forEach?.(traverse);
  };

  dsl.nodes?.forEach(traverse);
  return Array.from(documentLinks);
};

/**
 * 旧服务端兼容：把服务端下发的 componentDocumentLinks 与本地从 dsl 重算的结果取并集。
 *
 * 为什么需要：`getDesignSections` 的 section DSL 响应里，顶层 componentDocumentLinks 由
 * **服务端**注入。私有化部署按月发版，旧版本仍只聚合 componentSetDocumentLink[0]，
 * 单组件级 documentLink 会缺失。而 section DSL 响应本身带完整 dsl.nodes，
 * 客户端可以本地重算得到正确集合 —— 因此无需版本检测，直接并集兜底：
 * - 新服务端：两者一致，并集 = 原值（幂等，无副作用）
 * - 旧服务端：并集补回缺失的单组件级 / 多条目链接
 *
 * 保持服务端原有顺序在前（LLM 看到的顺序对已工作的场景不变），本地新增项追加在后。
 * 纯函数（不修改入参），供 getDesignSections 与单元测试共用。
 */
export const mergeWithLocalComponentLinks = (
  serverLinks: unknown,
  dsl: DslResponse | undefined,
): string[] => {
  const merged: string[] = [];
  const seen = new Set<string>();
  const push = (link: unknown) => {
    if (typeof link !== "string" || !link) return;
    if (seen.has(link)) return;
    seen.add(link);
    merged.push(link);
  };
  if (Array.isArray(serverLinks)) serverLinks.forEach(push);
  if (dsl && typeof dsl === "object") {
    extractComponentDocumentLinks(dsl).forEach(push);
  }
  return merged;
};

const buildDslRules = (): string[] => {
  const rules = [
    "CRITICAL — Page positioning: the section LIST response contains splitContainers with page-absolute coordinates for each page region. Use splitContainers to construct the page skeleton (position:absolute with exact coordinates). Do NOT guess or stack with flex.",
    "CRITICAL — Sidebar columns: render ALL sidebar levels as persistent columns at splitContainers positions. Do NOT hide or toggle them.",
    "token filed must be generated as a variable (colors, shadows, fonts, etc.) and the token field must be displayed in the comment",
    "CRITICAL — TYPOGRAPHY FROM THE STYLES TABLE: each TEXT node's `text[0].font` is a style id; read `dsl.styles[...].value` and use its `family`/`size`/`weight`/`lineHeight`/`letterSpacing` verbatim (never guess font sizes from token or layer names). `lineHeight` is a multiplier (`\"1.4\"`; a legacy `\"140\"` means 140% → divide by 100). `letterSpacing: \"auto\"` → omit. Do NOT normalize/round the design's font values.",
    "componentDocumentLinks is a list of frontend component documentation links. When it exists and is not empty, use mcp__getComponentLink to get the documentation.",
    "",
    "CRITICAL — `_svgUnavailable: true` PATH nodes have no vector data and no svgShortKey; approximate them with simple CSS/inline SVG sized to their layoutStyle. NEVER reuse another node's svgShortKey.",
    "Kotlin/Swift: use verified native assets for icons. HTML/Vue/Flutter only: CRITICAL — SVG FROM PATH NODES: Every PATH node has a `svgShortKey` field. The SVG markup is NOT in the DSL. Place `@@SVG:{svgShortKey}@@` where each icon goes, then call `mcp__applyDesign` to inject real SVG. NEVER hand-write `<path d=\"...\">`.",
    "Kotlin/Swift: use verified native assets for icons. HTML/Vue/Flutter only: CRITICAL — RENDER EVERY PATH NODE ICON: do NOT skip any PATH node. Each PATH node must have a `@@SVG:{svgShortKey}@@` placeholder in your code. Table headers have sort/filter/search icons, sidebar menu items have PATH icons, pagination has prev/next/refresh/dropdown icons. A header cell with only plain text is a fidelity defect. After all placeholders are placed, call `mcp__applyDesign`.",
    "",
    "CRITICAL — OMIT _placeholder TEXT: any TEXT node with `_placeholder: true` is component-library boilerplate — the node name equals its text content (e.g. name=\"Hillstone Design\" and text=\"Hillstone Design\"). These appear in rowTexts[] with `_placeholder: true` — skip them. allTexts does NOT include placeholder strings. EXCEPTION: if _placeholder TEXT is the ONLY text in its section, it may be real content with an auto-generated name — evaluate carefully.",
    "CRITICAL — CLOSED-SET TEXT: the section LIST response carries `rootMetadata.allTexts` — the complete whitelist of real text strings in this design. Any visible string NOT in allTexts is either placeholder (omit) or hallucination (delete). allTexts EXCLUDES _placeholder boilerplate.",
    "",
    "CRITICAL — INSTANCE fill color: when an INSTANCE has both `fill` and `_color`, use `_color` directly as the CSS value. Do NOT guess colors from _variantProps semantics.",
    "CRITICAL — INSTANCE _variantProps: compare across siblings for selected/hovered/disabled. Active class MUST match DSL variant state, NOT a default index.",
    "CRITICAL — Render count = structureSiblingCount: if ssc=1, that single instance IS complete — do NOT fabricate extra rows/items.",
    "CRITICAL — BACKGROUND FROM splitContainers: splitContainers[].background IS the exact CSS background-color. Copy verbatim, no changes.",
    "CRITICAL — FRAME/GROUP opacity: translate to rgba() on background only, NOT CSS opacity (would make children translucent).",
    "CRITICAL — STROKES/BORDERS ARE NOT GUARANTEED: when a node supplies strokeColor, strokeWidth, or strokeAlign, use those values; strokeColor is a style-ID reference, so resolve it through the DSL `styles` map. These fields are not guaranteed on every node, and rootMetadata does not carry stroke information. Never infer 'no border' solely from a missing stroke field. If the design visibly suggests an edge treatment but the corresponding stroke data is missing, ask the user to verify the inside-stroke settings in the MasterGo inspector or code panel instead of silently omitting the border.",
    "CRITICAL — layoutStyle.constraint vs minWidth/minHeight/maxWidth/maxHeight are UNRELATED: min/max are the auto-layout panel's size limits; constraint is the anchoring rule when the PARENT resizes. constraint.horizontal in LEFT/RIGHT/LEFT_RIGHT/CENTER/SCALE, constraint.vertical in TOP/BOTTOM/TOP_BOTTOM/CENTER/SCALE — the name IS the readable enum. Never derive min/max CSS from constraint.",
    "CRITICAL — layoutStyle.preserveRatio: true means the node keeps its width:height ratio when scaled; preserve it (e.g. aspect-ratio). The field is ABSENT (not false) when the ratio is not locked — absence means free resizing, NOT false.",
    "CRITICAL — Blend modes are THREE independent levels; CSS mix-blend-mode is NOT a faithful equivalent. (1) node level: `blendMode` on the node (sibling of layoutStyle) → mix-blend-mode on that element. (2) fill level: `styles[\"paint_*\"].blendMode` belongs to the FILL only — apply to an overlay background element, NOT the node's text/children. (3) effect level: `styles[\"effect_*\"].blendModes` is keyed by INDEX into that style's `value` array — `blendModes[2]` belongs to `value[2]`. NEVER concatenate these into the shadow/filter CSS string: mix-blend-mode is a separate CSS property. All three absent by default (PassThrough/Normal omitted) — do NOT emit mix-blend-mode: normal.",
    "CRITICAL — Masks: `mask` on a node marks it as a MASK layer (`'alpha'` / `'outline'`; no other values exist). `maskVisible: true` means the mask layer itself is ALSO rendered as visible content (Figma \"show mask\") — render its geometry as a normal element AND apply the mask effect to it and its following siblings. Absence means NOT set (the DSL omits defaults): missing `mask` = normal element; missing `maskVisible` = clip-only mask. Do NOT convert `mask:'outline'` into `overflow:hidden` yourself — keep mask structure and let the masking relationship drive clipping.",
    "CRITICAL — rowTexts: each entry has parentType/parentName for context and `_placeholder: true` if boilerplate. Use parentName to place text correctly; skip _placeholder entries.",
    "Render ALL nodes recursively. Section root layoutStyle.width = section width. Do not call mcp__getDsl after completing section workflow.",
    ...(JSON.parse(process.env.RULES ?? "[]") as string[]),
    ...parseRules(),
  ];
  // 规则文本里的工具名带 `mcp__` 前缀，需随当前前缀设置同步改写。
  return rules.map((r) => applyToolPrefix(r));
};

/**
 * Create HTTP utility functions with configured baseUrl and token
 */
const createHttpUtil = () => {
  return {
    async getMeta(fileId: string, layerId: string, sourceLayerId?: string): Promise<string> {
      const key = dslCacheKey('meta', fileId, layerId, sourceLayerId);
      return withDslCache(key, async () => {
        const response = await axios.get(`${getBaseUrl()}/mcp/meta`, {
          timeout: 30000,
          params: { fileId, layerId, ...(sourceLayerId ? { sourceLayerId } : {}) },
          headers: getCommonHeader(),
        });
        return response.data;
      });
    },

    async getDsl(
      fileId: string,
      layerId: string,
      options?: { sourceLayerId?: string }
    ): Promise<DslResponse> {
      const key = dslCacheKey('dsl', fileId, layerId, options?.sourceLayerId);
      return withDslCache(key, async () => {
        const params: Record<string, any> = { fileId, layerId };
        if (options?.sourceLayerId !== undefined) params.sourceLayerId = options.sourceLayerId;

        const response = await axios.get(`${getBaseUrl()}/mcp/dsl`, {
          timeout: 30000,
          params,
          headers: getCommonHeader(),
        });

        return {
          dsl: response.data,
          componentDocumentLinks: extractComponentDocumentLinks(response.data),
          rules: parseNoRule() ? [] : buildDslRules(),
        };
      });
    },

    async extractSvg(
      fileId: string,
      layerId: string,
      backgroundColor?: string,
      page?: number,
      pageSize?: number
    ): Promise<ExtractSvgResponse> {
      const params: Record<string, any> = { fileId, layerId };
      if (backgroundColor) params.backgroundColor = backgroundColor;
      if (page !== undefined) params.page = page;
      if (pageSize !== undefined) params.pageSize = pageSize;

      const response = await axios.get(`${getBaseUrl()}/mcp/extract-svg`, {
        timeout: 30000,
        params,
        headers: getCommonHeader(),
      });
      return response.data;
    },

    async getDesignSections(fileId: string, layerId: string, sectionIndex?: number, fromPageParam?: boolean, refresh = false): Promise<DesignSectionsResponse> {
      const key = dslCacheKey('sections', fileId, layerId, sectionIndex !== undefined ? String(sectionIndex) : 'list');
      // 只刷新缺失的分区，保留其他图层的缓存和相同请求的并发去重。
      if (refresh) dslResponseCache().delete(key);
      return withDslCache(key, async () => {
        const params: Record<string, any> = { fileId, layerId };
        if (sectionIndex !== undefined) params.sectionIndex = sectionIndex;
        // 仅当确认为 pageId 来源时下发，服务端软兜底据此区分「pageId 误入」vs「真空设计」。
        if (fromPageParam) params.fromPageParam = 'true';

        try {
          const response = await scheduleSection(fileId, timeout =>
            axios.get(`${getBaseUrl()}/mcp/design-sections`, {
              timeout,
              params,
              headers: getCommonHeader(),
            })
          );
          return response.data;
        } catch (err: any) {
          if (err.response?.status === 404) {
            throw new Error(
              `design-sections API not available on this server. ` +
              `Please update frontend-mcp-server to the latest version.`
            );
          }
          throw err;
        }
      });
    },

    /**
     * 枚举某 page（layerId）下的全部图层 id 列表。
     *
     * 带 60s TTL 内存缓存：LLM 在「枚举→逐个还原」工作流中常多次调用同一 page，
     * 超大 page 重复拉取开销显著。枚举结果是只读快照，缓存安全；后续 getDesignSections
     * 逐个还原时自带 dslCache，不与此缓存冲突。失败结果不缓存（避免缓存错误态）。
     *
     * layerId 可省略（fileId-only 模式）：服务端返回 mode=filePages 的页面列表
     * （pages[] + defaultPageId + nextAction 引导），供调用方先选页再枚举。
     */
    async getPageLayers(fileId: string, layerId?: string): Promise<PageLayersResponse> {
      const cacheKey = `${fileId}:${layerId ?? ""}`;
      const cached = getCachedPageLayers(cacheKey);
      if (cached) return cached;
      try {
        const response = await axios.get(`${getBaseUrl()}/mcp/page-layers`, {
          timeout: 120000,
          params: { fileId, ...(layerId ? { layerId } : {}) },
          headers: getCommonHeader(),
        });
        setCachedPageLayers(cacheKey, response.data);
        return response.data;
      } catch (err: any) {
        if (err.response?.status === 404) {
          throw new Error(
            `page-layers API not available on this server. ` +
            `Please update frontend-mcp-server to the latest version.`
          );
        }
        throw err;
      }
    },

    /**
     * 取切图配置清单（GET /mcp/export-list）。
     *
     * 这是**纯元数据**接口：只解析 turtle 里的 exports，不渲染、不打引擎，
     * 因此随时可调、成本极低。LLM 需要先知道「这个设计有哪些切图、什么格式、
     * 多大尺寸」就靠它。
     */
    async getExportList(fileId: string, layerId: string): Promise<ExportListResponse> {
      const response = await axios.get(`${getBaseUrl()}/mcp/export-list`, {
        timeout: 120000,
        params: { fileId, layerId },
        headers: getCommonHeader(),
      });
      return response.data;
    },

    /**
     * 触发真实切图渲染（POST /mcp/export-render）。
     *
     * 服务端渲染后，切图字节会写入它的内存缓存（TTL ~5min），随后即可用
     * downloadExportAsset 下载。没有这一步，客户端只能读缓存 —— 缓存空就永远 404，
     * 因为它拿不到 SSE 工具 mcp__getExportAssets。
     */
    async renderExportAssets(
      fileId: string,
      layerId: string,
      exportIds?: string[]
    ): Promise<ExportRenderResponse> {
      const response = await axios.post(
        `${getBaseUrl()}/mcp/export-render`,
        { fileId, layerId, ...(exportIds && exportIds.length > 0 ? { exportIds } : {}) },
        { timeout: 300000, headers: getCommonHeader() }
      );
      return response.data;
    },

    /**
     * 触发任意图层截图（POST /mcp/render-layers）。
     *
     * 与 renderExportAssets 的区别：那个渲「设计师配好的切图」，本方法渲「你指定的任意图层」，
     * 不看 Export 配置。返回的 assets[].exportId === layerId，所以下载仍走 downloadExportAsset，
     * 不需要新接口。
     *
     * 超时给 300s：与切图渲染同档。截图是 CPU 光栅化 + 编码，大画板比切图更慢。
     */
    async renderLayers(
      fileId: string,
      layerId: string,
      options?: { layerIds?: string[]; format?: number; scale?: number }
    ): Promise<RenderLayersResponse> {
      const body: Record<string, unknown> = { fileId, layerId };
      if (options?.layerIds && options.layerIds.length > 0) body.layerIds = options.layerIds;
      if (options?.format !== undefined) body.format = options.format;
      if (options?.scale !== undefined) body.scale = options.scale;
      const response = await axios.post(`${getBaseUrl()}/mcp/render-layers`, body, {
        timeout: 300000,
        headers: getCommonHeader(),
      });
      return response.data;
    },

    /**
     * 列出某文件/图层下已缓存的切图（GET /mcp/export-asset 不带 exportId）。
     * 切图字节由服务端在渲染时暂存，这里只取清单，用于让 LLM 知道有哪些
     * exportId 可下载，避免盲猜。
     */
    /**
     * 列出某文件/图层下已缓存的切图（GET /mcp/export-asset 不带 exportId）。
     *
     * 切图字节由服务端在渲染时暂存，这里只取清单。
     *
     * **404 不是错误**：服务端在「该范围还没有已缓存的切图」时返回 404，这正是
     * 「需要先渲染」的正常信号。必须把它归一化成空清单返回，否则调用方会在
     * 自动渲染之前就被 axios 抛错打断（2026-11-09 dev 实测踩到：缓存过期后
     * downloadExportAssets 直接抛 404，压根走不到自动渲染那段）。
     */
    async listExportAssets(fileId: string, layerId: string): Promise<ExportAssetListResponse> {
      try {
        const response = await axios.get(`${getBaseUrl()}/mcp/export-asset`, {
          timeout: 30000,
          params: { fileId, layerId },
          headers: getCommonHeader(),
        });
        return response.data;
      } catch (err: any) {
        if (err?.response?.status === 404) {
          // 服务端明确表示「当前没有缓存」→ 当作空清单，让上层走渲染路径。
          const body = err.response.data;
          return {
            fileId,
            layerId,
            total: 0,
            assets: [],
            serverMessage: typeof body?.message === "string" ? body.message : undefined,
          };
        }
        throw err;
      }
    },

    /**
     * 下载单张切图的二进制本体（GET /mcp/export-asset?exportId=xxx）。
     *
     * 背景：服务端渲染把切图落盘到自己的容器内 os.tmpdir()，LLM 客户端拿不到那个路径；
     * 该端点把同一份字节经 HTTP 回传，返回 Buffer 供上层落盘成真实图片文件。
     *
     * 注意：本接口返回二进制，不能用 getCommonHeader() —— 它带
     * `Accept: application/json`，会让服务端内容协商出错。这里显式要
     * `application/octet-stream` 并设 responseType=arraybuffer。
     */
    async downloadExportAsset(
      fileId: string,
      layerId: string,
      exportId: string
    ): Promise<{ data: Buffer; contentType?: string; contentDisposition?: string }> {
      const headers = { ...getCommonHeader(), Accept: "application/octet-stream" };
      const response = await axios.get(`${getBaseUrl()}/mcp/export-asset`, {
        timeout: 120000,
        params: { fileId, layerId, exportId },
        headers,
        responseType: "arraybuffer",
      });
      return {
        data: Buffer.from(response.data),
        contentType: headerAsString(response.headers?.["content-type"]),
        contentDisposition: headerAsString(response.headers?.["content-disposition"]),
      };
    },

    async getD2c(contentId: string,documentId: string): Promise<DslResponse> {
      const params: Record<string, any> = { contentId: contentId, documentId: documentId };
      const response = await axios.get(`${getBaseUrl()}/mcp/d2c/events`, {
        timeout: 30000,
        params,
        headers: getCommonHeader(),
      });

      return response.data;
    },

    async postC2d(
      data: string | Record<string, any>,
      fileId?: string,
      layerId?: string
    ): Promise<any> {
      const response = await axios.post(
        `${getBaseUrl()}/mcp/c2d`,
        { data, fileId, layerId },
        {
          timeout: 30000,
          headers: getCommonHeader(),
        }
      );
      return response.data;
    },

    /**
     * SVG 占位符后处理 — 把代码里的 @@SVG:{svgShortKey}@@ 占位符替换为真实高精度 SVG。
     *
     * 解决根因：LLM 生成代码时会自主改写 path data 的精度（17.522848 → 17.523），
     * 纯 prompt 约束压不住。本方法让 path data 从不经过 LLM——LLM 只放短占位符，
     * 由服务端用 svgCache 里的真实 SVG 做确定性字符串替换（与目标语言无关）。
     * 同时替换长文本占位符（T{si}|{nodeId}），确保所有占位符都由服务端确定性注入。
     *
     * 必须在 getDesignSections 拉取所有 section 之后调用（svgCache/textCache 由 section 工作流填充）。
     */
    /**
     * 确定性代码生成（工单 14200 Stage3/4）：调服务端 POST /mcp/render-code，
     * 返回 {xml, shape, svg, img, resources, warnings}。服务端未升级时 404 →
     * 明确提示升级 frontend-mcp-server（与 applyDesign 404 口径一致）。
     */
    async renderCode(params: {
      fileId: string;
      layerId?: string;
      sourceLayerId?: string;
      target: "android-xml";
    }): Promise<any> {
      try {
        const response = await axios.post(
          `${getBaseUrl()}/mcp/render-code`,
          {
            fileId: params.fileId,
            ...(params.layerId ? { layerId: params.layerId } : {}),
            ...(params.sourceLayerId ? { sourceLayerId: params.sourceLayerId } : {}),
            target: params.target,
          },
          { timeout: 120000, headers: getCommonHeader() },
        );
        return response.data;
      } catch (err: any) {
        if (err.response?.status === 404) {
          throw new Error(
            `render-code API not available on this server. Please update frontend-mcp-server to the latest version to enable deterministic Android code generation.`
          );
        }
        throw err;
      }
    },

    async applyDesign(
      code: string,
      fileId: string,
      layerId: string,
      sourceLayerId?: string,
      targetLang?: "html" | "dart" | "kotlin" | "swift"
    ): Promise<ApplyDesignResponse> {
      try {
        const response = await axios.post(
          `${getBaseUrl()}/mcp/apply-design`,
          { code, fileId, layerId, ...(sourceLayerId ? { sourceLayerId } : {}), ...(targetLang ? { targetLang } : {}) },
          {
            timeout: 60000,
            headers: getCommonHeader(),
          }
        );
        return response.data;
      } catch (err: any) {
        if (err.response?.status === 404) {
          throw new Error(
            `apply-design API not available on this server. Please update frontend-mcp-server to the latest version to enable placeholder post-processing.`
          );
        }
        throw err;
      }
    },

    async getComponentStyleJson(fileId: string, layerId: string, sourceLayerId?: string) {
      const response = await axios.get(`${getBaseUrl()}/mcp/style`, {
        timeout: 30000,
        params: { fileId, layerId, ...(sourceLayerId ? { sourceLayerId } : {}) },
        headers: getCommonHeader(),
      });
      return response.data;
    },

    async request<T = any>(config: AxiosRequestConfig): Promise<T> {
      const response = await axios.request({
        ...config,
        headers: { ...getCommonHeader(), ...config.headers },
      });
      return response.data;
    },
    /**
     * Extract fileId and layerId from a MasterGo URL.
     *
     * /goto/ 短链需一次 redirect 请求解析目标 URL。LLM 在 section 工作流里会对同一
     * 设计稿反复传 shortLink（如调 48 次 getDesignSections），无缓存就是 48 次 redirect。
     * 这里用会话级 LRU Map 缓存 shortLink → 解析结果，同一短链只请求一次。
     * 非 shortLink 的普通 URL 是纯本地解析（无网络），无需缓存。
     */
    async extractIdsFromUrl(
      url: string
    ): Promise<{ fileId: string; layerId: string; sourceLayerId?: string; fromPageParam?: boolean }> {
      // shortLink 缓存命中：直接返回，跳过 redirect
      if (url.includes("/goto/") && shortLinkCache().has(url)) {
        return { ...shortLinkCache().get(url)! };
      }
      let targetUrl = url;

      // Handle short links
      if (url.includes("/goto/")) {
        // The shortLink is user/LLM-controlled and only `url.includes("/goto/")`
        // is checked — it may NOT be a MasterGo host (e.g. a prompt-injected
        // `https://evil.com/goto/x`). Send credentials (X-MG-UserAccessToken +
        // custom gateway headers) ONLY when the short link's host matches the
        // configured API host. Same-host links (the normal private-deploy case,
        // where the short-link domain == the API domain) still get headers so
        // they pass the internal gateway (issue #64); anything else gets a bare
        // request and the missing credentials surface as a clear failure instead
        // of a silent leak.
        const sendCredentials = isSameHost(url, getBaseUrl());
        const response = await axios.get(url, {
          maxRedirects: 0,
          validateStatus: (status) => status >= 300 && status < 400,
          ...(sendCredentials ? { headers: getCommonHeader() } : {}),
        });

        const redirectUrl = response.headers.location;
        if (!redirectUrl) {
          throw new Error("No redirect URL found for short link");
        }
        targetUrl = new URL(redirectUrl, url).href;
      }

      // Parse the URL
      const urlObj = new URL(targetUrl);
      const pathSegments = urlObj.pathname.split("/");
      const searchParams = new URLSearchParams(urlObj.search);

      // layer_id 优先；缺失时回退到 page_id（两者在后端都是同一套 layerId 语义，
      // page_id 是 MasterGo URL 的页面级标识，如 ?page_id=40:015 或默认页 ?page_id=M）。
      // 保留来源信号 fromPageParam：只有 layer_id 缺失、靠 page_id 兜底时才 true。
      // 服务端用它做软兜底——确认是 pageId 误入（而非真空设计）时返回 pageId 引导。
      const fileId = pathSegments.find((segment) => /^\d+$/.test(segment));
      const layerIdFromLayer = searchParams.get("layer_id");
      const layerIdFromPage = searchParams.get("page_id");
      const layerId = layerIdFromLayer ?? layerIdFromPage;
      // 仅当 layer_id 缺失、由 page_id 提供时才标记。LLM 直传 layerId 参数（不走本函数）
      // 时 fromPageParam 为 undefined，服务端软兜底不触发——这是有意设计，避免启发式误判。
      const fromPageParam = !layerIdFromLayer && !!layerIdFromPage;

      if (!fileId) throw new Error("Could not extract fileId from URL");
      if (!layerId) throw new Error("Could not extract layerId from URL");

      const sourceLayerId = searchParams.get("source_layer_id") || undefined;

      const result = { fileId, layerId, sourceLayerId, fromPageParam };
      // shortLink 解析结果写入缓存（非 shortLink 不写：纯本地解析无网络开销）
      if (url.includes("/goto/")) {
        cacheShortLink(url, result);
      }
      return result;
    },
  };
};

export const httpUtilInstance = createHttpUtil();

/**
 * axios 的响应头值类型是 AxiosHeaderValue（string | string[] | number | boolean | null），
 * 下载端点需要的是字符串。ordinal/空值统一收敛为 undefined，避免下游拿到 null 当文件名。
 */
function headerAsString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : undefined;
  if (value === null || value === undefined) return undefined;
  return String(value);
}
