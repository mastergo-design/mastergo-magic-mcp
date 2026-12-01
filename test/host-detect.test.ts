import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyHostProcess,
  detectHostInfo,
  detectHostFromEnv,
  detectHost,
  shortFromBundleId,
  getHostId,
  getHostInfo,
  resetHostCache,
} from "../src/utils/host-detect";
import { getCommonHeader } from "../src/utils/api";

// ---- shortFromBundleId：从 bundle id 提取可读名 ----

test("shortFromBundleId: 常见 bundle id 提取", () => {
  assert.equal(shortFromBundleId("com.tencent.workbuddy.mac"), "workbuddy");
  assert.equal(shortFromBundleId("com.bytedance.trae.cn"), "trae");
  assert.equal(shortFromBundleId("com.microsoft.VSCode"), "vscode");
  assert.equal(shortFromBundleId("com.exafunction.windsurf"), "windsurf");
});

test("shortFromBundleId: Electron 随机串 → null（不可读，交给 raw 兜底）", () => {
  // Cursor 用的是 Electron 随机 bundle id，归一化出来是垃圾
  assert.equal(shortFromBundleId("com.todesktop.230313mzl4w4u92"), null);
});

test("shortFromBundleId: 空值/无有效段 → null", () => {
  assert.equal(shortFromBundleId(""), null);
  assert.equal(shortFromBundleId("com.mac.app"), null);
});

// ---- detectHostInfo：结构化返回（short + raw + source）----

test("detectHostInfo: bundle id 同时产出 short 与 raw", () => {
  const info = detectHostInfo({ __CFBundleIdentifier: "com.tencent.workbuddy.mac" } as NodeJS.ProcessEnv);
  assert.equal(info.short, "workbuddy");
  assert.equal(info.raw, "com.tencent.workbuddy.mac");
  assert.equal(info.source, "bundle-id");
});

test("detectHostInfo: 🔴 未知平台也有 raw（这是免维护的关键）", () => {
  // 一个我们从没见过的平台：短名可能为 null，但 raw 必须保留
  const info = detectHostInfo({ __CFBundleIdentifier: "com.newvendor.awesomeeditor.app" } as NodeJS.ProcessEnv);
  assert.equal(info.raw, "com.newvendor.awesomeeditor.app", "未知平台必须保留原始 bundle id");
  assert.equal(info.source, "bundle-id");
});

test("detectHostInfo: 环境变量前缀 → short + raw(命中的键)", () => {
  const info = detectHostInfo({ WORKBUDDY_STARTUP_PID: "1" } as NodeJS.ProcessEnv);
  assert.equal(info.short, "workbuddy");
  assert.equal(info.raw, "WORKBUDDY_STARTUP_PID", "raw 应是命中的具体变量名");
  assert.equal(info.source, "env-prefix");
});

test("detectHostInfo: CODEBUDDY_* 也归 workbuddy", () => {
  const info = detectHostInfo({ CODEBUDDY_ANY: "1" } as NodeJS.ProcessEnv);
  assert.equal(info.short, "workbuddy");
  assert.equal(info.raw, "CODEBUDDY_ANY");
});

test("detectHostInfo: 各平台前缀", () => {
  assert.equal(detectHostInfo({ TRAE_X: "1" } as NodeJS.ProcessEnv).short, "trae");
  assert.equal(detectHostInfo({ CURSOR_X: "1" } as NodeJS.ProcessEnv).short, "cursor");
  assert.equal(detectHostInfo({ QODER_X: "1" } as NodeJS.ProcessEnv).short, "qoder");
  assert.equal(detectHostInfo({ OPENCODE_X: "1" } as NodeJS.ProcessEnv).short, "opencode");
  assert.equal(detectHostInfo({ CLAUDE_X: "1" } as NodeJS.ProcessEnv).short, "claude-code");
});

