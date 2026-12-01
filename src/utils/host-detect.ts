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


/** 纯终端程序（TERM_PROGRAM 值）——命中说明用户在终端里直跑 CLI，不是 IDE 内建终端。 */
const PLAIN_TERMINALS =
  /^(apple_terminal|iterm|iterm\.app|hyper|wezterm|tabby|kitty|alacritty|rio|ghostty|konsole|gnome-terminal|windows ?terminal)$/i;

/**
 * 探测结果：**短名 + 原始值**双字段。
 *
 * 为什么两个都要：
 * - `short`：已知平台的可读短名（`vscode`/`trae`），便于服务端聚合统计；
 * - `raw`：原始标识（bundle id / 变量前缀），**未知平台靠它兜底**。
 *
 * 设计目标：**新增平台不需要发版**。客户端只负责「把看到的原始值报上去」，
 * 解释权在服务端——日志里出现新的 raw 值时，事后起短名即可。
 */
export interface HostInfo {
  /** 已知平台的短名；未识别时为 null（由 raw 承载信息）。 */
  short: string | null;
  /**
   * 原始标识，按可靠性排序取第一个可用：
   * `__CFBundleIdentifier`（macOS bundle id）> 命中的环境变量前缀 > `TERM_PROGRAM`。
   * 都没有时为 null。
   */
  raw: string | null;
  /** 信号来源，便于排查「为什么识别成这样」。 */
  source: "bundle-id" | "env-prefix" | "term-program" | "process" | "explicit" | null;
}

/** bundle id 里不含产品信息的通用段（用于提取可读名）。 */
const BUNDLE_STOP_SEGMENTS = /^(com|cn|org|net|app|mac|ios|desktop|osx|io|dev|ai|co)$/i;

/**
 * Electron 构建工具/打包器名——出现在 bundle id 里但**不是产品名**。
 *
 * 典型：Cursor 的 bundle id 是 `com.todesktop.230313mzl4w4u92`
 * （`todesktop` 是构建服务，后面是随机串），直接取段会得到 `todesktop` 这种
 * 无意义值，比 null 更糟——它会污染统计，且看起来像个真实平台名。
 */
const BUNDLE_NOISE_SEGMENTS = /^(todesktop|electron|tauri|nwjs|builder|packager|forge)$/i;

/**
 * 从 bundle id 提取可读短名。
 *
 * `com.tencent.workbuddy.mac` → `workbuddy`
 * `com.bytedance.trae.cn`    → `trae`
 * `com.todesktop.230313mzl4w4u92` → null（Cursor；todesktop 是构建器名，随机串不可读）
 */
export function shortFromBundleId(bundleId: string): string | null {
  if (!bundleId) return null;
  const segs = bundleId
    .split(".")
    .filter((s) => s && !BUNDLE_STOP_SEGMENTS.test(s) && !BUNDLE_NOISE_SEGMENTS.test(s));
  if (segs.length === 0) return null;
  // 从后往前找第一个「像名字」的段：≥3 字符、非数字开头、非长随机串
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i];
    if (seg.length >= 3 && !/^\d/.test(seg) && !/^[a-z0-9]{12,}$/i.test(seg)) {
      return seg.toLowerCase();
    }
  }
  return null;
}

/**
 * 环境变量前缀信号：命中即视为该宿主，同时把「命中的前缀」作为 raw。
 *
 * ⚠ 顺序即优先级。每个条目同时提供 short（已知短名）与 prefix（raw 兜底来源）。
 */
const PREFIX_SIGNALS: ReadonlyArray<{ prefix: RegExp; short: string }> = [
  // Cursor fork 自 VSCode（继承 VSCODE_*），必须先判
  { prefix: /^CURSOR_/, short: "cursor" },
  { prefix: /^TRAE_/, short: "trae" },
  // WorkBuddy 同时注入 WORKBUDDY_* 与 CODEBUDDY_*（后者 87 个）
  { prefix: /^WORKBUDDY_/, short: "workbuddy" },
  { prefix: /^CODEBUDDY_/, short: "workbuddy" },
  { prefix: /^QODER_/, short: "qoder" },
  { prefix: /^OPENCODE_/, short: "opencode" },
  { prefix: /^CLAUDE_/, short: "claude-code" },
  { prefix: /^CODEX_/, short: "codex" },
  { prefix: /^LINGMA_|^TONGYI_/, short: "lingma" },
];

/** 在环境变量里找第一个命中的前缀，返回 { short, matchedKey }。 */
function findPrefixSignal(env: NodeJS.ProcessEnv): { short: string; matchedKey: string } | null {
  // 一次遍历收集所有键，避免每个前缀都扫一遍
  const keys = Object.keys(env);
  for (const { prefix, short } of PREFIX_SIGNALS) {
    const hit = keys.find((k) => prefix.test(k));
    if (hit) return { short, matchedKey: hit };
  }
  return null;
}

/**
 * 探测宿主，返回结构化结果。**永不抛错**，任何一步失败都降级。
 *
 * 优先级（每级都同时产出 short + raw）：
 * 1. `MG_HOST` 显式覆盖（集成方主动声明 / 测试注入）
 * 2. `__CFBundleIdentifier`（macOS 应用标识，最可靠）
 * 3. 环境变量前缀（`WORKBUDDY_*` / `TRAE_*` …）
 * 4. `TERM_PROGRAM`（跨平台兜底）
 * 5. 父进程链（沙箱/杀软可能禁 ps → 静默失败）
 */
