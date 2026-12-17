/**
 * 鉴权闸门（方案 2：MCP 连接保留 + 未登录时工具调用返回明确错误）。
 *
 * 背景（2026-12-10 用户实测）：`--logout` 撤销授权后，MCP 客户端（Grok Build 等）
 * 的 stdio 连接仍显示 Connected——MCP 连接状态只代表 stdio 进程存活，不代表
 * OAuth 授权有效；进程内残留的 access token 甚至可能继续用到过期。为消除
 * 「看着连着、一调全挂」的误导，本模块提供两层零网络检查：
 *
 * 1. `logStartupAuthNotice()`：server 模式启动时向 **stderr** 打一行授权检查
 *    结果（stdout 是 JSON-RPC 通道，任何非协议输出都可能破坏帧解析，禁止使用）；
 * 2. `authGateErrorResult()`：工具调用前的本地凭证检查——没有可用凭证时立即
 *    返回 isError + 明确的 `--login` 指引，不再放行到服务端 401。
 *
 * 闸门放置在 BaseTool.register 的调用包装层（与 guardUnknownParams 同层）：
 * - 直接 `new Tool().execute()` 的单测不经此闸门，既有测试不受影响；
 * - 全部工具一处生效，无需逐工具 try/catch。
 * - 纯本地工具（version 探测等）覆写 `requiresAuth() → false` 豁免。
 *
 * 语义边界：
 * - 只判「本地有没有可用凭证」，**不验票不联网**。凭证已被服务端撤销但本地
 *   未感知时，仍走既有 401 链路（api-401-retry）报错。
 * - 凭证存在但 access token 已过期 → **放行**（source=recoverable_oauth）：续期链路
 *   （临期主动刷新 / 401 触发刷新）会用 RT 换新票；此时拦截反而切断自愈路径。
 * - PAT 模式（MASTERGO_MCP_AUTH=token/pat）没有 PAT → 拦截，文案按 PAT 口径。
 * - baseUrl 解析失败等异常 → fail-open 放行（保持既有行为，由下游请求自然报错）。
 */
import { sessionKey } from "./tool-session";
import { resolveBaseUrl, resolveAuthMode, resolveAccessToken, DEFAULT_BASE_URL } from "./token-source";

/** 工具调用层鉴权错误的 envelope error 字段值。 */
export const AUTH_GATE_ERROR_KIND = "auth_required";

/** 与 tools/base-tool 的 ToolErrorResult 结构兼容（避免循环 import，独立声明）。 */
export interface AuthGateErrorResult {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
}

export type AuthGateDecision =
  | {
      ok: true;
      sessionKey?: string;
      /** 过期的 OAuth 凭证仍交给请求层续期，失败时保留原身份。 */
      source: "oauth_device" | "recoverable_oauth" | "pat" | "skipped";
      baseUrl: string;
      authMode: string;
    }
  | { ok: false; reason: "no_credential" | "pat_missing"; baseUrl: string; authMode: string };

/**
 * 本地零网络鉴权检查。
 * 当前模式没有对应凭证时拦截。过期的访问令牌仍可尝试续期。
 */
export function authGateDecision(): AuthGateDecision {
  try {
    const baseUrl = resolveBaseUrl();
    const mode = resolveAuthMode();
    // 与实际请求共用凭证选择逻辑，避免启动提示误报身份。
    const resolved = resolveAccessToken(baseUrl, mode);
    if (!resolved) {
      return { ok: false, reason: mode === "pat" ? "pat_missing" : "no_credential", baseUrl, authMode: mode };
    }
    return {
      ok: true,
      sessionKey: sessionKey(baseUrl, resolved),
      source: resolved.expired ? "recoverable_oauth" : resolved.source,
      baseUrl,
      authMode: mode,
    };
  } catch {
    // baseUrl 非法等解析异常 → 保持既有行为，放行交由下游请求报错
    return { ok: true, source: "skipped", baseUrl: "", authMode: "auto" };
  }
}

/** 登录命令（带环境 --url；默认环境省略）。 */
export function loginCommand(baseUrl: string): string {
  return `npx -y @mastergo/magic-mcp --login${baseUrl && baseUrl !== DEFAULT_BASE_URL ? ` --url=${baseUrl}` : ""}`;
}

/**
 * PAT → OAuth 迁移引导文案（按 authMode 区分口径）。
 *
 * 用于两处：① 启动 stderr notice（source=pat 时追加一行）；② PAT 撞 401 时
 * 经 api.ts 注入 error.mgAuthHint、由 formatToolError 透出。
 *
 * 策略：迁移成本已为零（auto 模式下 OAuth 凭证优先于 PAT，--login 一次完成、
 * 配置零改动、仅缺少 OAuth 凭证时使用 PAT），所以只引导不强制；严格 PAT 模式
 * （MASTERGO_MCP_AUTH=token）下 --login 不改生效来源，口径改为先去掉该环境变量。
 */