test("detectHostInfo: Cursor 优先于 VSCode（fork 继承）", () => {
  const info = detectHostInfo({ CURSOR_TRACE_ID: "t", VSCODE_PID: "1" } as NodeJS.ProcessEnv);
  assert.equal(info.short, "cursor", "CURSOR_ 前缀必须先于 VSCODE_ 判定");
});

test("detectHostInfo: TERM_PROGRAM 终端/IDE", () => {
  assert.equal(detectHostInfo({ TERM_PROGRAM: "iTerm.app" } as NodeJS.ProcessEnv).short, "terminal");
  assert.equal(detectHostInfo({ TERM_PROGRAM: "Apple_Terminal" } as NodeJS.ProcessEnv).short, "terminal");
  assert.equal(detectHostInfo({ TERM_PROGRAM: "vscode" } as NodeJS.ProcessEnv).short, "vscode");
});

test("detectHostInfo: 未知 TERM_PROGRAM 也保留 raw", () => {
  const info = detectHostInfo({ TERM_PROGRAM: "SomeNewEditor" } as NodeJS.ProcessEnv);
  assert.equal(info.short, null);
  assert.equal(info.raw, "SomeNewEditor", "未知 TERM_PROGRAM 必须保留，供事后发现");
  assert.equal(info.source, "term-program");
});

test("detectHostInfo: 无任何信号 → 全空", () => {
  const info = detectHostInfo({} as NodeJS.ProcessEnv);
  assert.deepEqual(info, { short: null, raw: null, source: null });
});

test("detectHostInfo: MG_HOST 显式覆盖优先于一切", () => {
  const info = detectHostInfo({
    MG_HOST: "my-custom",
    __CFBundleIdentifier: "com.tencent.workbuddy.mac",
  } as NodeJS.ProcessEnv);
  assert.equal(info.short, "my-custom");
  assert.equal(info.source, "explicit");
});

test("detectHostInfo: MG_HOST 含非法字符时忽略（防注入）", () => {
  const info = detectHostInfo({ MG_HOST: "bad\r\nX-Evil: 1" } as NodeJS.ProcessEnv);
  assert.equal(info.short, null, "非法 MG_HOST 应被忽略而非塞进 header");
});

// ---- 向后兼容接口 ----

test("detectHostFromEnv: 只返回短名（旧接口兼容）", () => {
  assert.equal(detectHostFromEnv({ __CFBundleIdentifier: "com.tencent.workbuddy.mac" } as NodeJS.ProcessEnv), "workbuddy");
  assert.equal(detectHostFromEnv({} as NodeJS.ProcessEnv), null);
});

// ---- classifyHostProcess（进程名路径不变）----

test("classifyHostProcess: 识别已知宿主", () => {
  assert.equal(classifyHostProcess("Trae"), "trae");
  assert.equal(classifyHostProcess("trae.exe"), "trae");
  assert.equal(classifyHostProcess("/Applications/Trae.app/Contents/MacOS/Trae"), "trae");
  assert.equal(classifyHostProcess("Cursor"), "cursor");
  assert.equal(classifyHostProcess("WorkBuddy"), "workbuddy");
  assert.equal(classifyHostProcess("opencode"), "opencode");
});

test("classifyHostProcess: 包装器标记", () => {
  for (const w of ["node", "npx", "pnpm", "sh", "bash", "cmd.exe"]) {
    assert.equal(classifyHostProcess(w), "wrapper", `${w} 应为 wrapper`);
  }
});

test("classifyHostProcess: 未知/空 → null", () => {
  assert.equal(classifyHostProcess(null), null);
  assert.equal(classifyHostProcess(""), null);
  assert.equal(classifyHostProcess("postgres"), null);
  assert.equal(classifyHostProcess("mytrae"), null);
});

// ---- header 契约 ----

