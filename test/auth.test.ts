import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import {
  hostHash,
  loadCredential,
  saveCredential,
  deleteCredential,
  withCredentialLock,
  LockTimeoutError,
  CLIENT_ID,
  CRED_SCHEMA_VERSION,
  type CredentialFile,
} from "../src/auth/credential-store";
import {
  startDeviceFlow,
  pollForToken,
  refreshTokens,
  revokeGrant,
  dedupeScopes,
  grantedScopes,
  OAuthError,
  type Poster,
} from "../src/auth/device-flow";
import axios from "axios";
import { runInSession } from "../src/auth/tool-session";
import { scheduleSection } from "../src/utils/section-queue";
import { httpUtilInstance } from "../src/utils/api";
import { resolveAccessToken, resolveAuthMode, resolveBaseUrl } from "../src/auth/token-source";
import {
  LOGOUT_SUCCESS_TEXT,
  WRITE_NOT_AVAILABLE_TEXT,
  RELOGIN_HINT_TEXT,
  loginKeepText,
  CLI_SCOPES,
  resolveLoginScopes,
  downgradeScopes,
  runStatus,
} from "../src/auth/cli-commands";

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
  sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "mg-auth-test-"));
  process.env.HOME = sandboxHome;
  delete process.env.MG_MCP_TOKEN;
  delete process.env.MASTERGO_API_TOKEN;
  delete process.env.MG_MCP_AUTH;
  delete process.env.MASTERGO_MCP_AUTH;
  delete process.env.API_BASE_URL;
  process.argv = ["node", "mastergo-magic-mcp"]; // 清掉 --token 等 argv 残留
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
const SELF_HOSTED = "https://mg.example.com";

function makeCred(overrides: Partial<CredentialFile> = {}): CredentialFile {
  const now = Math.floor(Date.now() / 1000);
  return {
    version: CRED_SCHEMA_VERSION,
    baseUrl: BASE,
    clientId: CLIENT_ID,
    accessToken: "mgd-at-test-access",
    refreshToken: "mgd-rt-test-refresh",
    scopes: ["profile", "mcp:connect"],
    expiresAt: now + 3600,
    authSource: "oauth_device",
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

test("未配置地址时，工具与登录共用默认服务，读取数据时携带登录凭证", async () => {
  const cred = makeCred();
  saveCredential(BASE, cred);
  const original = axios.defaults.adapter;
  try {
    axios.defaults.adapter = async config => {
      assert.equal(config.url, BASE + "/mcp/dsl");
      assert.equal(config.headers.get("X-MG-UserAccessToken"), cred.accessToken);
      return { config, data: { nodes: [{ name: "卡片" }] }, headers: {}, status: 200, statusText: "OK" };
    };
    const result = await httpUtilInstance.getDsl("123", "1:2");
    assert.deepEqual(result.dsl, { nodes: [{ name: "卡片" }] });
  } finally {
    axios.defaults.adapter = original;
  }
});

test("环境变量优先于命令行，未配置时使用默认地址", () => {
  assert.equal(resolveBaseUrl(), BASE);
  process.argv.push("--url=" + SELF_HOSTED);
  assert.equal(resolveBaseUrl(), SELF_HOSTED);
  process.env.API_BASE_URL = BASE;
  assert.equal(resolveBaseUrl(), BASE);
});

// ---- credential-store ----

test("hostHash: 同 host 稳定、异 host 不同（多环境凭证隔离）", () => {
  assert.equal(hostHash(BASE), hostHash("https://mastergo.com/some/path"));
  assert.notEqual(hostHash(BASE), hostHash(SELF_HOSTED));
  assert.match(hostHash(BASE), /^[0-9a-f]{8}$/);
});

test("save/load: 原子写 + 读回一致；delete 后读不到", () => {
  const cred = makeCred();
  saveCredential(BASE, cred);
  const loaded = loadCredential(BASE);
  assert.ok(loaded);
  assert.equal(loaded.accessToken, cred.accessToken);
  assert.equal(loaded.scopes.join(" "), cred.scopes.join(" "));
  assert.equal(loaded.clientId, CLIENT_ID);
  // 0600 权限（POSIX）
  if (process.platform !== "win32") {
    const dir = fs.readdirSync(path.join(sandboxHome, ".config", "mastergo-mcp"));
    assert.ok(dir.some((f) => f.startsWith(`cred-${hostHash(BASE)}`)), "凭证文件按 hostHash 命名");
  }
  deleteCredential(BASE);
  assert.equal(loadCredential(BASE), null);
});

test("主文件损坏时回落 .bak 恢复", () => {
  const cred = makeCred({ accessToken: "mgd-at-from-bak" });
  saveCredential(BASE, cred);
  // 第二次保存后主文件是 v2，.bak 是 v1 —— 手动把主文件写坏
  saveCredential(BASE, makeCred({ accessToken: "mgd-at-from-main" }));
  const dir = path.join(sandboxHome, ".config", "mastergo-mcp");
  const credFile = path.join(dir, `cred-${hostHash(BASE)}.json`);
  fs.writeFileSync(credFile, "{ this is not json");
  const loaded = loadCredential(BASE);
  assert.ok(loaded);
  // .bak 保存的是「本次写入之前」的版本（from-bak），主文件损坏时用它恢复
  assert.equal(loaded.accessToken, "mgd-at-from-bak", "应从 .bak 恢复上一版");
});

test("宿主锁：串行执行 + 超时抛 LockTimeoutError", async () => {
  const order: string[] = [];
  await withCredentialLock(BASE, async () => {
    order.push("first-enter");
    await new Promise((r) => setTimeout(r, 50));
  });
  await withCredentialLock(BASE, () => {
    order.push("second-enter");
  });
  assert.deepEqual(order, ["first-enter", "second-enter"]);

  // 持锁不释放 → 短超时的第二次获取应超时；deferred 控制释放时机
  let releaseHeld!: () => void;
  const held = withCredentialLock(
    BASE,
    () => new Promise<void>((resolve) => { releaseHeld = resolve; }),
    { timeoutMs: 10_000 }
  );
  await assert.rejects(
    () => withCredentialLock(BASE, async () => 1, { timeoutMs: 200 }),
    LockTimeoutError
  );
  // 释放后可再获取
  releaseHeld();
  await held;
  await withCredentialLock(BASE, () => 42, { timeoutMs: 200 });
});

test("宿主锁：旧持有者释放时不能删除已接管的新锁", async () => {
  const lock = path.join(sandboxHome, ".config", "mastergo-mcp", `lock-${hostHash(BASE)}`);
  await withCredentialLock(BASE, () => {
    fs.renameSync(lock, lock + ".old");
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "new-owner"), "");
  });
  assert.deepEqual(fs.readdirSync(lock), ["new-owner"]);
});