export function patMigrationHint(baseUrl: string, authMode?: string): string {
  const mode = authMode ?? resolveAuthMode();
  const cmd = loginCommand(baseUrl);
  if (mode === "pat") {
    return `如需改用 OAuth，请移除静态令牌模式设置（MASTERGO_MCP_AUTH=token），然后运行 ${cmd}。`;
  }
  return `推荐运行 ${cmd} 升级为自动续期的 OAuth 登录——无需修改配置，登录后优先使用 OAuth，仅在没有本地 OAuth 凭证时使用静态令牌。`;
}

/**
 * 工具调用层闸门：未登录时返回标准 isError 响应（auth_required envelope），
 * 已登录/可自愈返回 null（放行）。供 BaseTool.register 在 execute 前调用。
 */
export function authGateErrorResult(decision = authGateDecision()): AuthGateErrorResult | null {
  if (decision.ok) return null;

  const payload =
    decision.reason === "pat_missing"
      ? {
          error: AUTH_GATE_ERROR_KIND,
          message:
            "未登录：当前被指定为只用你配置的 token（MASTERGO_MCP_AUTH=token），但没有配置 token，无法访问 MasterGo 数据 (Not authorized: token mode is set but no token is configured)",
          fix: `配置 MG_MCP_TOKEN（或 MASTERGO_API_TOKEN / --token）后重试；或去掉 MASTERGO_MCP_AUTH=token 并运行一次: ${loginCommand(decision.baseUrl)} （无需重启 MCP 客户端）`,
          authMode: "token",
          baseUrl: decision.baseUrl,
        }
      : {
          error: AUTH_GATE_ERROR_KIND,
          message:
            decision.authMode === "auto"
              ? "未登录：本机没有可用的 MasterGo 授权凭证（OAuth 未登录，也没有配置 token），工具无法访问设计数据 (Not authorized: no MasterGo credential — not logged in and no token configured)"
              : "未登录：当前被指定为只用 OAuth 登录（MASTERGO_MCP_AUTH=oauth），但本机尚未登录，工具无法访问设计数据 (Not authorized: OAuth mode is set but this machine is not logged in)",
          fix: `在终端运行一次登录命令后重试（无需重启 MCP 客户端）: ${loginCommand(decision.baseUrl)}`,
          authMode: decision.authMode,
          baseUrl: decision.baseUrl,
        };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

/**
 * server 模式启动时的授权检查提示（stderr 一行，零网络）。
 * 让「连接成功但未登录」在启动日志里直接可见，而不是等到第一次工具调用才发现。
 */
export function logStartupAuthNotice(): void {
  let line: string;
  try {
    const decision = authGateDecision();
    if (!decision.ok) {
      line =
        decision.reason === "pat_missing"
          ? `[mastergo-mcp] 授权检查：已指定只用 token（MASTERGO_MCP_AUTH=token）但未配置 MG_MCP_TOKEN/MASTERGO_API_TOKEN/--token——设计数据工具将返回 ${AUTH_GATE_ERROR_KIND} 错误。环境：${decision.baseUrl}`
          : `[mastergo-mcp] 授权检查：未登录——本机没有可用的 MasterGo 凭证（${decision.authMode === "auto" ? "OAuth 未登录，也没有配置 token" : "已指定只用 OAuth 登录，但本机尚未登录"}），设计数据工具将返回 ${AUTH_GATE_ERROR_KIND} 错误。运行 ${loginCommand(decision.baseUrl)} 完成授权（无需重启 MCP 客户端）。环境：${decision.baseUrl}`;
    } else if (decision.source === "skipped") {
      line = "[mastergo-mcp] 授权检查：跳过（baseUrl 解析失败，沿用既有行为）";
    } else if (decision.source === "pat") {
      line = `[mastergo-mcp] 授权检查：已就绪（静态令牌，环境：${decision.baseUrl}）。${patMigrationHint(decision.baseUrl, decision.authMode)}`;
    } else if (decision.source === "recoverable_oauth") {
      line = `[mastergo-mcp] 授权检查：OAuth 访问令牌已过期，下次请求将尝试自动续期。续期失败时不会改用静态令牌，请重新登录：${loginCommand(decision.baseUrl)}`;
    } else {
      line = `[mastergo-mcp] 授权检查：已就绪（OAuth，环境：${decision.baseUrl}）`;
    }
  } catch (err) {
    line = `[mastergo-mcp] 授权检查：跳过（${err instanceof Error ? err.message : String(err)}）`;
  }
  // stderr：stdout 是 JSON-RPC 通道，禁止非协议输出
  console.error(line);
}
