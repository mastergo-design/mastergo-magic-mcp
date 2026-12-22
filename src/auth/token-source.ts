/**
 * Access token 解析（凭证来源优先级）。
 *
 * `MASTERGO_MCP_AUTH`（`MG_MCP_AUTH` 为兼容别名，二者取其一即可）：
 *   - `auto`（默认）：有 OAuth 凭证就用（过期也照用，交给 401 重试换票），没有凭证才回落 PAT；
 *   - `oauth`（同义 `oauth_device`）：只用 OAuth 凭证文件，不回落到 PAT；
 *   - `pat`（同义 `token`）：只用 PAT，忽略 OAuth 凭证。
 *
 * 三种模式的完整矩阵见 README「Token priority」；`--status` 会打印实际生效来源。
 *
 * ⚠ 本模块**不得 import `utils/api.ts`**（api.ts 反向依赖本模块做动态取值，
 * 双向引用会成环）。baseUrl 由调用方传入；HTTP 调用走 device-flow（axios 直连）。
 */
import { currentSessionKey, loginKey } from "./tool-session";
import { createHash } from "node:crypto";
import { loadCredential, saveCredential, withCredentialLock, CLIENT_ID, type CredentialFile } from "./credential-store";
import { OAuthError, refreshTokens, grantedScopes } from "./device-flow";
import { parseToken, parseUrl } from "../utils/args";

export type AuthMode = "auto" | "pat" | "oauth_device";

export const DEFAULT_BASE_URL = "https://mastergo.com";

export function resolveBaseUrl(): string {
  return process.env.API_BASE_URL || parseUrl() || DEFAULT_BASE_URL;
}

/** 用户设置的模式原始值（未归一化，用于 --status 展示，避免 pat/token 别名被折叠）。 */
export function authModeInput(): string {
  return (process.env.MASTERGO_MCP_AUTH ?? process.env.MG_MCP_AUTH ?? "").trim();
}

export function resolveAuthMode(): AuthMode {
  // 变量名以文档与 --status 输出为准：MASTERGO_MCP_AUTH。
  // MG_MCP_AUTH 作为兼容别名保留（同一批 MG_* 前缀的既有习惯），二者取其一即可。
  const raw = (process.env.MASTERGO_MCP_AUTH ?? process.env.MG_MCP_AUTH ?? "").trim().toLowerCase();
  if (!raw) return "auto";
  // 文档口径 `oauth` 与内部口径 `oauth_device` 同义（后者是凭证文件里的 authSource 取值）。
  if (raw === "oauth" || raw === "oauth_device") return "oauth_device";
  // `token` 是 `pat` 的用户侧别名：对用户说「用我配的 token」比 `pat`（personal access token
  // 缩写）直白得多。内部口径保持 `pat` 不变——凭证 source、闸门 reason、测试都是这个值。
  if (raw === "token") return "pat";
  if (raw === "auto" || raw === "pat") return raw as AuthMode;
  console.warn(
    `MASTERGO_MCP_AUTH="${raw}" 不是合法值（可选值为 auto、oauth、token），按 auto 处理。`
  );
  return "auto";
}

/** PAT 来源：MG_MCP_TOKEN > MASTERGO_API_TOKEN > --token argv（既有优先级不变）。 */
export function patToken(): string {
  return process.env.MG_MCP_TOKEN || process.env.MASTERGO_API_TOKEN || parseToken();
}

/** 严格过期判断（本地时钟），用于凭证解析与 auth-gate 的 recoverable 分流。 */
export function isExpired(cred: CredentialFile): boolean {
  return typeof cred.expiresAt === "number" && cred.expiresAt > 0 && cred.expiresAt <= Math.floor(Date.now() / 1000);
}

/**
 * 401 重试判据：带 skew 余量，判断「这张票是否已经/即将不可用」。
 *
 * 与 isExpired 的区别：isExpired 用于启动提示与状态展示，
 * 必须严格按本地时钟判断；而 401 重试面对的是「票在传输途中过期」——服务端
 * 判定过期时本地时钟可能还没到 expiresAt（客户端时钟偏慢 or 网络延迟）。
 * 留 30s 余量让这类票也能触发换票重试，避免把「其实只是过期了几秒」误报成
 * 「权限/撤销问题」。余量远小于主动刷新窗口（5min）和业务票 TTL（24h），
 * 不会让「未过期却 401」的撤销场景误重试（测试用 now+3600，远在余量之外）。
 */
export const AUTH_EXPIRY_SKEW_SECONDS = 30;

export function isExpiredForRetry(cred: CredentialFile): boolean {
  return (
    typeof cred.expiresAt === "number" &&
    cred.expiresAt > 0 &&
    cred.expiresAt - AUTH_EXPIRY_SKEW_SECONDS <= Math.floor(Date.now() / 1000)
  );
}

export interface ResolvedToken {
  token: string;
  source: "oauth_device" | "pat";
  cred?: CredentialFile;
  /**
   * 按本地时间判断访问令牌是否已过期。
   *
   * 调用方**不该**用它拦请求（过期票照样要发，见 `resolveAccessToken` 的注释），
   * 用于启动提示和 `--status`。401 重试另用 isExpiredForRetry 判断。
   */
  expired?: boolean;
}

/**
 * 按优先级解析当前可用 token。返回 null 表示该模式下无可用凭证
 * （auto 双双缺失 / oauth_device 无凭证 / pat 无 PAT），由调用方决定报错或回落。
 */
