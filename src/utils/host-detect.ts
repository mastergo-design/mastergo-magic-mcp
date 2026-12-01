import { execFileSync } from "node:child_process";

/**
 * 宿主进程探测：识别「谁启动了本 CLI」。
 *
 * ## 为什么需要
 *
 * CLI 以 stdio MCP server 形式被各种 IDE / 编辑器 / Agent 宿主拉起
 * （官方文档示例是 `npx @mastergo/magic-mcp`，任何支持 MCP stdio 的宿主都能用）。
 * 此时 UA 与 X-MG-Client 都只显示 `magic-mcp-cli`，**服务端无法区分**：
 * 到底用户是在 Trae / Cursor / Claude Code / WorkBuddy / Qoder 里用，还是终端直跑。
 *
 * 结果：来源统计里 2,000+ 条「自研 CLI」是一个黑盒（见 2026-11-30 线上分析：
 * 9 个分类 pattern 中 lingma/windsurf/cline/vscode 命中均为 0，说明流量
 * 都藏在 CLI 名下）。
 *
 * ## 做法
 *
 * 读**父进程**命令名（ppid → comm/exe），与已知宿主表比对，得到 host 标识。
 * 只在 `X-MG-Client` 尾部追加 `host=<id>` 段，不改动 UA 主体结构
 * （服务端 `.split('/')[1]` 取版本的逻辑不受影响）。
 *
 * ## 边界与风险
 *
 * - **探测失败一律静默返回 null**——绝不抛错、绝不阻塞启动。宿主识别是
 *   纯观测能力，任何情况下都不该影响 MCP 主流程。
 * - **父进程可能不是宿主**：若用户经 shell 包装（`sh -c "npx ..."`、nvm、
 *   pnpm exec）启动，ppid 是 shell 而非 IDE。此时返回 null 而不是猜。
 * - **自报值可伪造**，与服务端既有约定一致（E8-S1）：仅用于统计，
 *   不构成任何鉴权/限流依据。
 * - Windows 用 `wmic`/`tasklist`，macOS/Linux 用 `ps`；命令缺失或超时
 *   （50ms 硬上限）都走 null 分支。
 */

/** 已知宿主：进程名（小写，去 .exe / .app 后缀）→ 规范 id。 */
const KNOWN_HOSTS: ReadonlyArray<{ match: RegExp; id: string }> = [
  { match: /^trae/, id: "trae" },
  { match: /^cursor/, id: "cursor" },
  { match: /^(claude|claude-code|claude code)/, id: "claude-code" },
  { match: /^(code|code-insiders|windsurf|vscodium)/, id: "vscode" },
  { match: /^windsurf/, id: "windsurf" },
  { match: /^(workbuddy|work buddy)/, id: "workbuddy" },
  { match: /^qoder/, id: "qoder" },
  { match: /^(opencode|open-code)/, id: "opencode" },
  { match: /^(lingma|tongyi)/, id: "lingma" },
  { match: /^(codex|codex-mcp)/, id: "codex" },
];

/**
 * 环境变量信号（**首选探测路径**，优先于进程表）。
 *
 * 为什么环境变量更好：
 * 1. **无权限要求**——`ps` 在部分企业环境/沙箱/杀软下被禁（本机实测 EPERM），
 *    环境变量是进程继承的，永远可读；
 * 2. **更精确**——IDE 会设置自己的私有变量组，比进程名可靠
 *    （进程名可能只是 `Electron`、`node`）；
 * 3. **零开销**——不需要 fork 子进程。
 *
 * ## ⚠ 信号必须按「前缀宽匹配」，不要写精确变量名
 *
 * 2026-12-01 教训：v1 用精确名（`WORKBUDDY_PID`）全部未命中——真实环境是
 * `WORKBUDDY_STARTUP_PID` / `WORKBUDDY_APP_NAME` / …共 31 个 `WORKBUDDY_*`。
 * 精确名是猜的，前缀匹配才是对的：新增变量也自动命中。
 *
 * 本机实测（macOS + WorkBuddy）可用信号：
 * ```
 * __CFBundleIdentifier = com.tencent.workbuddy.mac   ← 最可靠
 * WORKBUDDY_APP_NAME / WORKBUDDY_PRODUCT_NAME = WorkBuddy
 * WORKBUDDY_* 31 个 / CODEBUDDY_* 87 个
 * ```
 *
 * 顺序即优先级：越具体越前（Cursor fork 自 VSCode 会继承 `VSCODE_*`，必须先判）。
 */