test("宿主锁：无法确认归属的旧版锁文件保留并超时", async () => {
  const dir = path.join(sandboxHome, ".config", "mastergo-mcp");
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, `lock-${hostHash(BASE)}`);
  fs.writeFileSync(lock, "");
  await assert.rejects(() => withCredentialLock(BASE, () => 42, { timeoutMs: 50 }), LockTimeoutError);
  assert.ok(fs.statSync(lock).isFile());
  assert.deepEqual(fs.readdirSync(dir), [path.basename(lock)]);
});

// ---- token-source：凭证来源优先级 ----

test("resolveAuthMode: 默认 auto，非法值回退 auto", () => {
  assert.equal(resolveAuthMode(), "auto");
  process.env.MASTERGO_MCP_AUTH = "oauth_device";
  assert.equal(resolveAuthMode(), "oauth_device");
  process.env.MASTERGO_MCP_AUTH = "nonsense";
  assert.equal(resolveAuthMode(), "auto");
});

// 回归：文档口径是 MASTERGO_MCP_AUTH，曾实现误读 MG_MCP_AUTH，导致「按文档设的开关静默失效」。
// 这条用例必须压在「变量名真的生效」上，而不是只测 resolveAuthMode 的返回值。
test("开关变量名以 MASTERGO_MCP_AUTH 为准（回归：误读 MG_MCP_AUTH）", () => {
  saveCredential(BASE, makeCred());          // 本地有有效 OAuth 凭证
  process.env.MG_MCP_TOKEN = "mg_pat_present";

  // 文档口径 =pat：必须忽略凭证文件，只走 PAT
  process.env.MASTERGO_MCP_AUTH = "pat";
  assert.equal(resolveAccessToken(BASE)?.source, "pat", "MASTERGO_MCP_AUTH=pat 必须真的生效");
  delete process.env.MASTERGO_MCP_AUTH;

  // 文档口径 =oauth：必须用凭证文件，不得回落 PAT
  process.env.MASTERGO_MCP_AUTH = "oauth";
  assert.equal(resolveAccessToken(BASE)?.source, "oauth_device", "MASTERGO_MCP_AUTH=oauth 必须真的生效");
  delete process.env.MASTERGO_MCP_AUTH;

  // 用户侧别名 =token：与 =pat 完全等价（同义，内部归一化为 pat）
  process.env.MASTERGO_MCP_AUTH = "token";
  assert.equal(resolveAccessToken(BASE)?.source, "pat", "MASTERGO_MCP_AUTH=token 必须等价于 pat");
  delete process.env.MASTERGO_MCP_AUTH;

  // 兼容别名 MG_MCP_AUTH 仍可识别
  process.env.MG_MCP_AUTH = "pat";
  assert.equal(resolveAccessToken(BASE)?.source, "pat", "MG_MCP_AUTH 兼容别名应保留");
});

// =token 的大小写与空白也要容忍（用户手抄配置时容易多空格）
test("=token 别名：大小写/空白容忍，未知值仍回落 auto", () => {
  saveCredential(BASE, makeCred());
  process.env.MG_MCP_TOKEN = "mg_pat_present";
  for (const raw of ["token", "TOKEN", " Token "]) {
    process.env.MASTERGO_MCP_AUTH = raw;
    assert.equal(resolveAccessToken(BASE)?.source, "pat", `=token 变体 ${JSON.stringify(raw)} 应等价 pat`);
  }
  delete process.env.MASTERGO_MCP_AUTH;
});

