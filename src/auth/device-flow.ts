/**
 * RFC 8628 设备授权流。
 *
 * ⚠ 关键约束：轮询判据**只看 body 的 `error` 字段，不看 HTTP status**——
 * 服务端把 `authorization_pending` 包在 HTTP 400 里返回，
 * 按 status 判断会把「等待授权」当成失败。
 *
 * scope 必填（2026-12-04 实测勘误：/device/code 不传 scope 直接 400）。
 * 本模块不读全局配置、不 import api.ts——baseUrl 由调用方传入，避免循环依赖。
 */
import axios from "axios";

export const DEFAULT_POLL_INTERVAL_SECONDS = 5;

/**
 * 端点集合（可由 AS 元数据发现覆盖，缺省为硬编码路径）。
 * 注意：token 刷新热路径（refreshTokens）刻意保持硬编码默认，不接发现结果——
 * LEM site.go 对 /oauth/token 与 /oauth/device/token 双挂同 handler，永久兼容。
 */
export interface OAuthEndpoints {
  deviceAuthorization: string;
  token: string;
  revocation: string;
}

export function defaultEndpoints(baseUrl: string): OAuthEndpoints {
  const origin = baseUrl.replace(/\/+$/, "");
  return {
    deviceAuthorization: `${origin}/api/v1/oauth/device/code`,
    token: `${origin}/api/v1/oauth/device/token`,
    revocation: `${origin}/api/v1/oauth/device/revoke`,
  };
}

export function dedupeScopes(input: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const scope = raw.trim();
    if (!scope || seen.has(scope)) continue;
    seen.add(scope);
    out.push(scope);
  }
  return out.sort();
}

/** 登录和续期都以实际授予的权限为准。旧服务未返回时沿用原值。 */
export function grantedScopes(scope: unknown, fallback: string[]): string[] {
  return typeof scope === "string" && scope.trim() ? dedupeScopes(scope.split(/\s+/)) : fallback;
}

/** 设备流六要素（一键链接依赖 verification_uri_complete）。 */
export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

export interface DeviceTokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  /**
   * 扩展字段（服务端透出，旧版本缺省）：授权关系（refresh token）的有效期秒数。
   * 用户视角的「授权保持多久」由它决定（滑动续期），不是 expires_in 那张 24h 门禁卡。
   * 0/缺省 = 旧版本服务端，调用方应隐藏具体天数而非猜默认值。
   */
  refresh_token_expires_in?: number;
  scope?: string;
  entity_id?: number;
  entity_type?: string;
  entity_name?: string;
}

/** 带 OAuth 错误码的错误：CLI 按码分诊（文案见表），不按 HTTP status。 */
export class OAuthError extends Error {
  readonly code: string;
  readonly description: string;
  constructor(code: string, description?: string) {
    super(description ? `${code}: ${description}` : code);
    this.name = "OAuthError";
    this.code = code;
    this.description = description ?? "";
  }
}

/** 可注入的 POST 实现（测试用），签名：POST form → 返回 { status, data }。 */
export type Poster = (
  url: string,
  form: Record<string, string>
) => Promise<{ status: number; data: any }>;

export const defaultPoster: Poster = async (url, form) => {
  const resp = await axios.post(url, new URLSearchParams(form).toString(), {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    timeout: 30_000,
    maxRedirects: 0, // 避免重定向把授权码或刷新令牌转发到未经校验的地址。
    validateStatus: () => true, // 交给轮询状态机按 body 分诊
  });
  return { status: resp.status, data: resp.data };
};