export function detectHostInfo(env: NodeJS.ProcessEnv = process.env): HostInfo {
  const empty: HostInfo = { short: null, raw: null, source: null };

  // 1. 显式覆盖
  const explicit = env.MG_HOST?.trim();
  if (explicit && /^[a-z0-9._-]{1,48}$/i.test(explicit)) {
    return { short: explicit.toLowerCase(), raw: explicit, source: "explicit" };
  }

  // 2. macOS bundle id（最可靠，且 raw 天然可读）
  const bundleId = env.__CFBundleIdentifier?.trim();
  if (bundleId) {
    return { short: shortFromBundleId(bundleId), raw: bundleId, source: "bundle-id" };
  }

  // 3. 环境变量前缀
  const prefixHit = findPrefixSignal(env);
  if (prefixHit) {
    return { short: prefixHit.short, raw: prefixHit.matchedKey, source: "env-prefix" };
  }

  // 4. TERM_PROGRAM（终端 or IDE 内建终端）
  const termProgram = env.TERM_PROGRAM?.trim();
  if (termProgram) {
    const lower = termProgram.toLowerCase();
    if (PLAIN_TERMINALS.test(termProgram)) {
      return { short: "terminal", raw: termProgram, source: "term-program" };
    }
    // IDE 的 TERM_PROGRAM（如 vscode / Trae）：短名走已知表，raw 保留原始值
    if (/^vscode$/i.test(termProgram)) {
      return { short: "vscode", raw: termProgram, source: "term-program" };
    }
    if (/windsurf/i.test(termProgram)) return { short: "windsurf", raw: termProgram, source: "term-program" };
    if (/cursor/i.test(termProgram)) return { short: "cursor", raw: termProgram, source: "term-program" };
    if (/trae/i.test(termProgram)) return { short: "trae", raw: termProgram, source: "term-program" };
    if (/qoder/i.test(termProgram)) return { short: "qoder", raw: termProgram, source: "term-program" };
    // 未知 TERM_PROGRAM：短名留空，raw 兜底（新平台靠这个被发现）
    return { short: null, raw: termProgram, source: "term-program" };
  }

  return empty;
}

/** 从环境变量推断宿主 id（兼容旧接口：只返回短名）。 */
export function detectHostFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  return detectHostInfo(env).short;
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
 * 探测宿主（结构化）。**两级策略**：
 *
 * 1. **环境变量优先**（无权限要求、准确、零开销）——见 detectHostInfo；
 * 2. 环境变量无信号时，回退父进程探测（最多向上 maxDepth 层，跳过包装器）。
 *
 * 返回 `{short, raw, source}`；全空表示「无法确定」——读不到进程表、
 * 一直命中包装器、宿主不在已知表。**不确定时不猜**（猜错会污染统计口径）。
 */
export function detectHost(maxDepth = 3): HostInfo {
  // 第 1 级：环境变量
  const fromEnv = detectHostInfo();
  if (fromEnv.short || fromEnv.raw) return fromEnv;

  // 第 2 级：父进程链（沙箱/杀软可能禁 ps → 静默失败）
  const pid0 = parentPid();
  if (pid0 === null) return { short: null, raw: null, source: null };

  let pid = pid0;
  for (let depth = 0; depth < maxDepth; depth++) {
    const comm = readProcessComm(pid);
    if (!comm) return { short: null, raw: null, source: null };
    const cls = classifyHostProcess(comm);
    if (cls === null) {
      // 未知进程名：短名留空，但把进程名作为 raw 上报（新宿主靠这个被发现）
      return { short: null, raw: comm.trim().split(/[\\/]/).pop() ?? null, source: "process" };
    }
    if (cls !== "wrapper") {
      return { short: cls, raw: comm.trim().split(/[\\/]/).pop() ?? null, source: "process" };
    }

    // 是包装器：继续向上（Windows 无简便方式，放弃）
    if (process.platform === "win32") return { short: null, raw: null, source: null };
    try {
      const out = execFileSync("ps", ["-p", String(pid), "-o", "ppid="], {
        encoding: "utf8",
        timeout: 50,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const next = parseInt(out.trim(), 10);
      if (!Number.isFinite(next) || next <= 1) return { short: null, raw: null, source: null };
      pid = next;
    } catch {
      return { short: null, raw: null, source: null };
    }
  }
  return { short: null, raw: null, source: null };
}

/** 进程内缓存：宿主在进程生命周期内不会变，多次调用只探测一次。 */
let _cachedInfo: HostInfo | undefined;

/**
 * 供 header 组装使用的宿主信息。首次调用探测并缓存。
 *
 * 可通过 `MG_HOST` 环境变量显式覆盖（便于集成方主动声明 / 测试注入）。
 */
export function getHostInfo(): HostInfo {
  if (_cachedInfo !== undefined) return _cachedInfo;
  try {
    _cachedInfo = detectHost();
  } catch {
    // 兜底：探测异常绝不影响启动
    _cachedInfo = { short: null, raw: null, source: null };
  }
  return _cachedInfo;
}

/** 兼容旧接口：只要短名。 */
export function getHostId(): string | null {
  return getHostInfo().short;
}

/** 仅测试用：清空缓存。 */
export function resetHostCache(): void {
  _cachedInfo = undefined;
}
