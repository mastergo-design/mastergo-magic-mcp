import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  hostHash,
  saveCredential,
  deleteCredential,
  CLIENT_ID,
  CRED_SCHEMA_VERSION,
  type CredentialFile,
} from "../src/auth/credential-store";
import {
  authGateDecision,
  authGateErrorResult,
  logStartupAuthNotice,
  patMigrationHint,
  AUTH_GATE_ERROR_KIND,
} from "../src/auth/auth-gate";
import { BaseTool } from "../src/tools/base-tool";
import { z } from "zod";

// ---- 测试沙箱：HOME 指向临时目录，凭证读写不碰真实用户目录 ----

const ORIG_HOME = process.env.HOME;
const ORIG_ARGV = process.argv;
const ORIG_ENV: Record<string, string | undefined> = {
  MG_MCP_TOKEN: process.env.MG_MCP_TOKEN,
  MASTERGO_API_TOKEN: process.env.MASTERGO_API_TOKEN,
  MASTERGO_MCP_AUTH: process.env.MASTERGO_MCP_AUTH,
  MG_MCP_AUTH: process.env.MG_MCP_AUTH,
  API_BASE_URL: process.env.API_BASE_URL,
};

let sandboxHome = "";

beforeEach(() => {
  sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "mg-auth-gate-test-"));
  process.env.HOME = sandboxHome;
  delete process.env.MG_MCP_TOKEN;
  delete process.env.MASTERGO_API_TOKEN;
  delete process.env.MG_MCP_AUTH;
  delete process.env.MASTERGO_MCP_AUTH;
  delete process.env.API_BASE_URL;
  process.argv = ["node", "mastergo-magic-mcp"]; // 清掉 --token/--url 等 argv 残留
});

