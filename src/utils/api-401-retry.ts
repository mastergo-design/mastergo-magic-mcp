/**
 * OAuth 凭证 401 单次重试。
 *
 * 场景：AT 过期但 RT 有效 → 第一个撞上过期 AT 的请求 401 → 强制续期（RT 换新票）
 * → 新 AT 重试一次。单票语义下旧 AT 在新票签发后立即失效，同机其它进程的在飞
 * 请求也靠这条通道自愈。
 *
 * 只重试一次：AT 未过期却 401（权限/撤销）不重试；PAT/无凭证不重试；
 * 续期失败保持 401 原样。_retry401 标记防递归。
 *
 * 实现说明：逻辑抽成独立模块（依赖注入 isExpired/forceRefresh/resolve），
 * api.ts 在 axios 响应拦截器里调用它——拦截器对全局 axios 生效，一处覆盖
 * 所有请求点（getDsl/meta/page-layers/…），逐点 try/catch 侵入面太大。
 */
import { AxiosRequestConfig } from "axios";

export interface RetryDeps {
  /** 解析当前可用凭证；null = PAT 模式或无凭证 */
  resolveCredential(baseUrl: string): { token: string; source: string } | null;
  /** 强制续期（RT 换新票并落盘）；null = 续期失败 */
  forceRefresh(baseUrl: string): Promise<string | null>;
  /** baseUrl 解析（失败返回 ""） */
  getBaseUrl(): string;
  /** 本地凭证是否已过期（决定 401 是否值得换票重试） */
  isCredentialExpired(baseUrl: string): boolean;
}

export function create401RetryHandler(deps: RetryDeps) {
  let retrying = false;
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
    if (
      !config ||
      config._retry401 ||
      err?.response?.status !== 401 ||
      retrying ||
      !cred ||
      cred.source !== "oauth_device"
    ) {
      throw error;
    }
    // 凭证「未过期却 401」= 权限/撤销问题（或服务端单票挤杀后本地时钟未感知）——
    // 前者重试无意义。只在「本地认为已过期」时才值得换票重试。
    if (!deps.isCredentialExpired(baseUrl)) {
      throw error;
    }
    retrying = true;
    try {
      const fresh = await deps.forceRefresh(baseUrl);
      if (!fresh) throw error;
      config.headers = { ...(config.headers as Record<string, string>), "X-MG-UserAccessToken": fresh };
      config._retry401 = true;
      // 重新走 axios（会再次进拦截器，但 _retry401 已标记，不会递归）
      const axios = (await import("axios")).default;
      return axios.request(config) as never;
    } catch {
      throw error;
    } finally {
      retrying = false;
    }
  };
}

/** 测试用：重置模块级状态（如有）。 */
export function resetRetryStateForTest(): void {
  // create401RetryHandler 的 retrying 在闭包里，每测试新建 handler 即可。
}