test("=oauth：有凭证但已过期时仍返回（过期不等于无凭证）；无凭证才是 null", () => {
  process.env.MASTERGO_MCP_AUTH = "oauth";
  process.env.MG_MCP_TOKEN = "mg_pat_but_forbidden";
  // 先确认无凭证 → null（不回落 PAT）
  assert.equal(resolveAccessToken(BASE), null);
  // 有过期凭证 → 返回它（不再视为「无可用凭证」）
  saveCredential(BASE, makeCred({ expiresAt: Math.floor(Date.now() / 1000) - 10 }));
  const resolved = resolveAccessToken(BASE);
  assert.ok(resolved);
  assert.equal(resolved.source, "oauth_device");
  assert.equal(resolved.expired, true);
});

test("=oauth：无凭证时必须返回 null（不得回落 PAT）", () => {
  process.env.MASTERGO_MCP_AUTH = "oauth";
  process.env.MG_MCP_TOKEN = "mg_pat_but_forbidden";
  assert.equal(resolveAccessToken(BASE), null);
  // oauth_device 同义值行为一致
  process.env.MASTERGO_MCP_AUTH = "oauth_device";
  assert.equal(resolveAccessToken(BASE), null);
});

// 锁定产品定稿（2026-12-06）：auto 下凭证文件优先，显式 MG_MCP_TOKEN 不覆盖。
// 改成 env 优先会让 --login 被残留 env 静默盖掉（用户视角的「登录了没生效」）。
test("auto：凭证文件优先于 PAT（显式 env 不覆盖）", () => {
  saveCredential(BASE, makeCred());
  process.env.MG_MCP_TOKEN = "mg_pat_token";
  const resolved = resolveAccessToken(BASE);
  assert.ok(resolved);
  assert.equal(resolved.source, "oauth_device");
  assert.equal(resolved.token, "mgd-at-test-access");
});

// ⚠ 反向测试（2026-12-17 实拍后定稿）：过期票**必须**继续返回，不能改成 null。
//
// 曾经的实现是「过期 → 返回 null，让 PAT 兜底」，结果是冷启动首调用必失败一次：
// maybeProactiveRefresh 是 fire-and-forget，getCommonHeader 紧接着同步取票，
// 拿到 null → 请求不带鉴权头 → 服务端回业务错误 10016（HTTP 200，不是 401）
// → 401 拦截器的换票重试链被绕过 → 用户第一次调用看到报错。
//
// 现在：过期票照发 → 服务端 401 → 拦截器 forceRefresh → 新票重试成功。
// 本测试锁住「不许回退成 null / 不许改回 PAT 兜底」。
test("auto：凭证过期仍返回该凭证（expired=true），不回落 PAT、不返回 null", () => {
  saveCredential(BASE, makeCred({ expiresAt: Math.floor(Date.now() / 1000) - 10 }));
  process.env.MG_MCP_TOKEN = "mg_pat_token";
  const resolved = resolveAccessToken(BASE);
  assert.ok(resolved, "过期凭证必须仍然返回，否则冷启动首调用不带票、必然失败一次");
  assert.equal(resolved.source, "oauth_device", "不得回落到 PAT");
  assert.equal(resolved.token, "mgd-at-test-access", "必须是凭证里的过期票，不是 PAT");
  assert.equal(resolved.expired, true, "要标记 expired，供 --status 说明「正在等续期」");
});

test("auto：没有凭证时才回落 PAT（且不标 expired）", () => {
  process.env.MG_MCP_TOKEN = "mg_pat_token";
  const resolved = resolveAccessToken(BASE);
  assert.ok(resolved);
  assert.equal(resolved.source, "pat");
  assert.equal(resolved.token, "mg_pat_token");
  assert.notEqual(resolved.expired, true);
});

test("oauth：凭证过期也返回该凭证（不是 null）——让 401 重试链有机会换票", () => {
  process.env.MASTERGO_MCP_AUTH = "oauth";
  process.env.MG_MCP_TOKEN = "mg_pat_but_forbidden";
  saveCredential(BASE, makeCred({ expiresAt: Math.floor(Date.now() / 1000) - 10 }));
  const resolved = resolveAccessToken(BASE);
  assert.ok(resolved, "oauth 模式下过期票同样必须发出去，否则首调用必失败且无法自愈");
  assert.equal(resolved.source, "oauth_device");
  assert.equal(resolved.expired, true);
});

test("pat 模式：只有 PAT 生效（有凭证也不读）", () => {
  process.env.MASTERGO_MCP_AUTH = "pat";
  process.env.MG_MCP_TOKEN = "mg_pat_only";
  saveCredential(BASE, makeCred());
  const resolved = resolveAccessToken(BASE);
  assert.ok(resolved);
  assert.equal(resolved.source, "pat");
});

test("oauth_device 模式：无凭证返回 null（不回落 PAT）", () => {
  process.env.MASTERGO_MCP_AUTH = "oauth_device";
  process.env.MG_MCP_TOKEN = "mg_pat_ignored";
  assert.equal(resolveAccessToken(BASE), null);
});

test("argv --token 仍作为 PAT 兜底（既有优先级不变）", () => {
  process.argv = ["node", "mastergo-magic-mcp", "--token", "mg_argv_token"];
  const resolved = resolveAccessToken(BASE);
  assert.ok(resolved);
  assert.equal(resolved.token, "mg_argv_token");
});

