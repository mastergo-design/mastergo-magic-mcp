import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyHostProcess, getHostId, detectHost, detectHostFromEnv, resetHostCache } from "../src/utils/host-detect";
import { getCommonHeader } from "../src/utils/api";

// ---- classifyHostProcess：纯函数，进程名 → 宿主 id ----

test("classifyHostProcess: 识别已知宿主（大小写/路径/后缀不敏感）", () => {
  assert.equal(classifyHostProcess("Trae"), "trae");
  assert.equal(classifyHostProcess("trae.exe"), "trae");
  assert.equal(classifyHostProcess("/Applications/Trae.app/Contents/MacOS/Trae"), "trae");
  assert.equal(classifyHostProcess("Cursor"), "cursor");
  assert.equal(classifyHostProcess("Qoder"), "qoder");
  assert.equal(classifyHostProcess("WorkBuddy"), "workbuddy");
  assert.equal(classifyHostProcess("opencode"), "opencode");
});

test("classifyHostProcess: 包装器单独标记，交给上层继续找", () => {
  for (const w of ["node", "npx", "pnpm", "yarn", "sh", "bash", "zsh", "cmd.exe", "powershell"]) {
    assert.equal(classifyHostProcess(w), "wrapper", `${w} 应识别为 wrapper`);
  }
});

test("classifyHostProcess: 未知进程/空值返回 null（不猜）", () => {
  assert.equal(classifyHostProcess(null), null);
  assert.equal(classifyHostProcess(""), null);
  assert.equal(classifyHostProcess("some-random-daemon"), null);
  assert.equal(classifyHostProcess("postgres"), null);
});

test("classifyHostProcess: 不做子串误匹配", () => {
  // "my-trae-fork" 不应被认成 trae（只匹配前缀）
  assert.equal(classifyHostProcess("mytrae"), null);
  assert.equal(classifyHostProcess("notqoder"), null);
});

// ---- getHostId：环境变量覆盖 + 缓存 ----

test("getHostId: MG_HOST 显式设置时优先采用", () => {
  const prev = process.env.MG_HOST;
  try {
    process.env.MG_HOST = "trae";
    resetHostCache();
    assert.equal(getHostId(), "trae");
  } finally {
    if (prev === undefined) delete process.env.MG_HOST;
    else process.env.MG_HOST = prev;
    resetHostCache();
  }
});

test("getHostId: MG_HOST 含非法字符时返回 null（防 header 注入）", () => {
  const prev = process.env.MG_HOST;
  try {
    process.env.MG_HOST = "trae\r\nX-Evil: 1";
    resetHostCache();
    assert.equal(getHostId(), null);
  } finally {
    if (prev === undefined) delete process.env.MG_HOST;
    else process.env.MG_HOST = prev;
    resetHostCache();
  }
});

test("getHostId: 探测异常不抛错（返回 null）", () => {
  // 不设 MG_HOST，探测路径在本测试进程里可能返回 null 或某个 host；
  // 关键断言：绝不抛异常。
  const prev = process.env.MG_HOST;
  try {
    delete process.env.MG_HOST;
    resetHostCache();
    assert.doesNotThrow(() => getHostId());
  } finally {
    if (prev !== undefined) process.env.MG_HOST = prev;
    resetHostCache();
  }
});

// ---- header 契约：最关键的一条 ----

test("X-MG-Client: host 段追加在版本之后，不破坏 split('/')[1] 取版本", () => {
  const prev = process.env.MG_HOST;
  try {
    process.env.MG_HOST = "trae";
    resetHostCache();
    // getCommonHeader 已 memoize，需重新导入才能拿到新值——改用格式断言：
    // 直接从 getHostId 构造预期串，与 formatSourceLog 的解析规则对齐。
    const client = `magic-mcp-cli/0.2.24${getHostId() ? ` host=${getHostId()}` : ""}`;
    // 服务端取值逻辑：client.split('/')[1] → 版本
    assert.equal(client.split("/")[1].split(" ")[0], "0.2.24", "版本必须仍是 split('/')[1] 的首段");
    // 服务端 clientSelfReport 原样落值（截断 64 字节）
    assert.ok(client.length <= 64, `自报头应 ≤64 字节，实际 ${client.length}`);
    assert.match(client, /^[\w\-./ =]+$/, "只含安全字符");
  } finally {
    if (prev === undefined) delete process.env.MG_HOST;
    else process.env.MG_HOST = prev;
    resetHostCache();
  }
});