const ENV_SIGNALS: ReadonlyArray<{ id: string; test: (env: NodeJS.ProcessEnv) => boolean }> = [
  // ── macOS：应用 bundle id 是最强信号（非 Electron 也能识别）──
  { id: "workbuddy", test: (e) => /workbuddy/i.test(e.__CFBundleIdentifier ?? "") },
  { id: "cursor", test: (e) => /cursor/i.test(e.__CFBundleIdentifier ?? "") },
  { id: "trae", test: (e) => /trae/i.test(e.__CFBundleIdentifier ?? "") },
  { id: "qoder", test: (e) => /qoder/i.test(e.__CFBundleIdentifier ?? "") },
  { id: "windsurf", test: (e) => /windsurf/i.test(e.__CFBundleIdentifier ?? "") },

  // ── 前缀宽匹配：宿主注入的整组变量，命中任意一个即成立 ──
  { id: "cursor", test: (e) => hasPrefix(e, /^CURSOR_/) || /cursor/i.test(e.TERM_PROGRAM ?? "") },
  { id: "trae", test: (e) => hasPrefix(e, /^TRAE_/) || /trae/i.test(e.TERM_PROGRAM ?? "") },
  { id: "workbuddy", test: (e) => hasPrefix(e, /^WORKBUDDY_/) || hasPrefix(e, /^CODEBUDDY_/) || /workbuddy/i.test(e.TERM_PROGRAM ?? "") },
  { id: "qoder", test: (e) => hasPrefix(e, /^QODER_/) || /qoder/i.test(e.TERM_PROGRAM ?? "") },
  { id: "opencode", test: (e) => hasPrefix(e, /^OPENCODE_/) || !!e.OPENCODE || /opencode/i.test(e.TERM_PROGRAM ?? "") },
  // Claude Code CLI（不是 IDE，但同样通过 stdio 拉起 MCP server）
  { id: "claude-code", test: (e) => !!e.CLAUDECODE || hasPrefix(e, /^CLAUDE_/) },
  { id: "codex", test: (e) => hasPrefix(e, /^CODEX_/) || /codex/i.test(e.TERM_PROGRAM ?? "") },
  { id: "windsurf", test: (e) => /windsurf/i.test(e.TERM_PROGRAM ?? "") },
  { id: "lingma", test: (e) => hasPrefix(e, /^(LINGMA_|TONGYI_)/) },
  // 通用 VSCode 系放最后（Cursor/Windsurf 等都继承它的变量）
  { id: "vscode", test: (e) => !!(e.VSCODE_PID || e.VSCODE_IPC_HOOK_CLI) || /^vscode$/i.test(e.TERM_PROGRAM ?? "") },
];

/** 环境变量里是否存在以给定前缀开头的键。 */
function hasPrefix(env: NodeJS.ProcessEnv, prefix: RegExp): boolean {
  for (const key of Object.keys(env)) {
    if (prefix.test(key)) return true;
  }
  return false;
}

/** 纯终端程序（TERM_PROGRAM 值）——命中说明用户在终端里直跑 CLI，不是 IDE 内建终端。 */
const PLAIN_TERMINALS =
  /^(apple_terminal|iterm|iterm\.app|hyper|wezterm|tabby|kitty|alacritty|rio|ghostty|konsole|gnome-terminal|windows ?terminal)$/i;

/** 从环境变量推断宿主。 */
export function detectHostFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  // 先看 IDE 私有信号（比 TERM_PROGRAM 更具体）
  for (const { id, test } of ENV_SIGNALS) {
    try {
      if (test(env)) return id;
    } catch {
      // 单个信号异常不影响其他
    }
  }

  // 再看纯终端：明确知道是终端（而非 IDE 内建终端）时标记 terminal
  const termProgram = env.TERM_PROGRAM ?? "";
  if (termProgram && PLAIN_TERMINALS.test(termProgram)) {
    return "terminal";
  }
  return null;
}

/** 打包/运行时包装器：命中说明「还没到宿主层」，需要继续向上找。 */
const WRAPPER = /^(node|npx|pnpm|yarn|npm|sh|bash|zsh|fish|cmd|powershell|pwsh|env|uv|python)/;

/**
 * 从父进程名推断宿主 id。命中包装器返回 "wrapper" 交给上层继续找。
 * 纯函数（可单测）：不触碰进程表。
 */
