/**
 * OAuth 凭证 401 单次重试。
 *
 * 场景：AT 过期但 RT 有效 → 第一个撞上过期 AT 的请求 401 → 强制续期（RT 换新票）
 * → 新 AT 重试一次。同一登录已完成续期时，直接用新令牌重试旧请求。
 *
 * 只重试一次：AT 未过期却 401（权限/撤销）不重试；PAT/无凭证不重试；
 * 续期失败保持 401 原样。_retry401 标记防递归。
 *
 * 实现说明：逻辑抽成独立模块（依赖注入 isExpired/forceRefresh/resolve），
 * api.ts 在 axios 响应拦截器里调用它——拦截器对全局 axios 生效，一处覆盖
 * 所有请求点（getDsl/meta/page-layers/…），逐点 try/catch 侵入面太大。
 */
import { currentSessionKey } from "../auth/tool-session";
import { AxiosRequestConfig } from "axios";

export interface RetryDeps {
  /** 解析当前可用凭证；null = 无凭证 */
  resolveCredential(baseUrl: string): { token: string; source: string; sessionId?: string } | null;
  /** 旧请求发出后，能否确认当前令牌来自同一次登录的续期。 */
  wasRefreshed(baseUrl: string, previous: string, next: string, sessionId?: string): boolean;
  /** 强制续期（RT 换新票并落盘）；null = 续期失败 */
  forceRefresh(baseUrl: string, sentToken: string): Promise<string | null>;
  /** baseUrl 解析（失败返回 ""） */
  getBaseUrl(): string;
  /** 本地凭证是否已过期（决定 401 是否值得换票重试） */
  isCredentialExpired(baseUrl: string): boolean;
  /** 操作指引由调用方提供，保留当前环境与模式。 */
  patMigrationHint?(baseUrl: string): string;
  oauthLoginHint?(baseUrl: string): string;
}

export function create401RetryHandler(deps: RetryDeps) {
  // 只合并同一登录的续期，换账号后的请求不能复用旧结果。
  const refreshes = new Map<string, Promise<string | null>>();
  return async function handle401(error: unknown): Promise<never> {
    const err = error as { config?: (AxiosRequestConfig & { _retry401?: boolean }); response?: { status?: number } };
    const config = err?.config;
    const status = err?.response?.status;
    if (!config?.url || (status !== 401 && status !== 403)) throw error;
    const sent = config.headers?.["X-MG-UserAccessToken"];
    if (typeof sent !== "string" || !sent) throw error;
    const baseUrl = deps.getBaseUrl();
    if (!URL.canParse(config.url, config.baseURL) || !URL.canParse(baseUrl)) throw error;
    if (new URL(config.url, config.baseURL).origin !== new URL(baseUrl).origin) throw error;

    // 限定为本服务的鉴权请求，第三方资源的错误不能引导用户重新登录。
    const fail = (hint?: string): never => {
      if (hint) Object.assign(err, { mgAuthHint: hint });
      throw error;
    };
    if (status === 403) return fail("权限不足，请检查当前账号的文件访问权限和授权范围。");
    const cred = deps.resolveCredential(baseUrl);
    if (!cred) return fail(deps.oauthLoginHint?.(baseUrl));
    if (cred.source === "pat") return fail(deps.patMigrationHint?.(baseUrl));
    if (cred.source !== "oauth_device") throw error;
    const loginHint = deps.oauthLoginHint?.(baseUrl);
    if (config._retry401) return fail(loginHint);

    // 主动续期可能先于旧请求的 401 完成。确认是同一次轮换后直接复用新令牌。
    // 竞态修正：resolveCredential 与 isCredentialExpired 是两次独立读盘，之间可能
    // 被其他进程的续期落盘插入——sent === 旧 token 且磁盘已换新（未过期）时，
    // 旧 else 分支会误判「未过期却 401」直接 fail(loginHint)，把刚续好的请求
    // 误报为 unauthorized（CI 双进程竞速实测复现）。此处改为：磁盘令牌已换新
    // 且确认是同一次登录的轮换时，复用新令牌重试，与 sent !== cred.token 分支对齐。
    let fresh: string | null = null;
    if (sent !== cred.token) {
      if (!deps.wasRefreshed(baseUrl, sent, cred.token, cred.sessionId)) {
        return fail("授权已变化，请重新调用工具。");
      }
      fresh = cred.token;
    } else if (!deps.isCredentialExpired(baseUrl)) {
      const latest = deps.resolveCredential(baseUrl);
      if (latest && latest.token !== sent && deps.wasRefreshed(baseUrl, sent, latest.token, latest.sessionId)) {
        fresh = latest.token;
      } else {
        return fail(loginHint);
      }
    }
    if (fresh === null) {
      const key = currentSessionKey() ?? sent;
      let refreshPromise = refreshes.get(key);
      if (!refreshPromise) {
        refreshPromise = deps.forceRefresh(baseUrl, sent).finally(() => refreshes.delete(key));
        refreshes.set(key, refreshPromise);
      }
      try {
        fresh = await refreshPromise;
      } catch {
        return fail("暂时无法续期，请稍后重试。若问题持续，请检查网络和本地凭证目录。");
      }
    }
    if (!fresh) return fail(loginHint);
    config.headers = { ...(config.headers as Record<string, string>), "X-MG-UserAccessToken": fresh };
    config._retry401 = true;
    const axios = (await import("axios")).default;
    return axios.request(config) as never;
  };
}