// ---- device-flow：轮询状态机（只看 body error，不看 HTTP status）----

const okToken = {
  access_token: "mgd-at-new",
  refresh_token: "mgd-rt-new",
  token_type: "Bearer",
  expires_in: 86400,
};

function fakePoster(responses: Array<{ status: number; data: any }>): { poster: Poster; calls: () => number } {
  let i = 0;
  return {
    poster: async () => responses[Math.min(i++, responses.length - 1)],
    calls: () => i,
  };
}

test("startDeviceFlow: 六要素解析 + interval 缺省 5s", async () => {
  const { poster } = fakePoster([
    { status: 200, data: { device_code: "dc", user_code: "ABCD-EFGH", verification_uri: "u", verification_uri_complete: "uc", expires_in: 600 } },
  ]);
  const grant = await startDeviceFlow(BASE, CLIENT_ID, "profile", poster);
  assert.equal(grant.device_code, "dc");
  assert.equal(grant.interval, 5, "interval 缺省 5s");
});

test("startDeviceFlow: 服务端错误 body → OAuthError", async () => {
  const { poster } = fakePoster([{ status: 400, data: { error: "invalid_client", error_description: "x" } }]);
  await assert.rejects(() => startDeviceFlow(BASE, "bad", "profile", poster), OAuthError);
});

// runLogin 的 scope 降级分支靠 err.code === "invalid_scope" 分诊——这个契约
// 必须锁住：若服务端改成别的码名，降级会静默失效（用户看到原始报错，登不上）。
test("startDeviceFlow: 服务端拒绝 scope 时抛 OAuthError(code=invalid_scope)", async () => {
  const { poster } = fakePoster([
    { status: 400, data: { error: "invalid_scope", error_description: "scope is not allowed" } },
  ]);
  await assert.rejects(
    () => startDeviceFlow(BASE, CLIENT_ID, "profile mcp:write", poster),
    (e: unknown) => e instanceof OAuthError && e.code === "invalid_scope"
  );
});

test("authorization_pending（HTTP 400 包装）继续轮询直到成功", async () => {
  const { poster } = fakePoster([
    { status: 400, data: { error: "authorization_pending" } },
    { status: 400, data: { error: "authorization_pending" } },
    { status: 200, data: okToken },
  ]);
  const token = await pollForToken(BASE, CLIENT_ID, "dc", { intervalSeconds: 0.01, post: poster });
  assert.equal(token.access_token, "mgd-at-new");
});

test("slow_down 按节奏继续、access_denied/expired_token/invalid_grant 终态抛错", async () => {
  const slow = fakePoster([
    { status: 400, data: { error: "slow_down" } },
    { status: 200, data: okToken },
  ]);
  const t = await pollForToken(BASE, CLIENT_ID, "dc", { intervalSeconds: 0.01, post: slow.poster });
  assert.equal(t.access_token, "mgd-at-new");

  for (const [code, desc] of [
    ["access_denied", "用户拒绝了授权"],
    ["expired_token", ""],
    ["invalid_grant", ""],
  ] as const) {
    const f = fakePoster([{ status: 400, data: { error: code, error_description: desc } }]);
    await assert.rejects(
      () => pollForToken(BASE, CLIENT_ID, "dc", { intervalSeconds: 0.01, post: f.poster }),
      (err: unknown) => err instanceof OAuthError && err.code === code
    );
  }
});

test("refreshTokens: 成功轮换 / 失败抛 OAuthError", async () => {
  const ok = fakePoster([{ status: 200, data: okToken }]);
  const t = await refreshTokens(BASE, CLIENT_ID, "mgd-rt-old", ok.poster);
  assert.equal(t.refresh_token, "mgd-rt-new");

  const bad = fakePoster([{ status: 400, data: { error: "invalid_grant" } }]);
  await assert.rejects(() => refreshTokens(BASE, CLIENT_ID, "mgd-rt-old", bad.poster), OAuthError);
});

test("未返回授权范围时保留原值，有返回时按实际权限去重", () => {
  for (const scope of [undefined, null, "  "]) {
    assert.deepEqual(grantedScopes(scope, ["profile"]), ["profile"]);
  }
  assert.deepEqual(grantedScopes(" mcp:connect  profile mcp:connect ", []), ["mcp:connect", "profile"]);
});

test("revokeGrant: revoked:true 幂等成功 / 非 200 语义抛错（假撤销不允许）", async () => {
  const ok = fakePoster([{ status: 200, data: { revoked: true, scope: "client_wide" } }]);
  await revokeGrant(BASE, CLIENT_ID, "mgd-rt-x", ok.poster);
  await revokeGrant(BASE, CLIENT_ID, "mgd-rt-never-existed", ok.poster); // 幂等：不存在的 RT 也成功

  for (const response of [
    { status: 500, data: { error: "server_error" } },
    { status: 503, data: { revoked: true, scope: "client_wide" } },
    { status: 200, data: { revoked: false, scope: "client_wide" } },
    { status: 200, data: { revoked: true } },
    { status: 200, data: { revoked: true, scope: "token" } },
  ]) {
    const bad = fakePoster([response]);
    await assert.rejects(() => revokeGrant(BASE, CLIENT_ID, "mgd-rt-x", bad.poster), OAuthError);
  }
});