export function classifyHostProcess(comm: string | null | undefined): string | null {
  if (!comm) return null;
  // 归一化：去路径、去 .exe 后缀、转小写
  const base = comm
    .trim()
    .split(/[\\/]/)
    .pop()!
    .replace(/\.exe$/i, "")
    .toLowerCase();
  if (!base) return null;
  if (WRAPPER.test(base)) return "wrapper";
  for (const { match, id } of KNOWN_HOSTS) {
    if (match.test(base)) return id;
  }
  return null;
}

/** 读指定 pid 的命令名；失败/超时返回 null。 */
function readProcessComm(pid: number): string | null {
  try {
    if (process.platform === "win32") {
      // wmic 在新版 Windows 已弃用但仍普遍可用；tasklist 作为兜底。
      try {
        const out = execFileSync("wmic", ["process", "where", `ProcessId=${pid}`, "get", "Name", "/value"], {
          encoding: "utf8",
          timeout: 50,
          stdio: ["ignore", "pipe", "ignore"],
        });
        const m = out.match(/Name=([^\r\n]+)/);
        return m ? m[1].trim() : null;
      } catch {
        const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
          encoding: "utf8",
          timeout: 50,
          stdio: ["ignore", "pipe", "ignore"],
        });
        // "trae.exe","1234","Console",...
        const m = out.match(/^"([^"]+)"/);
        return m ? m[1] : null;
      }
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
      encoding: "utf8",
      timeout: 50,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** 父 pid（跨平台）。拿不到返回 null。 */
function parentPid(): number | null {
  // Node 的 process.ppid 在 win32/macOS/Linux 都可用。
  const ppid = process.ppid;
  return typeof ppid === "number" && ppid > 0 ? ppid : null;
}

/**
 * 探测宿主 id。**两级策略**：
 *
 * 1. **环境变量优先**（无权限要求、准确、零开销）——见 ENV_SIGNALS；
 * 2. 环境变量无信号时，回退父进程探测（最多向上 maxDepth 层，跳过包装器）。
 *
 * 返回 null 表示「无法确定」——读不到进程表、一直命中包装器、宿主不在已知表。
 * **不确定时不猜**（猜错会污染统计口径）。
 */
export function detectHost(maxDepth = 3): string | null {
  // 第 1 级：环境变量
  const fromEnv = detectHostFromEnv();
  if (fromEnv) return fromEnv;

  // 第 2 级：父进程链（沙箱/杀软可能禁 ps → 静默失败）
  let pid = parentPid();
  if (pid === null) return null;

  for (let depth = 0; depth < maxDepth; depth++) {
    const comm = readProcessComm(pid);
    if (!comm) return null;
    const cls = classifyHostProcess(comm);
    if (cls === null) return null; // 未知进程，不猜
    if (cls !== "wrapper") return cls; // 命中宿主

    // 是包装器：继续向上（Windows 无简便方式，放弃）
    if (process.platform === "win32") return null;
    try {
      const out = execFileSync("ps", ["-p", String(pid), "-o", "ppid="], {
        encoding: "utf8",
        timeout: 50,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const next = parseInt(out.trim(), 10);
      if (!Number.isFinite(next) || next <= 1) return null;
      pid = next;
    } catch {
      return null;
    }
  }
  return null;
}

/** 进程内缓存：宿主在进程生命周期内不会变，多次调用只探测一次。 */
let _cachedHost: string | null | undefined;

/**
 * 供 header 组装使用的宿主标识。首次调用探测并缓存。
 * 可通过 `MG_HOST` 环境变量显式覆盖（便于集成方主动声明 / 测试注入）。
 */
export function getHostId(): string | null {
  if (_cachedHost !== undefined) return _cachedHost;

  const explicit = process.env.MG_HOST?.trim();
  if (explicit) {
    // 只接受安全字符，避免把任意值塞进 header（防注入）
    _cachedHost = /^[a-z0-9._-]{1,32}$/i.test(explicit) ? explicit.toLowerCase() : null;
    return _cachedHost;
  }

  try {
    _cachedHost = detectHost();
  } catch {
    _cachedHost = null; // 兜底：探测异常绝不影响启动
  }
  return _cachedHost;
}

/** 仅测试用：清空缓存。 */
export function resetHostCache(): void {
  _cachedHost = undefined;
}