/** 发起设备授权（POST /api/v1/oauth/device/code，scope 必填）。 */
export async function startDeviceFlow(
  baseUrl: string,
  clientId: string,
  scope: string,
  post: Poster = defaultPoster,
  endpoints: OAuthEndpoints = defaultEndpoints(baseUrl)
): Promise<DeviceCodeResponse> {
  const { status, data } = await post(endpoints.deviceAuthorization, {
    client_id: clientId,
    scope,
  });
  if (status !== 200 || !data || typeof data.device_code !== "string") {
    const code = data?.error ?? `http_${status}`;
    throw new OAuthError(code, data?.error_description);
  }
  if (typeof data.user_code !== "string" || typeof data.verification_uri_complete !== "string") {
    throw new OAuthError("invalid_server_response", "device/code 响应缺少六要素字段");
  }
  return {
    device_code: data.device_code,
    user_code: data.user_code,
    verification_uri: data.verification_uri ?? `${baseUrl}/api/v1/oauth/device/authorize`,
    verification_uri_complete: data.verification_uri_complete,
    expires_in: typeof data.expires_in === "number" ? data.expires_in : 600,
    interval: typeof data.interval === "number" && data.interval > 0 ? data.interval : DEFAULT_POLL_INTERVAL_SECONDS,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 轮询换票（状态机只认 body error，见文件头注释）。
 *
 * @param onPoll 每次轮询前的回调（CLI 用它打印「等待授权…」进度）。
 * @returns token 响应；`access_denied` / `expired_token` 等终态抛 OAuthError。
 *
 * RFC 8628 §3.5：`slow_down` 时轮询间隔 +5s（服务端要求客户端降速）。
 * 超时（expires_in 耗尽）抛 `expired_token`——与服务端语义一致。
 */
export async function pollForToken(
  baseUrl: string,
  clientId: string,
  deviceCode: string,
  options: { intervalSeconds?: number; expiresInSeconds?: number; post?: Poster; onPoll?: () => void; endpoints?: OAuthEndpoints } = {}
): Promise<DeviceTokenResponse> {
  const post = options.post ?? defaultPoster;
  const endpoints = options.endpoints ?? defaultEndpoints(baseUrl);
  // 下限 50ms：生产路径来自服务端 interval（≥1s），下限只为测试注入保留。
  let intervalMs = Math.max((options.intervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS) * 1000, 50);
  const deadline = Date.now() + Math.max(options.expiresInSeconds ?? 600, 1) * 1000;

  while (Date.now() < deadline) {
    options.onPoll?.();
    const { data } = await post(endpoints.token, {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: clientId,
    });
    const errorCode = data && typeof data.error === "string" ? data.error : undefined;
    if (!errorCode && data && typeof data.access_token === "string") {
      return data as DeviceTokenResponse;
    }
    switch (errorCode) {
      case "authorization_pending":
        break; // 继续轮询
      case "slow_down":
        intervalMs += 5000; // RFC 8628 §3.5
        break;
      case "expired_token":
        throw new OAuthError("expired_token", "授权码已过期，请重新 --login");
      case "access_denied":
        throw new OAuthError("access_denied", "用户拒绝了授权");
      case "invalid_grant":
        throw new OAuthError("invalid_grant", data?.error_description ?? "授权请求无效或已过期");
      default:
        throw new OAuthError(errorCode ?? "unknown_error", data?.error_description);
    }
    await sleep(intervalMs);
  }
  throw new OAuthError("expired_token", "等待授权超时，请重新 --login");
}

/**
 * 用 refresh token 换新 token（POST grant_type=refresh_token）。
 * RT 单次使用+轮换（2026-12-04 dev 实证）：成功后旧 RT 立即作废。
 */
export async function refreshTokens(
  baseUrl: string,
  clientId: string,
  refreshToken: string,
  post: Poster = defaultPoster
): Promise<DeviceTokenResponse> {
  const { status, data } = await post(`${baseUrl}/api/v1/oauth/device/token`, {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
  });
  if (status >= 500 || status === 429) throw new OAuthError("temporarily_unavailable");
  if (status === 200 && data && typeof data.access_token === "string") {
    return data as DeviceTokenResponse;
  }
  throw new OAuthError(data?.error ?? "invalid_server_response", data?.error_description);
}

/** 撤销授权（refresh_token 作凭证、幂等、防枚举——不存在也返回 200）。 */
export async function revokeGrant(
  baseUrl: string,
  clientId: string,
  refreshToken: string,
  post: Poster = defaultPoster,
  endpoints: OAuthEndpoints = defaultEndpoints(baseUrl)
): Promise<void> {
  const { status, data } = await post(endpoints.revocation, {
    client_id: clientId,
    refresh_token: refreshToken,
  });
  // 仅在服务端确认整个客户端的授权已撤销后，才允许调用方删除本地凭证。
  if (status !== 200 || data?.revoked !== true || data.scope !== "client_wide") {
    throw new OAuthError(data?.error ?? "revoke_failed", data?.error_description);
  }
}