// ---- 文案红线（client_wide / 禁止自动重授权）----

test("文案红线：--logout 是 client_wide 语义，禁止「仅本设备」", () => {
  assert.ok(LOGOUT_SUCCESS_TEXT.includes("同一账号的其它设备"), LOGOUT_SUCCESS_TEXT);
  assert.ok(LOGOUT_SUCCESS_TEXT.includes("重新 --login"));
  assert.ok(!LOGOUT_SUCCESS_TEXT.includes("仅本设备"), "不得出现「仅本设备」");
});

test("一期写能力拒绝文案 + 401 提示语（禁自动重授权）", () => {
  assert.equal(WRITE_NOT_AVAILABLE_TEXT, "写权限将在后续版本开放，当前仅支持只读授权。");
  assert.ok(RELOGIN_HINT_TEXT.includes("重新 --login"));
  assert.ok(!RELOGIN_HINT_TEXT.includes("自动"), "401 提示不得包含自动重授权语义");
});

// 用户视角的「有效期」是授权关系（RT 滑动续期），不是 24h 的 access token。
// 曾经直白打印「access token 有效期至：<明天>」被误读成「授权一天就过期」，
// 这条红线防止文案退回去。
test("--login 成功后的 MCP 配置引导：免 token、凭证优先说明、非默认环境带 --url", async () => {
  // runLogin 需要 pollForToken 走网络；这里直接测导出的输出构造逻辑——
  // 把 printMcpConfigHint 提为可导出以便测试（不影响行为）。
  const { mcpConfigHint } = await import("../src/auth/cli-commands");

  const def = mcpConfigHint("https://mastergo.com");
  assert.ok(def.includes('"args": ["-y", "@mastergo/magic-mcp"]'), "默认环境不带 --url");
  assert.ok(!def.includes("--url="), `默认环境不应出现 --url: ${def}`);
  assert.ok(def.includes("无需任何 token"));
  assert.ok(def.includes("~/.config/mastergo-mcp"));
  assert.ok(def.includes("不要再填 MG_MCP_TOKEN"), "必须明确告知配置里不要再填 token");
  assert.ok(def.includes("无需重启"), "必须告知重新登录后无需重启客户端");

  const custom = mcpConfigHint("https://mg.example.com");
  assert.ok(custom.includes('"--url=https://mg.example.com"'), "非默认环境要带 --url");
});

// ---- scope 语义：union 只增不减 + 降级兜底 ----
// 背景：--login 原实现「沿用上次 scopes」，导致权限只能缩水不能升级
// （新增 mcp:write 后老用户重新登录仍是只读）。改为 union(已有, CLI_SCOPES)。

test("scope：首次登录 = CLI_SCOPES", () => {
  assert.deepEqual(resolveLoginScopes(undefined, undefined), dedupeScopes(CLI_SCOPES));
});

test("scope：union 只增不减——已有只读 + 新全集含写 → 得到并集", () => {
  const existing = ["profile", "mcp:connect"];
  const next = resolveLoginScopes(undefined, existing);
  assert.deepEqual(next, dedupeScopes([...existing, ...CLI_SCOPES]), "应为并集且去重排序");
  for (const x of existing) assert.ok(next.includes(x), `不得丢掉已有 scope: ${x}`);
});

test("scope：旧版 CLI 重新登录不会缩水（已有 write 被保留）", () => {
  // 模拟「某设备已通过新版拿到 mcp:write，用户回退到旧版 CLI 重新登录」
  const existing = ["profile", "mcp:connect", "mcp:write"];
  const next = resolveLoginScopes(undefined, existing);
  assert.ok(next.includes("mcp:write"), "关键：已获得的权限不得被覆盖掉");
  assert.ok(next.includes("mcp:connect"));
});

test("scope：--scope 显式指定优先于 union", () => {
  const explicit = ["profile"];
  assert.deepEqual(resolveLoginScopes(explicit, ["profile", "mcp:connect", "mcp:write"]), ["profile"]);
  assert.deepEqual(resolveLoginScopes(["profile", "mcp:connect"], undefined), ["profile", "mcp:connect"]);
});

test("scope：dedupeScopes 去重 + 排序 + 丢弃空串", () => {
  assert.deepEqual(dedupeScopes(["b", "a", "b", " ", ""]), ["a", "b"]);
  assert.deepEqual(dedupeScopes([" profile ", "profile"]), ["profile"]);
  assert.deepEqual(dedupeScopes([]), []);
});

test("scope 降级：服务端不支持新权限时回退到已有 + 只读最小集", () => {
  // 升级窗口期：CLI 已要 mcp:write，但服务端还没发版
  const attempted = ["mcp:connect", "mcp:write", "profile"];
  const existing = ["profile", "mcp:connect"];
  const fallback = downgradeScopes(attempted, existing, undefined);
  assert.ok(fallback, "应给出降级候选");
  assert.ok(!fallback!.includes("mcp:write"), "降级必须剔除服务端不认识的新权限");
  assert.ok(fallback!.includes("mcp:connect"), "必须保留能登录的最小集");
});

