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
 * - 凭证存在但 access token 已过期 → **放行**（source=recoverable）：续期链路
 *   （临期主动刷新 / 401 触发刷新）会用 RT 换新票；此时拦截反而切断自愈路径。
 * - PAT 模式（MASTERGO_MCP_AUTH=pat）没有 PAT → 拦截，文案按 PAT 口径。
 * - baseUrl 解析失败等异常 → fail-open 放行（保持既有行为，由下游请求自然报错）。
 */
import { resolveBaseUrl, resolveAuthMode, patToken, isExpired, DEFAULT_BASE_URL } from "./token-source";
import { loadCredential } from "./credential-store";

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
      /** oauth_device=凭证可用；recoverable=AT 已过期但可自愈；pat=PAT 兜底；skipped=解析失败 fail-open */
      source: "oauth_device" | "recoverable" | "pat" | "skipped";
      baseUrl: string;
      authMode: string;
    }
  | { ok: false; reason: "no_credential" | "pat_missing"; baseUrl: string; authMode: string };

/**
 * 本地零网络鉴权检查。
 * 拦截条件（真未登录）：auto/oauth 模式下既无 OAuth 凭证文件也无 PAT；
 * 或 pat 模式下未配置 PAT。凭证存在但 AT 过期不算未登录（可自愈，放行）。
 */
export function authGateDecision(): AuthGateDecision {
  try {
    const baseUrl = resolveBaseUrl();
    const mode = resolveAuthMode();
    const cred = loadCredential(baseUrl);
    const pat = patToken();
    if (mode === "pat") {
      return pat
        ? { ok: true, source: "pat", baseUrl, authMode: mode }
        : { ok: false, reason: "pat_missing", baseUrl, authMode: mode };
    }
    if (cred) {
      return {
        ok: true,
        source: isExpired(cred) ? "recoverable" : "oauth_device",
        baseUrl,
        authMode: mode,
      };
    }
    // 仅 auto 模式回落 PAT；oauth 严格模式不回落（与 resolveAccessToken 语义对齐）
    if (mode === "auto" && pat) {
      return { ok: true, source: "pat", baseUrl, authMode: mode };
    }
    return { ok: false, reason: "no_credential", baseUrl, authMode: mode };
  } catch {
    // baseUrl 非法等解析异常 → 保持既有行为，放行交由下游请求报错
    return { ok: true, source: "skipped", baseUrl: "", authMode: "auto" };
  }
}

/** 登录命令（带环境 --url；默认环境省略）。 */
function loginCommand(baseUrl: string): string {
  return `npx -y @mastergo/magic-mcp --login${baseUrl && baseUrl !== DEFAULT_BASE_URL ? ` --url=${baseUrl}` : ""}`;
}

/**
 * 工具调用层闸门：未登录时返回标准 isError 响应（auth_required envelope），
 * 已登录/可自愈返回 null（放行）。供 BaseTool.register 在 execute 前调用。
 */
export function authGateErrorResult(): AuthGateErrorResult | null {
  const decision = authGateDecision();
  if (decision.ok) return null;

  const payload =
    decision.reason === "pat_missing"
      ? {
          error: AUTH_GATE_ERROR_KIND,
          message:
            "未登录：当前为 PAT 模式（MASTERGO_MCP_AUTH=pat）但未配置 PAT，无法访问 MasterGo 数据 (Not authorized: PAT mode is set but no PAT is configured)",
          fix: `配置 MG_MCP_TOKEN（或 MASTERGO_API_TOKEN / --token）后重试；或去掉 MASTERGO_MCP_AUTH=pat 并运行一次: ${loginCommand(decision.baseUrl)} （无需重启 MCP 客户端）`,
          authMode: decision.authMode,
          baseUrl: decision.baseUrl,
        }
      : {
          error: AUTH_GATE_ERROR_KIND,
          message:
            "未登录：本机没有可用的 MasterGo 授权凭证（OAuth 未登录且无 PAT），工具无法访问设计数据 (Not authorized: no usable MasterGo credential — OAuth not logged in and no PAT)",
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
          ? `[mastergo-mcp] 授权检查：PAT 模式（MASTERGO_MCP_AUTH=pat）但未配置 MG_MCP_TOKEN/MASTERGO_API_TOKEN/--token——设计数据工具将返回 ${AUTH_GATE_ERROR_KIND} 错误。环境：${decision.baseUrl}`
          : `[mastergo-mcp] 授权检查：未登录——没有可用的 MasterGo 凭证（OAuth 未登录且无 PAT），设计数据工具将返回 ${AUTH_GATE_ERROR_KIND} 错误。运行 ${loginCommand(decision.baseUrl)} 完成授权（无需重启 MCP 客户端）。环境：${decision.baseUrl}`;
    } else if (decision.source === "skipped") {
      line = "[mastergo-mcp] 授权检查：跳过（baseUrl 解析失败，沿用既有行为）";
    } else if (decision.source === "pat") {
      line = `[mastergo-mcp] 授权检查：已就绪（PAT，环境：${decision.baseUrl}）`;
    } else if (decision.source === "recoverable") {
      line = `[mastergo-mcp] 授权检查：已就绪（OAuth，access token 已过期，下次请求自动续期；环境：${decision.baseUrl}）`;
    } else {
      line = `[mastergo-mcp] 授权检查：已就绪（OAuth，环境：${decision.baseUrl}）`;
    }
  } catch (err) {
    line = `[mastergo-mcp] 授权检查：跳过（${err instanceof Error ? err.message : String(err)}）`;
  }
  // stderr：stdout 是 JSON-RPC 通道，禁止非协议输出
  console.error(line);
}