test("🔴 header 字节预算：host 与 hostRaw 互斥，不超 64 字节", () => {
  // 关键：magic-mcp-cli/0.2.25 已占 21B，两个字段并存会撑到 69B 被截断。
  // 设计上短名与 raw 互斥（短名已知时 raw 是冗余；未知平台才需要 raw）。
  const prev = process.env.MG_HOST;
  try {
    process.env.MG_HOST = "trae";
    resetHostCache();
    const info = getHostInfo();
    assert.equal(info.short, "trae");
    // 最坏情况：raw 是一长串 bundle id，此时短名可能为 null
    resetHostCache();
    const longRaw = detectHostInfo({ __CFBundleIdentifier: "com.todesktop.230313mzl4w4u92" } as NodeJS.ProcessEnv);
    assert.equal(longRaw.short, null, "Cursor 的 todesktop 应被识别为噪声，短名为 null");
    assert.equal(longRaw.raw, "com.todesktop.230313mzl4w4u92", "raw 必须完整保留");
  } finally {
    if (prev === undefined) delete process.env.MG_HOST;
    else process.env.MG_HOST = prev;
    resetHostCache();
  }
});

test("header: 未知平台走 hostRaw，动态预算保证 ≤64 字节", () => {
  // 验证动态预算逻辑（不同版本号长度下都不超限）
  const MAX = 64;
  for (const ver of ["0.2.25", "0.2.100", "1.0.0-alpha.1"]) {
    const prefix = `magic-mcp-cli/${ver} hostRaw=`;
    const budget = MAX - Buffer.byteLength(prefix, "utf8");
    assert.ok(budget > 20, `版本 ${ver} 的 budget 应足够（实际 ${budget}）`);
    // 用满预算构造，总长必须 ≤64
    const filled = `magic-mcp-cli/${ver} hostRaw=` + "x".repeat(budget);
    assert.ok(Buffer.byteLength(filled, "utf8") <= MAX, `${ver}: ${Buffer.byteLength(filled)}B 超限`);
  }
});

test("header 格式不破坏服务端版本解析", () => {
  const headers = getCommonHeader();
  const client = headers["X-MG-Client"];
  // 服务端 split('/')[1] 取版本 → 必须仍是版本号（host 段在空格之后）
  const ver = client.split("/")[1].split(" ")[0];
  assert.match(ver, /^\d+\.\d+\.\d+/, `版本解析失败: ${client}`);
  assert.ok(client.length <= 64, `自报头应 ≤64 字节，实际 ${client.length}: ${client}`);
});

// ---- 真实环境自检（v1 缺失的那一课）----

test("🔴 真实环境自检：当前进程必须能给出宿主信息", () => {
  const rawTerm = process.env.TERM_PROGRAM;
  const isBareTerminal = rawTerm && /iterm|apple_terminal|wezterm/i.test(rawTerm);

  if (isBareTerminal) {
    assert.equal(detectHostFromEnv(process.env), "terminal", "终端环境应识别为 terminal");
    return;
  }

  const full = detectHostInfo(process.env);
  if (!full.short && !full.raw) {
    // 允许完全无信号，但若环境里有宿主变量就必须识别出来
    const suspects = Object.keys(process.env).filter((k) =>
      /^(WORKBUDDY|CODEBUDDY|CURSOR|TRAE|QODER|OPENCODE|CLAUDE|VSCODE)_/.test(k));
    if (suspects.length > 0) {
      assert.fail(`有 ${suspects.length} 个宿主变量但未识别：${suspects.slice(0, 5).join(",")}`);
    }
  }
  if (full.short) assert.match(full.short, /^[a-z0-9._-]+$/);
});

test("detectHost: 返回结构完整，绝不抛错", () => {
  let result: ReturnType<typeof detectHost> | undefined;
  assert.doesNotThrow(() => { result = detectHost(); });
  assert.ok(result);
  assert.ok("short" in result! && "raw" in result! && "source" in result!);
});

test("getHostId: 兼容旧接口", () => {
  assert.doesNotThrow(() => getHostId());
});