test("scope 降级：首次登录（无已有凭证）也降级到只读最小集", () => {
  const fallback = downgradeScopes(["mcp:connect", "mcp:write", "profile"], undefined, undefined);
  assert.ok(fallback);
  assert.ok(!fallback!.includes("mcp:write"));
  assert.deepEqual(fallback, ["mcp:connect", "profile"]);
});

test("scope 降级：显式 --scope 时不降级（用户意图明确）", () => {
  assert.equal(downgradeScopes(["mcp:write"], undefined, ["mcp:write"]), null);
});

test("scope 降级：无新权限可剔时不降级（避免无意义重试）", () => {
  const same = dedupeScopes(["profile", "mcp:connect"]);
  assert.equal(downgradeScopes(same, ["profile", "mcp:connect"], undefined), null, "回退集与尝试集相同则不该重试");
});

test("登录保持文案不得以 access token 有效期代表授权有效期", () => {
  const t = loginKeepText(30 * 86400);
  assert.ok(t.includes("持续使用"), "必须表达「使用即保持」");
  assert.ok(t.includes("30 天"), "必须给出真实的失效条件（来自服务端 refresh_token_expires_in）");
  assert.ok(!t.includes("有效期至"), "禁止出现绝对过期时间表述");
  assert.ok(!t.includes("24"), "登录保持说明里不得出现 24h（那是 access token 的事）");
});

// 「约 N 天」必须跟随服务端 refresh_token_expires_in，不得硬编码：
// 运维把 oauth.device.refresh_token_ttl 调成 90 天后，文案应说 90 天。
test("登录保持文案的天数来自服务端 TTL（动态，非硬编码）", () => {
  assert.match(loginKeepText(30 * 86400), /约 30 天/);
  assert.match(loginKeepText(90 * 86400), /约 90 天/, "90 天配置必须如实展示");
  assert.match(loginKeepText(365 * 86400), /约 365 天/);
  // 旧版本服务端缺省（0/undefined）→ 模糊表述，不得出现任何拍脑袋数字
  const fallback = loginKeepText(0);
  assert.ok(fallback.includes("长期不使用"), "缺省时用模糊表述");
  assert.ok(!/\d+ 天/.test(fallback), `缺省时不得出现具体天数: ${fallback}`);
  // 不足 2 天按模糊表述（避免「约 0 天」）
  assert.ok(!/\d+ 天/.test(loginKeepText(3600)), "超短 TTL 也走模糊表述");
});

// ---- --status 的「实际生效来源」与本地文件的对账 ----
//
// 在线校验与数据请求应选择相同来源，过期凭证仍优先于 PAT。

async function captureStatus(online: boolean): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    const code = await runStatus(online);
    return { code, out: lines.join("\n") };
  } finally {
    console.log = origLog;
  }
}

test("--status：无凭证时显式说「实际生效来源：无」并给指引", async () => {
  process.argv = ["node", "mastergo-magic-mcp", `--url=${BASE}`];
  const { code, out } = await captureStatus(false);
  assert.equal(code, 0);
  assert.match(out, /实际生效来源：无/, out);
  assert.match(out, /如需使用授权登录/);
  assert.match(out, /本地凭证：无/);
});

test("--status：仅有静态令牌时实际生效来源为 token（auto 模式）", async () => {
  process.env.MG_MCP_TOKEN = "pat-for-status-test";
  process.argv = ["node", "mastergo-magic-mcp", `--url=${BASE}`];
  const { code, out } = await captureStatus(false);
  assert.equal(code, 0);
  assert.match(out, /实际生效来源：token/);
});

test("--status：有效 OAuth 凭证时实际生效来源=oauth_device", async () => {
  saveCredential(BASE, makeCred());
  process.argv = ["node", "mastergo-magic-mcp", `--url=${BASE}`];
  const { code, out } = await captureStatus(false);
  assert.equal(code, 0);
  assert.match(out, /实际生效来源：oauth_device/);
});

test("--status：凭证过期 + 配了 PAT → 仍以 oauth_device 为准（过期票照发，不悄悄换 PAT）", async () => {
  const now = Math.floor(Date.now() / 1000);
  saveCredential(BASE, makeCred({ expiresAt: now - 3600 }));
  process.env.MG_MCP_TOKEN = "pat-after-expiry";

  process.argv = ["node", "mastergo-magic-mcp", `--url=${BASE}`];
  const { code, out } = await captureStatus(false);
  assert.equal(code, 0);
  assert.match(out, /当前已过期/, "本地凭证块仍要如实显示文件状态");
  assert.match(
    out,
    /实际生效来源：oauth_device（本地凭证已过期，正在等待自动续期/,
    "过期票照发：来源仍是 oauth_device，不是 PAT"
  );
  assert.doesNotMatch(out, /实际用的是配置的 token/, "不得暗示已经切到 PAT");
});

// 过期票照样发出去之后，--status 必须说清「正在等续期」，不能让人以为已经稳了。
test("--status：凭证过期且无 PAT → 来源=oauth_device 且标注「正在等待自动续期」", async () => {
  saveCredential(BASE, makeCred({ expiresAt: Math.floor(Date.now() / 1000) - 3600 }));
  process.argv = ["node", "mastergo-magic-mcp", `--url=${BASE}`];
  const { code, out } = await captureStatus(false);
  assert.equal(code, 0);
  assert.match(out, /实际生效来源：oauth_device（本地凭证已过期，正在等待自动续期。续期失败时不会改用静态令牌）/);
});

