/**
 * AS 元数据发现（RFC 8414）：从 `/.well-known/oauth-authorization-server` 取端点。
 *
 * 登录和注销只采用当前部署发布的同源端点，支持私有部署自定义路径。
 * 发现失败或关闭时回落到当前部署的默认路径。自动续期仍使用兼容的设备流端点。
 * 可设置 MASTERGO_MCP_DISCOVERY=off 关闭发现。
 */

/** 发现到的端点。只接受同源的绝对 URL。 */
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
      redirect: "manual",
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

function isTrustedEndpoint(value: unknown, base: URL): value is string {
  if (typeof value !== "string") return false;
  const url = new URL(value);
  return url.origin === base.origin && !url.username && !url.password && !url.hash;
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
    const base = new URL(origin);
    if ((base.protocol !== "https:" && base.protocol !== "http:") ||
        issuer !== origin || !isTrustedEndpoint(issuer, base) || base.search ||
        !isTrustedEndpoint(deviceAuthorization, base) || !isTrustedEndpoint(revocation, base) ||
        !isTrustedEndpoint(token, base)) {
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