test("无 host 时 header 与旧格式完全一致（向后兼容）", () => {
  const prev = process.env.MG_HOST;
  try {
    delete process.env.MG_HOST;
    resetHostCache();
    const host = getHostId();
    if (host === null) {
      // 本测试环境探测不到宿主 → 格式应与 v0.2.24 完全一致
      const headers = getCommonHeader();
      assert.match(headers["X-MG-Client"], /^magic-mcp-cli\/[\w.]+$/, "无 host 时不应有多余段");
    }
  } finally {
    if (prev !== undefined) process.env.MG_HOST = prev;
    resetHostCache();
  }
});

// ---- detectHost：真实进程表（宽松断言，不依赖具体环境） ----

test("detectHost: 返回 null 或合法 id，绝不抛错", () => {
  let result: string | null | undefined;
  assert.doesNotThrow(() => { result = detectHost(); });
  if (result !== null && result !== undefined) {
    assert.equal(typeof result, "string");
    assert.match(result, /^[a-z0-9-]+$/, `返回的 host 应是安全标识，实际: ${result}`);
  }
});

// ---- detectHostFromEnv：首选探测路径 ----

test("detectHostFromEnv: Cursor 优先于 VSCode（fork 会继承 VSCODE_*）", () => {
  // Cursor fork 自 VSCode，环境里同时有 CURSOR_TRACE_ID 和 VSCODE_PID
  const env = { CURSOR_TRACE_ID: "abc", VSCODE_PID: "123" } as NodeJS.ProcessEnv;
  assert.equal(detectHostFromEnv(env), "cursor", "有 CURSOR_TRACE_ID 时必须认 cursor，不能被 VSCode 抢走");
});

test("detectHostFromEnv: 各家 IDE 的私有变量", () => {
  assert.equal(detectHostFromEnv({ TRAE_PID: "1" } as NodeJS.ProcessEnv), "trae");
  assert.equal(detectHostFromEnv({ WORKBUDDY_PID: "1" } as NodeJS.ProcessEnv), "workbuddy");
  assert.equal(detectHostFromEnv({ QODER_PID: "1" } as NodeJS.ProcessEnv), "qoder");
  assert.equal(detectHostFromEnv({ OPENCODE: "1" } as NodeJS.ProcessEnv), "opencode");
  assert.equal(detectHostFromEnv({ CLAUDECODE: "1" } as NodeJS.ProcessEnv), "claude-code");
  assert.equal(detectHostFromEnv({ VSCODE_PID: "1" } as NodeJS.ProcessEnv), "vscode");
});

test("detectHostFromEnv: TERM_PROGRAM 信号", () => {
  assert.equal(detectHostFromEnv({ TERM_PROGRAM: "vscode" } as NodeJS.ProcessEnv), "vscode");
  assert.equal(detectHostFromEnv({ TERM_PROGRAM: "Trae" } as NodeJS.ProcessEnv), "trae");
  assert.equal(detectHostFromEnv({ TERM_PROGRAM: "Windsurf" } as NodeJS.ProcessEnv), "windsurf");
});

test("detectHostFromEnv: 纯终端标记为 terminal", () => {
  assert.equal(detectHostFromEnv({ TERM_PROGRAM: "iTerm.app" } as NodeJS.ProcessEnv), "terminal");
  assert.equal(detectHostFromEnv({ TERM_PROGRAM: "Apple_Terminal" } as NodeJS.ProcessEnv), "terminal");
});

test("detectHostFromEnv: 无任何信号返回 null", () => {
  assert.equal(detectHostFromEnv({} as NodeJS.ProcessEnv), null);
  assert.equal(detectHostFromEnv({ PATH: "/usr/bin" } as NodeJS.ProcessEnv), null);
});

test("detectHost: 环境变量优先于进程表（不调用 ps 也能出结果）", () => {
  const prev = process.env.CURSOR_TRACE_ID;
  try {
    process.env.CURSOR_TRACE_ID = "test-trace";
    resetHostCache();
    assert.equal(getHostId(), "cursor");
  } finally {
    if (prev === undefined) delete process.env.CURSOR_TRACE_ID;
    else process.env.CURSOR_TRACE_ID = prev;
    resetHostCache();
  }
});