test("--status：AT 过期（无 PAT）时说明将尝试续期", async () => {
  const now = Math.floor(Date.now() / 1000);
  saveCredential(BASE, makeCred({ expiresAt: now - 3600 })); // AT 已过期
  process.argv = ["node", "mastergo-magic-mcp", `--url=${BASE}`];
  const { code, out } = await captureStatus(false);
  assert.equal(code, 0);
  assert.match(out, /access token 已到期，下次请求将尝试自动续期/, out);
  assert.match(out, /授权状态：已登录/, out);
  assert.ok(!/已失效（oauth_device）/.test(out.split("在线校验")[0]), "非 --online 模式不得出现「已失效」字样");
});

test("--status --online 失效文案带「无需重启」提示", async () => {
  // 用本地 http server 探 401
  const server = http.createServer((_req, res) => { res.statusCode = 401; res.end(); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const now = Math.floor(Date.now() / 1000);
    const url = `http://127.0.0.1:${port}`;
    // 凭证按 hostHash 隔离：必须存到与 --url 相同的 host 下才能被读到
    saveCredential(url, makeCred({ baseUrl: url, expiresAt: now + 3600 }));
    process.argv = ["node", "mastergo-magic-mcp", "--status", "--online", `--url=${url}`];
    const { code, out } = await captureStatus(true);
    assert.equal(code, 1);
    assert.match(out, /已失效（oauth_device）/);
    assert.match(out, /重新登录后无需重启 MCP 客户端/, out);
  } finally {
    server.close();
  }
});

test("--status：旧版静态令牌配置仍然生效，统一显示 token", async () => {
  saveCredential(BASE, makeCred());
  process.env.MASTERGO_MCP_AUTH = "pat";
  process.env.MG_MCP_TOKEN = "pat-forced";
  process.argv = ["node", "mastergo-magic-mcp", `--url=${BASE}`];
  const { code, out } = await captureStatus(false);
  assert.equal(code, 0);
  assert.match(out, /MASTERGO_MCP_AUTH：token/);
  assert.doesNotMatch(out, /\bpat\b/i);
  assert.match(out, /实际生效来源：token$/m, "pat 模式下即便凭证有效也只认 PAT");
});

test("--status：=token 原样回显用户设置（不折叠成 pat，否则用户以为没生效）", async () => {
  saveCredential(BASE, makeCred());
  process.env.MASTERGO_MCP_AUTH = "token";
  process.env.MG_MCP_TOKEN = "pat-forced";
  process.argv = ["node", "mastergo-magic-mcp", `--url=${BASE}`];
  const { code, out } = await captureStatus(false);
  assert.equal(code, 0);
  assert.match(out, /MASTERGO_MCP_AUTH：token/, "必须回显用户设的 token，而不是内部口径 pat");
  assert.match(out, /实际生效来源：token$/m);
});

test("--status：auto + 已配 PAT 且无凭证时标注「仅在没有本地 OAuth 凭证时使用」", async () => {
  process.env.MG_MCP_TOKEN = "pat-fallback";
  process.argv = ["node", "mastergo-magic-mcp", `--url=${BASE}`];
  const { code, out } = await captureStatus(false);
  assert.equal(code, 0);
  assert.match(out, /静态令牌（MG_MCP_TOKEN\/MASTERGO_API_TOKEN）：已配置（仅在没有本地 OAuth 凭证时使用）/);
  assert.match(out, /实际生效来源：token$/m, "无凭证时 PAT 就是生效来源");
});

test("--status：有过期凭证时说明续期失败也不会切换 PAT", async () => {
  process.env.MG_MCP_TOKEN = "pat-fallback";
  saveCredential(BASE, makeCred({ expiresAt: Math.floor(Date.now() / 1000) - 3600 }));
  process.argv = ["node", "mastergo-magic-mcp", `--url=${BASE}`];
  const { code, out } = await captureStatus(false);
  assert.equal(code, 0);
  assert.match(out, /续期失败时不会改用静态令牌/);
});

test("--status --online：过期时仍校验 OAuth 令牌，不触发续期或改用 PAT", async () => {
  const now = Math.floor(Date.now() / 1000);
  const seenAuth: string[] = [];
  const server = http.createServer((req, res) => {
    seenAuth.push(String(req.headers.authorization || ""));
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: 401, msg: "unauthorized" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const local = `http://127.0.0.1:${port}`;

  try {
    saveCredential(local, makeCred({ baseUrl: local, expiresAt: now - 3600 }));
    process.env.MG_MCP_TOKEN = "pat-after-expiry";
    process.argv = ["node", "mastergo-magic-mcp", `--url=${local}`];

    const { code, out } = await captureStatus(true);

    // 过期票照发之后，探活用的就是这张过期票——与真实会发出去的请求一致。
    assert.equal(seenAuth.length, 1);
    assert.match(seenAuth[0], /^Bearer mgd-at-test-access$/, "探活必须用会真正发出去的那张票");
    assert.equal(code, 1);
    assert.match(out, /实际生效来源：oauth_device（本地凭证已过期，正在等待自动续期/, out);
    assert.match(out, /在线校验：已失效（oauth_device）——当前访问令牌已过期，在线校验不执行续期/, out);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("--status --online：生效凭证有效时输出「有效（来源）」并 exit 0", async () => {
  const seenAuth: string[] = [];
  const server = http.createServer((req, res) => {
    seenAuth.push(String(req.headers.authorization || ""));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: 0, data: { id: 1 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const local = `http://127.0.0.1:${port}`;

  try {
    saveCredential(local, makeCred({ baseUrl: local, accessToken: "mgd-at-good" }));
    process.argv = ["node", "mastergo-magic-mcp", `--url=${local}`];

    const { code, out } = await captureStatus(true);

    assert.deepEqual(seenAuth, ["Bearer mgd-at-good"]);
    assert.equal(code, 0);
    assert.match(out, /实际生效来源：oauth_device/);
    assert.match(out, /在线校验：有效（oauth_device）/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("分区请求按文件限流，跨文件可推进，相同请求和缓存命中不重复排队", async t => {
  const active = new Map<string, number>();
  const starts: string[] = [];
  let peak = 0;
  let sameFilePeak = 0;
  t.mock.method(axios, "get", async (_url: string, { params }: { params: { fileId: string; sectionIndex: number } }) => {
    const id = params.fileId;
    starts.push(id);
    active.set(id, (active.get(id) ?? 0) + 1);
    peak = Math.max(peak, [...active.values()].reduce((a, b) => a + b, 0));
    sameFilePeak = Math.max(sameFilePeak, active.get(id)!);
    await new Promise(resolve => setImmediate(resolve));
    active.set(id, active.get(id)! - 1);
    return { data: { sectionIndex: params.sectionIndex } };
  });
  const read = (index: number) => httpUtilInstance.getDesignSections("file-a", "1:2", index);
  const batch = Array.from({ length: 26 }, (_, i) => read(i));
  const duplicate = read(25);
  const other = httpUtilInstance.getDesignSections("file-b", "1:2", 0);
  const third = httpUtilInstance.getDesignSections("file-c", "1:2", 0);
  const results = await Promise.all(batch);
  await Promise.all([other, third]);
  assert.equal(await duplicate, results[25]);
  assert.equal(await read(25), results[25]);
  assert.deepEqual(results.map(x => x.sectionIndex), batch.map((_, i) => i));
  assert.equal(starts.length, 28);
  assert.equal(peak, 3);
  assert.equal(sameFilePeak, 2);
  assert.deepEqual(starts.slice(0, 3), ["file-a", "file-a", "file-b"]);
});

test("只对明确的分区队列满重试一次，失败释放槽位且不缓存", async t => {
  let calls = 0;
  const full = { response: { status: 503, data: { code: "10015", reason: "Per-user Section concurrency queue full (active=3/3)" }, headers: { "retry-after": "0" } } };
  let error: unknown = full;
  t.mock.method(axios, "get", async () => {
    calls++;
    if (error) throw error;
    return { data: { sectionIndex: 1 } };
  });
  const read = () => httpUtilInstance.getDesignSections("file-failure", "1:2", 1);
  await assert.rejects(read(), e => e === full);
  assert.equal(calls, 2);
  for (const failure of [
    { response: { status: 503, data: { code: "10015", reason: "timeout breaker" } } },
    { response: { status: 403, data: full.response.data } },
    { response: { status: 503, data: { ...full.response.data, code: "500" } } },
    { response: { ...full.response, headers: { "retry-after": "180" } } },
  ]) {
    error = failure;
    const before = calls;
    await assert.rejects(read(), e => e === failure);
    assert.equal(calls, before + 1);
  }
  error = null;
  assert.equal((await read()).sectionIndex, 1);
});

test("分区队列隔离会话，满队列拒绝后能继续处理新请求", async () => {
  let unblock!: () => void;
  const barrier = new Promise<void>(resolve => { unblock = resolve; });
  await runInSession("first", async () => {
    const batch = Array.from({ length: 258 }, () => scheduleSection("file", () => barrier));
    try {
      await assert.rejects(scheduleSection("file", async () => 0), /分批请求/);
      await runInSession("second", async () => {
        assert.equal(await scheduleSection("file", async () => 1), 1);
      });
    } finally {
      unblock();
      await Promise.all(batch);
    }
    assert.equal(await scheduleSection("file", async () => 2), 2);
  });
});

test("分区排队和退避占用同一时间预算，只重试一次并合并重复请求", async t => {
  const timeouts: number[] = [];
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  t.mock.method(axios, "get", async (_url: string, { timeout }: { timeout: number }) => {
    timeouts.push(timeout);
    if (timeouts.length === 1) {
      now += 5000;
      throw { response: { status: 503, headers: { "retry-after": "0" }, data: { code: "10015", reason: "Section concurrency queue full" } } };
    }
    return { data: { sectionIndex: 2 } };
  });
  const read = () => httpUtilInstance.getDesignSections("retry", "1:3", 2);
  const [one, two] = await Promise.all([read(), read()]);
  assert.deepEqual(timeouts, [120000, 115000]);
  assert.equal(one, two);
});
