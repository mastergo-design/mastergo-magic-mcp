/**
 * auth-gate 的测试 stub：始终放行（返回 null = 不拦截）。
 *
 * unknown-params 回归测试验证的是 BaseTool.register 的未知参数守卫链路，
 * 不是鉴权；且该测试不沙箱 HOME，真实机器有无凭证会导致结果漂移。
 * bundle 脚本（build-unknown-params.mjs）用它顶替 ../auth/auth-gate，
 * 与 ../utils/api 的 stub 同一哲学：只顶替与被测目标无关的环境副作用。
 */
export const AUTH_GATE_ERROR_KIND = "auth_required";

export function authGateDecision() {
  return { ok: true, source: "skipped", baseUrl: "", authMode: "auto" };
}

export function authGateErrorResult() {
  return null;
}

export function logStartupAuthNotice(): void {
  // no-op in tests
}
