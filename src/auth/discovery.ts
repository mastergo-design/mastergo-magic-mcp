/**
 * AS 元数据发现（RFC 8414）：从 `/.well-known/oauth-authorization-server` 取端点。
 *
 * 用途：抹平「服务端元数据宣告的端点」与「客户端硬编码路径」漂移的风险——
 * LEM 在 !4906 起宣告 device_authorization_endpoint / revocation_endpoint，
 * 私有化部署或网关加前缀时硬编码路径会静默失效，而回归脚本只测端点本身可用、
 * 测不到客户端用没用对路径。CLI 主动路径（--login / --logout）先发现再回落。
 *
 * 边界（刻意收窄，勿扩大）：
 * - 只作用于 CLI 主动命令；token 刷新热路径（401 / 临期）保持硬编码——
 *   LEM `site.go` 对 /oauth/token 与 /oauth/device/token 双挂同 handler，
 *   已承诺永久兼容；热路径多一次网络往返得不偿失。
 * - 发现失败（404 / content-type 非 JSON / 字段缺失 / 网络错）一律静默回落硬编码，
 *   不阻断登录。这是增强不是前置依赖。
 * - `MASTERGO_MCP_DISCOVERY=off` 可整体关闭（排障用）。
 *
 * 本模块不 import api.ts / cli-commands.ts（避免循环依赖），fetch 由调用方注入。
 */

/** 发现到的端点。相对路径会按 issuer 解析为绝对 URL。 */
export interface DiscoveredEndpoints {
  deviceAuthorization: string;
  revocation: string;
  /** token 端点：元数据宣告的是 /oauth/token，LEM 与 /device/token 双挂同 handler。 */
  token: string;
  issuer: string;
}

export type MetadataFetcher = (url: string, timeoutMs: number) => Promise<{
  status: number;
  contentType: string;
  data: any;
}>;

/** 默认 fetcher：node 20+ 内置 fetch，零外部依赖。 */
export const defaultFetcher: MetadataFetcher = async (url, timeoutMs) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    let data: any = null;
    try {
      data = await resp.json();
    } catch {
      data = null;
    }
    return {
      status: resp.status,
      contentType: resp.headers.get("content-type") ?? "",
      data,
    };
  } finally {
    clearTimeout(timer);
  }
};

const DISCOVERY_TIMEOUT_MS = 8_000;

/** discovery 是否启用（默认开；off / false / 0 关闭）。 */
export function isDiscoveryEnabled(): boolean {
  const raw = (process.env.MASTERGO_MCP_DISCOVERY ?? "").trim().toLowerCase();
  return raw !== "off" && raw !== "false" && raw !== "0";
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 拉取 AS 元数据并解析出端点。任何异常/字段缺失都返回 null（调用方回落硬编码）。
 *
 * @param baseUrl 例如 https://mg.example.com（不带路径）
 * @param fetcher 可注入，便于单测零网络
 */
export async function discoverEndpoints(
  baseUrl: string,
  fetcher: MetadataFetcher = defaultFetcher
): Promise<DiscoveredEndpoints | null> {
  if (!isDiscoveryEnabled()) return null;
  const origin = baseUrl.replace(/\/+$/, "");
  const url = `${origin}/.well-known/oauth-authorization-server`;
  try {
    const { status, contentType, data } = await fetcher(url, DISCOVERY_TIMEOUT_MS);
    if (status !== 200 || !/application\/json/i.test(contentType) || !data || typeof data !== "object") {
      return null;
    }
    const issuer = typeof data.issuer === "string" ? data.issuer.replace(/\/+$/, "") : "";
    const deviceAuthorization = data.device_authorization_endpoint;
    const revocation = data.revocation_endpoint;
    const token = data.token_endpoint;
    // 三个端点必须齐全且为绝对 URL，否则视为元数据不完整（回落硬编码）。
    if (!issuer || !isHttpsUrl(deviceAuthorization) || !isHttpsUrl(revocation) || !isHttpsUrl(token)) {
      return null;
    }
    return { deviceAuthorization, revocation, token, issuer };
  } catch {
    return null;
  }
}

/**
 * 将发现的端点与硬编码端点合并：发现成功取发现值，失败/关闭取硬编码值。
 * 保留此函数是为了让「端点从哪来」在调用方一目了然，且便于单测断言回落语义。
 */
export function chooseEndpoints(
  discovered: DiscoveredEndpoints | null,
  fallback: { deviceAuthorization: string; revocation: string; token: string }
): { deviceAuthorization: string; revocation: string; token: string } {
  if (!discovered) return fallback;
  return {
    deviceAuthorization: discovered.deviceAuthorization || fallback.deviceAuthorization,
    revocation: discovered.revocation || fallback.revocation,
    token: discovered.token || fallback.token,
  };
}