export function resolveAccessToken(baseUrl: string, mode = resolveAuthMode()): ResolvedToken | null {
  // 过期时仍选 OAuth。缺少鉴权头时服务端会返回业务错误，无法触发 401 续期。
  if (mode !== "pat") {
    const cred = loadCredential(baseUrl);
    if (cred) return { token: cred.accessToken, source: "oauth_device", cred, expired: isExpired(cred) };
    if (mode === "oauth_device") return null;
  }
  const pat = patToken();
  return pat ? { token: pat, source: "pat" } : null;
}

// ---- 临近过期主动刷新 ----

const PROACTIVE_REFRESH_WINDOW_SECONDS = 300; // 过期前 5 分钟
const PROACTIVE_RETRY_COOLDOWN_SECONDS = 30;
let refreshInFlight = false;
let lastAttemptUnix = 0;

// 只记录本进程最近一次成功续期的摘要，避免把重新登录或切换账号当成同一次续期。
let lastRotation: string | undefined;

function rotationDigest(baseUrl: string, previous: string, next: string): string {
  return createHash("sha256").update(JSON.stringify([baseUrl, previous, next])).digest("hex");
}

export function wasRefreshed(baseUrl: string, previous: string, next: string, sessionId?: string): boolean {
  // 同一登录在其他进程续期时也可以复用。旧凭证只能信任本进程已记录的轮换。
  if (sessionId && currentSessionKey()) {
    return currentSessionKey() === loginKey(baseUrl, sessionId);
  }
  return lastRotation !== undefined && lastRotation === rotationDigest(baseUrl, previous, next);
}

/** 调用方持有凭证锁。先落盘，成功后才允许旧请求使用新令牌重试。 */
async function renewCredential(baseUrl: string, current: CredentialFile): Promise<string> {
  const next = await refreshTokens(baseUrl, CLIENT_ID, current.refreshToken);
  saveCredential(baseUrl, {
    ...current,
    accessToken: next.access_token,
    refreshToken: next.refresh_token,
    scopes: grantedScopes(next.scope, current.scopes),
    refreshExpiresIn: next.refresh_token_expires_in ?? current.refreshExpiresIn,
    expiresAt: Math.floor(Date.now() / 1000) + next.expires_in,
    updatedAt: new Date().toISOString(),
  });
  lastRotation = rotationDigest(baseUrl, current.accessToken, next.access_token);
  return next.access_token;
}

/**
 * 401 触发的强制续期（api.ts 响应拦截器调用）：绕过临期窗口判断直接换票。
 * 与主动续期共用凭证锁。可确认同一会话的轮换可以直接复用，其他身份变化交由下次请求处理。
 * 授权失效或已切换账号返回 null。网络、锁或存储故障交给上层提示稍后重试。
 */
export async function forceRefreshTokens(baseUrl: string, sentToken?: string): Promise<{ accessToken: string } | null> {
  try {
    return await withCredentialLock(baseUrl, async () => {
      // 在锁内重读最新凭证，避免重复消耗同一个刷新令牌。
      const current = loadCredential(baseUrl);
      if (!current) return null;
      const expected = currentSessionKey();
      if (expected && current.sessionId && expected !== loginKey(baseUrl, current.sessionId)) return null;
      // 等待锁期间用户可能重新登录。只接受可确认的同一次续期。
      if (sentToken && current.accessToken !== sentToken && !wasRefreshed(baseUrl, sentToken, current.accessToken, current.sessionId)) {
        return null;
      }
      if (!isExpiredForRetry(current)) return { accessToken: current.accessToken };
      return { accessToken: await renewCredential(baseUrl, current) };
    });
  } catch (error) {
    if (error instanceof OAuthError && ["invalid_grant", "expired_token", "access_denied"].includes(error.code)) {
      return null;
    }
    throw error;
  }
}

/**
 * 临期主动刷新：access 过期前 5 分钟触发，锁内「重读 → 校验 RT 未变 → 刷新 → 落盘」。
 * fire-and-forget：失败静默（服务端 401 时客户端会看到明确报错，不在这里伪装）。
 * 进程内去重：并发请求只触发一次；30s 冷却防止失败后每请求重试打爆锁。
 */
export function maybeProactiveRefresh(baseUrl: string): void {
  if (refreshInFlight) return;
  const cred = loadCredential(baseUrl);
  if (!cred) return;
  const now = Math.floor(Date.now() / 1000);
  if (now - lastAttemptUnix < PROACTIVE_RETRY_COOLDOWN_SECONDS) return;
  if (cred.expiresAt - now > PROACTIVE_REFRESH_WINDOW_SECONDS) return;

  refreshInFlight = true;
  lastAttemptUnix = now;
  void (async () => {
    try {
      await withCredentialLock(baseUrl, async () => {
        // 锁内重读：另一进程可能已经刷新过（RT 轮换后旧 RT 已作废，不能再用入参快照）。
        const current = loadCredential(baseUrl);
        if (!current || current.refreshToken !== cred.refreshToken || current.sessionId !== cred.sessionId) return;
        await renewCredential(baseUrl, current);
      });
    } catch {
      // 静默：主链路 401 时有明确的重新 --login 引导
    } finally {
      refreshInFlight = false;
    }
  })();
}