afterEach(() => {
  process.env.HOME = ORIG_HOME;
  process.argv = ORIG_ARGV;
  for (const [k, v] of Object.entries(ORIG_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(sandboxHome, { recursive: true, force: true });
});

const BASE = "https://mastergo.com";

function makeCred(overrides: Partial<CredentialFile> = {}): CredentialFile {
  const now = Math.floor(Date.now() / 1000);
  return {
    version: CRED_SCHEMA_VERSION,
    baseUrl: BASE,
    clientId: CLIENT_ID,
    accessToken: "mgd-at-gate-access",
    refreshToken: "mgd-rt-test-refresh",
    scopes: ["profile", "mcp:connect"],
    expiresAt: now + 3600,
    authSource: "oauth_device",
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

// ---- authGateDecision ----

test("gate: 未登录（无凭证无 PAT）→ 拦截 no_credential", () => {
  const d = authGateDecision();
  assert.equal(d.ok, false);
  if (!d.ok) {
    assert.equal(d.reason, "no_credential");
    assert.equal(d.baseUrl, BASE);
    assert.equal(d.authMode, "auto");
  }
});

test("gate: OAuth 凭证有效 → 放行 oauth_device", () => {
  saveCredential(BASE, makeCred());
  const d = authGateDecision();
  assert.ok(d.ok && d.sessionKey);
  assert.deepEqual(d, { ok: true, source: "oauth_device", baseUrl: BASE, authMode: "auto", sessionKey: d.sessionKey });
});

test("gate: 凭证过期 + 无 PAT（oauth 语义）→ recoverable_oauth（除续期无退路）", () => {
  const cred = makeCred({ expiresAt: Math.floor(Date.now() / 1000) - 10 });
  saveCredential(BASE, cred);
  const d = authGateDecision();
  assert.ok(d.ok && d.source === "recoverable_oauth", JSON.stringify(d));
});

test("gate: auto 下凭证过期且有 PAT，仍由 OAuth 续期", () => {
  process.env.MG_MCP_TOKEN = "pat-token";
  const cred = makeCred({ expiresAt: Math.floor(Date.now() / 1000) - 10 });
  saveCredential(BASE, cred);
  const d = authGateDecision();
  assert.equal(d.authMode, "auto");
  assert.ok(d.ok && d.source === "recoverable_oauth", JSON.stringify(d));
});

test("gate: 凭证过期 + oauth 严格模式即便配了 PAT → recoverable_oauth（PAT 不参与）", () => {
  process.env.MASTERGO_MCP_AUTH = "oauth";
  process.env.MG_MCP_TOKEN = "pat-token";
  const cred = makeCred({ expiresAt: Math.floor(Date.now() / 1000) - 10 });
  saveCredential(BASE, cred);
  const d = authGateDecision();
  assert.ok(d.ok && d.source === "recoverable_oauth", JSON.stringify(d));
});

test("gate: 无凭证但有 PAT env → 放行 pat", () => {
  process.env.MG_MCP_TOKEN = "pat-token";
  const d = authGateDecision();
  assert.ok(d.ok && d.source === "pat", JSON.stringify(d));
});

test("gate: PAT 模式无 PAT → 拦截 pat_missing", () => {
  process.env.MASTERGO_MCP_AUTH = "pat";
  const d = authGateDecision();
  assert.equal(d.ok, false);
  if (!d.ok) assert.equal(d.reason, "pat_missing");
});

test("gate: PAT 模式有 PAT → 放行 pat", () => {
  process.env.MASTERGO_MCP_AUTH = "pat";
  process.env.MG_MCP_TOKEN = "pat-token";
  const d = authGateDecision();
  assert.ok(d.ok && d.source === "pat", JSON.stringify(d));
});

test("gate: oauth 模式（别名 oauth_device）无凭证 → 拦截，不回落 PAT", () => {
  process.env.MASTERGO_MCP_AUTH = "oauth";
  process.env.MG_MCP_TOKEN = "pat-token";
  const d = authGateDecision();
  assert.equal(d.ok, false);
  if (!d.ok) assert.equal(d.reason, "no_credential");
});

test("gate: 凭证按 baseUrl 隔离——dev 未登录、prod 已登录时对 dev 拦截", () => {
  process.env.API_BASE_URL = "https://mg.example.com";
  saveCredential(BASE, makeCred()); // 存到 prod host
  const d = authGateDecision();
  assert.equal(d.ok, false, "dev 环境不应读到 prod 凭证");
  if (!d.ok) assert.equal(d.baseUrl, "https://mg.example.com");
});

// ---- authGateErrorResult ----

// 文案要按模式说人话：oauth 模式下提「也没有 PAT」是误导（那个模式本来就不看 PAT），
// 用户会以为「配个 PAT 就能用」，实际不会。
test("gate error: auto 未登录文案提「没配置 token」，oauth 严格模式不提 token", () => {
  delete process.env.MASTERGO_MCP_AUTH;
  const auto = JSON.parse((authGateErrorResult() as { content: Array<{ text: string }> }).content[0].text);
  assert.match(auto.message, /没有配置 token/, `auto 文案应提 token：${auto.message}`);
  assert.equal(auto.authMode, "auto");

  process.env.MASTERGO_MCP_AUTH = "oauth";
  const strict = JSON.parse((authGateErrorResult() as { content: Array<{ text: string }> }).content[0].text);
  assert.match(strict.message, /只用 OAuth 登录/, `oauth 文案应说明模式：${strict.message}`);
  assert.doesNotMatch(strict.message, /没有配置 token/, "oauth 模式不该让人去配 token");
  assert.equal(strict.authMode, "oauth_device");
});

test("gate error: no_credential 文案含 auth_required 与 --login 指引", () => {
  const r = authGateErrorResult();
  assert.ok(r);
  assert.equal(r.isError, true);
  const payload = JSON.parse(r.content[0].text);
  assert.equal(payload.error, AUTH_GATE_ERROR_KIND);
  assert.match(payload.fix, /--login/);
  assert.equal(payload.authMode, "auto");
  assert.equal(payload.baseUrl, BASE);
});

test("gate error: pat_missing 文案按 PAT 口径（不给 --login 当主修法）", () => {
  process.env.MASTERGO_MCP_AUTH = "pat";
  const r = authGateErrorResult();
  assert.ok(r);
  const payload = JSON.parse(r.content[0].text);
  assert.equal(payload.error, AUTH_GATE_ERROR_KIND);
  assert.equal(payload.authMode, "token");
  assert.doesNotMatch(r.content[0].text, /\bpat\b/i);
  assert.match(payload.fix, /MG_MCP_TOKEN|MASTERGO_API_TOKEN|--token/);
});

test("gate error: 已登录返回 null（放行）", () => {
  saveCredential(BASE, makeCred());
  assert.equal(authGateErrorResult(), null);
});

// ---- BaseTool 集成：闸门在 register 包装层，直调 execute 不受影响 ----

class DummyAuthedTool extends BaseTool {
  name = "dummyAuthed";
  description = "dummy";
  schema = z.object({});
  executed = 0;
  async execute() {
    this.executed += 1;
    return { content: [{ type: "text", text: "ran" }] };
  }
}

class DummyLocalTool extends DummyAuthedTool {
  name = "dummyLocal";
  protected requiresAuth(): boolean {
    return false;
  }
}

function makeServerStub() {
  const registered: Record<string, (args: unknown) => Promise<unknown>> = {};
  const server = {
    registerTool: (_name: string, _opts: unknown, cb: (args: unknown) => Promise<unknown>) => {
      registered[_name] = cb;
    },
  } as unknown as import("@modelcontextprotocol/sdk/server/mcp.js").McpServer;
  return { server, registered };
}

test("BaseTool: 未登录时调用被闸门拦截为 auth_required，execute 不执行", async () => {
  const tool = new DummyAuthedTool();
  const { server, registered } = makeServerStub();
  tool.register(server);
  const res = (await registered["dummyAuthed"]({})) as {
    isError: boolean;
    content: Array<{ text: string }>;
  };
  assert.equal(res.isError, true);
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.error, AUTH_GATE_ERROR_KIND);
  assert.equal(tool.executed, 0);
});

test("BaseTool: 已登录时正常放行 execute", async () => {
  saveCredential(BASE, makeCred());
  const tool = new DummyAuthedTool();
  const { server, registered } = makeServerStub();
  tool.register(server);
  const res = (await registered["dummyAuthed"]({})) as { content: Array<{ text: string }> };
  assert.equal(res.content[0].text, "ran");
  assert.equal(tool.executed, 1);
});

test("BaseTool: requiresAuth()=false 的本地工具未登录也放行", async () => {
  const tool = new DummyLocalTool();
  const { server, registered } = makeServerStub();
  tool.register(server);
  const res = (await registered["dummyLocal"]({})) as { content: Array<{ text: string }> };
  assert.equal(res.content[0].text, "ran");
  assert.equal(tool.executed, 1);
});

test("BaseTool: 未知参数守卫优先级高于鉴权闸门", async () => {
  const tool = new DummyAuthedTool();
  const { server, registered } = makeServerStub();
  tool.register(server);
  const res = (await registered["dummyAuthed"]({ bogus: 1 })) as {
    isError: boolean;
    content: Array<{ text: string }>;
  };
  assert.equal(res.isError, true);
  const payload = JSON.parse(res.content[0].text);
  assert.match(payload.error, /Unknown parameter/);
});

// ---- logStartupAuthNotice：stderr 输出且不碰 stdout ----

test("notice: 未登录时 stderr 打一行未登录提示（含 login 命令）", () => {
  const errLines: string[] = [];
  const origError = console.error;
  console.error = (...parts: unknown[]) => errLines.push(parts.join(" "));
  try {
    logStartupAuthNotice();
  } finally {
    console.error = origError;
  }
  assert.equal(errLines.length, 1);
  assert.match(errLines[0], /授权检查/);
  assert.match(errLines[0], /未登录/);
  assert.match(errLines[0], /--login/);
});

test("notice: 已登录时 stderr 打一行已就绪", () => {
  saveCredential(BASE, makeCred());
  const errLines: string[] = [];
  const origError = console.error;
  console.error = (...parts: unknown[]) => errLines.push(parts.join(" "));
  try {
    logStartupAuthNotice();
  } finally {
    console.error = origError;
  }
  assert.equal(errLines.length, 1);
  assert.match(errLines[0], /已就绪（OAuth/);
});

/** 捕获 logStartupAuthNotice 打到 stderr 的那一行。 */
function captureNotice(): string {
  const lines: string[] = [];
  const origError = console.error;
  console.error = (...parts: unknown[]) => lines.push(parts.join(" "));
  try {
    logStartupAuthNotice();
  } finally {
    console.error = origError;
  }
  assert.equal(lines.length, 1, `期望一行，实际 ${lines.length} 行`);
  return lines[0];
}

test("notice: auto 下过期且有 PAT，提示续期失败时重新登录", () => {
  process.env.MG_MCP_TOKEN = "pat-token";
  saveCredential(BASE, makeCred({ expiresAt: Math.floor(Date.now() / 1000) - 10 }));
  const line = captureNotice();
  assert.match(line, /已过期/);
  assert.match(line, /不会改用静态令牌/);
  assert.match(line, /--login/);
  assert.doesNotMatch(line, /改用你配置的 token/);
});

test("notice: 过期且无 PAT 时提示尝试续期", () => {
  saveCredential(BASE, makeCred({ expiresAt: Math.floor(Date.now() / 1000) - 10 }));
  const line = captureNotice();
  assert.match(line, /已过期/);
  assert.doesNotMatch(line, /改用你配置的 token/);
});

test("notice: 凭证有效时仍然是简洁的已就绪（不干扰正常用户）", () => {
  saveCredential(BASE, makeCred());
  const line = captureNotice();
  assert.match(line, /已就绪（OAuth/);
  assert.doesNotMatch(line, /已过期/);
});

test("notice: 非默认环境时提示带 --url", () => {
  process.env.API_BASE_URL = "https://mg.example.com";
  const errLines: string[] = [];
  const origError = console.error;
  console.error = (...parts: unknown[]) => errLines.push(parts.join(" "));
  try {
    logStartupAuthNotice();
  } finally {
    console.error = origError;
  }
  assert.match(errLines[0], /--url=https:\/\/mg\.example\.com/);
});

// ---- PAT → OAuth 迁移引导 ----

test("patMigrationHint: auto 模式推荐 --login 并说明 PAT 使用条件", () => {
  const hint = patMigrationHint(BASE);
  assert.match(hint, /--login/);
  assert.match(hint, /无需修改配置/);
  assert.match(hint, /仅在没有本地 OAuth 凭证时使用静态令牌/);
  assert.doesNotMatch(hint, /MASTERGO_MCP_AUTH=token/);
});

test("patMigrationHint: 强制 token 模式口径为先去掉 MASTERGO_MCP_AUTH=token", () => {
  const hint = patMigrationHint(BASE, "pat");
  assert.match(hint, /MASTERGO_MCP_AUTH=token/);
  assert.doesNotMatch(hint, /\bpat\b/i);
  assert.match(hint, /--login/);
});

test("notice: PAT 生效时 stderr 追加迁移引导（含 --login）", () => {
  process.env.MG_MCP_TOKEN = "pat-token";
  const errLines: string[] = [];
  const origError = console.error;
  console.error = (...parts: unknown[]) => errLines.push(parts.join(" "));
  try {
    logStartupAuthNotice();
  } finally {
    console.error = origError;
  }
  assert.equal(errLines.length, 1);
  assert.match(errLines[0], /已就绪（静态令牌/);
  assert.match(errLines[0], /--login/);
});

// 防止未使用导入告警（hostHash 后续用例可用）
void hostHash;
