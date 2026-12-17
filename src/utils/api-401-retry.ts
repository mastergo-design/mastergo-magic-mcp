/**
 * OAuth 凭证 401 单次重试。
 *
 * 场景：AT 过期但 RT 有效 → 第一个撞上过期 AT 的请求 401 → 强制续期（RT 换新票）
 * → 新 AT 重试一次。同进程主动续期已完成时，直接用新令牌重试旧请求。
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
  /** 解析当前可用凭证；null = PAT 模式或无凭证 */
  resolveCredential(baseUrl: string): { token: string; source: string; sessionId?: string } | null;
  /** 旧请求发出后，能否确认当前令牌来自同一次登录的续期。 */
  wasRefreshed(baseUrl: string, previous: string, next: string, sessionId?: string): boolean;
  /** 强制续期（RT 换新票并落盘）；null = 续期失败 */
  forceRefresh(baseUrl: string, sentToken: string): Promise<string | null>;
  /** baseUrl 解析（失败返回 ""） */
  getBaseUrl(): string;
  /** 本地凭证是否已过期（决定 401 是否值得换票重试） */
  isCredentialExpired(baseUrl: string): boolean;
  /**
   * PAT 撞 401 时附加到 error.mgAuthHint 的迁移引导文案（可选）。
   * 为什么在这里：PAT 失效（被删除/吊销/过期）是用户必须动手的时刻——
   * 此刻给出 `--login` 这条更省事的路，是 PAT→OAuth 迁移转化率最高的一刻。
   * 文案由调用方（api.ts → auth-gate）提供，本模块保持零 auth 依赖可测。
   */
  patMigrationHint?(baseUrl: string): string;
}

export function create401RetryHandler(deps: RetryDeps) {
  // 并发去重：共享同一个 refresh Promise，而不是布尔锁。
  // 旧实现用一个 `retrying` 布尔——同进程两个请求同时 401 时，后到者看到
  // retrying=true 就直接把 401 抛给用户，尽管前者正在换票、马上就有新票可用。
  // 改为 Promise 后，后到者 await 同一个刷新结果，一起用新票重试。
  const refreshes = new Map<string, Promise<string | null>>();
  return async function handle401(error: unknown): Promise<never> {
    const err = error as { config?: (AxiosRequestConfig & { _retry401?: boolean }); response?: { status?: number } };
    const config = err?.config;
    let baseUrl = "";
    try {
      baseUrl = deps.getBaseUrl();
    } catch {
      baseUrl = "";
    }
    const cred = baseUrl ? deps.resolveCredential(baseUrl) : null;
    const status = err?.response?.status;
    // PAT 撞 401 = PAT 失效（无续期链路，必然抛给上层）——抛之前把迁移引导
    // 附到 error.mgAuthHint，由 formatToolError 透出。仅 401：403（权限不足）
    // 与 PAT 有效性无关，不引导。
    const isPat401 = status === 401 && cred?.source === "pat" && typeof deps.patMigrationHint === "function";
    if (
      !config ||
      config._retry401 ||
      status !== 401 ||
      !cred ||
      cred.source !== "oauth_device"
    ) {
      if (isPat401) {
        (error as { mgAuthHint?: string }).mgAuthHint = deps.patMigrationHint!(baseUrl);
      }
      throw error;
    }
    // 拦截器全局生效，只重试发给当前服务且携带该 OAuth 令牌的请求。
    const sent = config.headers?.["X-MG-UserAccessToken"];
    if (typeof sent !== "string" || !sent || !config.url) throw error;
    if (!URL.canParse(config.url, config.baseURL) || !URL.canParse(baseUrl)) throw error;
    if (new URL(config.url, config.baseURL).origin !== new URL(baseUrl).origin) throw error;

    // 主动续期可能先于旧请求的 401 完成。确认是同一次轮换后直接复用新令牌。
    let fresh: string | null;
    if (sent !== cred.token) {
      if (!deps.wasRefreshed(baseUrl, sent, cred.token, cred.sessionId)) throw error;
      fresh = cred.token;
    } else {
      if (!deps.isCredentialExpired(baseUrl)) throw error;
      const key = currentSessionKey() ?? sent;
      let refreshPromise = refreshes.get(key);
      if (!refreshPromise) {
        refreshPromise = deps.forceRefresh(baseUrl, sent).finally(() => refreshes.delete(key));
        refreshes.set(key, refreshPromise);
      }
      fresh = await refreshPromise.catch(() => null);
    }
    try {
      if (!fresh) throw error;
      config.headers = { ...(config.headers as Record<string, string>), "X-MG-UserAccessToken": fresh };
      config._retry401 = true;
      // 重新走 axios（会再次进拦截器，但 _retry401 已标记，不会递归）
      const axios = (await import("axios")).default;
      return axios.request(config) as never;
    } catch {
      throw error;
    }
  };
}

/** 测试用：重置模块级状态（如有）。 */
export function resetRetryStateForTest(): void {
  // create401RetryHandler 的 retrying 在闭包里，每测试新建 handler 即可。
}
