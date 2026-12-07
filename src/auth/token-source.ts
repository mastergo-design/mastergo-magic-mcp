/**
 * Access token 解析（凭证来源优先级）。
 *
 * `MASTERGO_MCP_AUTH`（`MG_MCP_AUTH` 为兼容别名，二者取其一即可）：
 *   - `auto`（默认）：OAuth 凭证文件优先，回落 PAT；
 *   - `oauth`（同义 `oauth_device`）：只用 OAuth 凭证文件，不回落；
 *   - `pat`：只用 PAT（一条 env 即回退老路）。
 *
 * ⚠ 本模块**不得 import `utils/api.ts`**（api.ts 反向依赖本模块做动态取值，
 * 双向引用会成环）。baseUrl 由调用方传入；HTTP 调用走 device-flow（axios 直连）。
 */
import { loadCredential, saveCredential, withCredentialLock, CLIENT_ID, type CredentialFile } from "./credential-store";
import { refreshTokens } from "./device-flow";
import { parseToken, parseUrl } from "../utils/args";

export type AuthMode = "auto" | "pat" | "oauth_device";

export const DEFAULT_BASE_URL = "https://mastergo.com";

export function resolveBaseUrl(): string {
  return process.env.API_BASE_URL || parseUrl() || DEFAULT_BASE_URL;
}

export function resolveAuthMode(): AuthMode {
  // 变量名以文档与 --status 输出为准：MASTERGO_MCP_AUTH。
  // MG_MCP_AUTH 作为兼容别名保留（同一批 MG_* 前缀的既有习惯），二者取其一即可。
  const raw = (process.env.MASTERGO_MCP_AUTH ?? process.env.MG_MCP_AUTH ?? "").trim().toLowerCase();
  if (!raw) return "auto";
  // 文档口径 `oauth` 与内部口径 `oauth_device` 同义（后者是凭证文件里的 authSource 取值）。
  if (raw === "oauth" || raw === "oauth_device") return "oauth_device";
  if (raw === "auto" || raw === "pat") return raw as AuthMode;
  console.warn(
    `MASTERGO_MCP_AUTH="${raw}" 不是合法值（auto/oauth/pat），按 auto 处理。`
  );
  return "auto";
}

/** PAT 来源：MG_MCP_TOKEN > MASTERGO_API_TOKEN > --token argv（既有优先级不变）。 */
export function patToken(): string {
  return process.env.MG_MCP_TOKEN || process.env.MASTERGO_API_TOKEN || parseToken();
}

export function isExpired(cred: CredentialFile): boolean {
  return typeof cred.expiresAt === "number" && cred.expiresAt > 0 && cred.expiresAt <= Math.floor(Date.now() / 1000);
}

export interface ResolvedToken {
  token: string;
  source: "oauth_device" | "pat";
  cred?: CredentialFile;
}

/**
 * 按优先级解析当前可用 token。返回 null 表示该模式下无可用凭证
 * （auto 双双缺失 / oauth_device 无凭证 / pat 无 PAT），由调用方决定报错或回落。
 */
export function resolveAccessToken(baseUrl: string): ResolvedToken | null {
  const mode = resolveAuthMode();
  const cred = loadCredential(baseUrl);
  const pat = patToken();
  if (mode === "oauth_device") {
    if (cred && !isExpired(cred)) return { token: cred.accessToken, source: "oauth_device", cred };
    return null;
  }
  if (mode === "pat") {
    return pat ? { token: pat, source: "pat" } : null;
  }
  // auto：**凭证文件优先**，回落 PAT（过期凭证自动让位给 PAT）。
  // ⚠ 这是产品 2026-12-06 定稿的优先级，不要改成「显式 env 覆盖凭证」：
  // 那样 --login 会被残留的 MG_MCP_TOKEN 悄悄盖掉，造成「登录了没生效」。
  // 需要强制 PAT 时用 MASTERGO_MCP_AUTH=pat（唯一硬回退开关）。
  // PAT 本身是过渡形态，P3 随 OAuth 覆盖率提升退役。
  if (cred && !isExpired(cred)) return { token: cred.accessToken, source: "oauth_device", cred };
  if (pat) return { token: pat, source: "pat" };
  return null;
}

// ---- 临近过期主动刷新 ----

const PROACTIVE_REFRESH_WINDOW_SECONDS = 300; // 过期前 5 分钟
const PROACTIVE_RETRY_COOLDOWN_SECONDS = 30;
let refreshInFlight = false;
let lastAttemptUnix = 0;

/**
 * 401 触发的强制续期（api.ts 响应拦截器调用）：绕过临期窗口判断直接换票。
 * 与 maybeProactiveRefresh 共用锁与「锁内重读」逻辑；RT 轮换后另一进程会
 * 放弃刷新（返回 null），本进程改用对方落盘的新票。
 * 失败（RT 失效/撤销/网络）返回 null，调用方保持 401 原样。
 */
export async function forceRefreshTokens(baseUrl: string): Promise<{ accessToken: string } | null> {
  try {
    return await withCredentialLock(baseUrl, async () => {
      // 锁内重读（可能已被另一进程刷过）：AT 未过期 → 直接用落盘的新票，
      // 不再调 /refresh（避免无谓消耗 RT 单次使用权）。
      const current = loadCredential(baseUrl);
      if (!current) return null;
      if (!isExpired(current)) return { accessToken: current.accessToken };
      const next = await refreshTokens(baseUrl, CLIENT_ID, current.refreshToken);
      saveCredential(baseUrl, {
        ...current,
        accessToken: next.access_token,
        refreshToken: next.refresh_token,
        expiresAt: Math.floor(Date.now() / 1000) + next.expires_in,
        updatedAt: new Date().toISOString(),
      });
      return { accessToken: next.access_token };
    });
  } catch {
    return null;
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
        if (!current || current.refreshToken !== cred.refreshToken) return;
        const next = await refreshTokens(baseUrl, CLIENT_ID, current.refreshToken);
        saveCredential(baseUrl, {
          ...current,
          accessToken: next.access_token,
          refreshToken: next.refresh_token,
          expiresAt: Math.floor(Date.now() / 1000) + next.expires_in,
          updatedAt: new Date().toISOString(),
        });
      });
    } catch {
      // 静默：主链路 401 时有明确的重新 --login 引导
    } finally {
      refreshInFlight = false;
    }
  })();
}
