/**
 * OAuth 凭证 401 单次重试（响应拦截器）。
 *
 * 场景：AT 过期但 RT 有效 → 第一个请求 401 → 拦截器强制续期（用 RT 换新票）
 * → 新 AT 重试 → 200。同机其它进程的在飞请求（单票语义下旧 AT 被立即打死）
 * 靠这条通道自愈。
 *
 * 只重试一次：AT 未过期却 401（权限/撤销）不重试；PAT 不重试；
 * 续期失败（RT 也死了）保持 401 原样抛出。
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import axios from "axios";

import { create401RetryHandler } from "../src/utils/api-401-retry";
import { loadCredential } from "../src/auth/credential-store";
import { forceRefreshTokens, isExpiredForRetry, wasRefreshed } from "../src/auth/token-source";

// ---- 测试沙箱 ----
const ORIG_HOME = process.env.HOME;
const ORIG_ENV: Record<string, string | undefined> = {
  MASTERGO_MCP_AUTH: process.env.MASTERGO_MCP_AUTH,
  MG_MCP_AUTH: process.env.MG_MCP_AUTH,
  MG_MCP_TOKEN: process.env.MG_MCP_TOKEN,
  API_BASE_URL: process.env.API_BASE_URL,
};
let sandboxHome = "";

beforeEach(() => {
  sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "mg-retry-test-"));
  process.env.HOME = sandboxHome;
  delete process.env.MASTERGO_MCP_AUTH;
  delete process.env.MG_MCP_AUTH;
  delete process.env.MG_MCP_TOKEN;
  delete process.env.API_BASE_URL;
});

afterEach(() => {
  process.env.HOME = ORIG_HOME;
  for (const [k, v] of Object.entries(ORIG_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(sandboxHome, { recursive: true, force: true });
});

interface RecordedRequest {
  auth: string | undefined;
  url: string;
}

/** 起 http server：按脚本依次返回 status，记录每请求的 X-MG-UserAccessToken。 */
function startScriptedServer(
  script: Array<{ status: number; body?: string }>,
  requests: RecordedRequest[]
): Promise<{ port: number; close: () => void }> {
  const server = http.createServer((req, res) => {
    // /refresh 是拦截器强制续期调的 RT 换票端点，独立返回新票
    if (req.url?.includes("/api/v1/oauth/device/token") && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          access_token: "mgd-at-refreshed-value",
          refresh_token: "mgd-rt-rotated-value",
          token_type: "Bearer",
          expires_in: 86400,
        }));
      });
      return;
    }
    requests.push({ auth: req.headers["x-mg-useraccesstoken"], url: req.url || "" });
    const step = script[Math.min(requests.length - 1, script.length - 1)];
    res.statusCode = step.status;
    res.setHeader("Content-Type", "application/json");
    res.end(step.body ?? "{}");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, close: () => server.close() });
    });
  });
}

function parseArgsUrl(argv: string[]): string | undefined {
  for (const a of argv) {
    if (a.startsWith("--url=")) return a.slice("--url=".length);
  }
  return undefined;
}

/**
 * 组装「真实依赖」的 401 处理器（与 api.ts 拦截器同款接线），
 * 但 /refresh 端点由本地 mock server 提供（脚本化响应）。
 */
function makeHandler(baseUrl: string) {
  return create401RetryHandler({
    wasRefreshed,
    resolveCredential: (u) => {
      const cred = loadCredential(u);
      if (!cred) {
        // PAT 回落（resolveAccessToken 的 auto 语义简化版，够测试用）
        const pat = process.env.MG_MCP_TOKEN;
        return pat ? { token: pat, source: "pat" } : null;
      }
      return { token: cred.accessToken, source: "oauth_device" };
    },
    forceRefresh: (u, sent) => forceRefreshTokens(u, sent).then((r) => r?.accessToken ?? null),
    getBaseUrl: () => baseUrl,
    isCredentialExpired: (u) => {
      const cred = loadCredential(u);
      return !!cred && isExpiredForRetry(cred);
    },
    // 与 api.ts 接线一致：PAT 401 附加迁移引导（error.mgAuthHint）
    patMigrationHint: (u) => `推荐运行 npx -y @mastergo/magic-mcp --login --url=${u} 升级为 OAuth 登录`,
  });
}

async function requestWithRetry(
  baseUrl: string,
  config: { url: string; method: "GET" }
): Promise<{ status: number }> {
  const handler = makeHandler(baseUrl);
  try {
    const resp = await axios.request({ ...config, baseURL: baseUrl, headers: { "X-MG-UserAccessToken": "mgd-at-stale-value" } });
    return { status: resp.status };
  } catch (e) {
    return await handler(e);
  }
}

// ---- 用例 ----

test("401 且 AT 过期：拦截器换票重试，第二次成功", async () => {
  const requests: RecordedRequest[] = [];
  const { port, close } = await startScriptedServer(
    [{ status: 401 }, { status: 200, body: '{"ok":true}' }],
    requests
  );
  try {
    const url = `http://127.0.0.1:${port}`;
    process.env.API_BASE_URL = url;
    process.argv = ["node", "mastergo-magic-mcp", `--url=${url}`];
    const now = Math.floor(Date.now() / 1000);
    saveCredential(url, makeCred({ baseUrl: url, expiresAt: now - 60 }));

    // mock RT 换票端点：/api/v1/oauth/device/token → 新 AT
    // forceRefreshTokens 调 refreshTokens(baseUrl, ...) → POST {url}/api/v1/oauth/device/token
    // 上面的 scripted server 只有两个脚本位……需要独立 server。
    // 简化：让同一个 server 对 /api/v1/oauth/device/token 返回新票 JSON。
    const resp = await requestWithRetry(url, { url: "/mcp/dsl", method: "GET" });
    assert.equal(resp.status, 200);
    assert.equal(requests.length, 2, "业务请求 2 次（401 + 重试），/refresh 不计入");
    assert.match(requests[0].auth ?? "", /^mgd-at-stale/, "第一次带旧 AT");
    assert.match(requests[requests.length - 1].auth ?? "", /^mgd-at-refreshed/, "重试带新 AT");
  } finally {
    close();
  }
});

test("旧请求收到 401 前已完成续期，只用本次轮换的新令牌重试一次", async () => {
  const requests: RecordedRequest[] = [];
  const { port, close } = await startScriptedServer([{ status: 401 }, { status: 200 }], requests);
  try {
    const url = `http://127.0.0.1:${port}`;
    saveCredential(url, makeCred({ baseUrl: url }));
    process.env.MG_MCP_TOKEN = "pat-test-only";
    const handler = makeHandler(url);
    const response = await axios.get(`${url}/mcp/dsl`, {
      headers: { "X-MG-UserAccessToken": "mgd-at-stale-value" },
      validateStatus: () => true,
    });
    assert.equal(response.status, 401);
    // 控制执行顺序，确保拦截器读到的已是新凭证。
    const fresh = await forceRefreshTokens(url);
    assert.ok(fresh);
    await handler({ config: response.config, response });
    assert.deepEqual(requests.map((r) => r.auth), ["mgd-at-stale-value", fresh.accessToken]);
  } finally {
    close();
  }
});

test("请求发出后换了账号，不用新账号重试旧请求", async () => {
  const requests: RecordedRequest[] = [];
  const { port, close } = await startScriptedServer([{ status: 401 }, { status: 200 }], requests);
  try {
    const url = `http://127.0.0.1:${port}`;
    saveCredential(url, makeCred({ baseUrl: url, accessToken: "other-account", expiresAt: Date.now() / 1000 + 3600 }));
    await assert.rejects(requestWithRetry(url, { url: "/mcp/dsl", method: "GET" }));
    assert.equal(await forceRefreshTokens(url, "mgd-at-stale-value"), null, "等待锁期间切换账号也不能重试");
    assert.equal(requests.length, 1);
  } finally {
    close();
  }
});

test("AT 未过期却 401：不重试（权限/撤销问题）", async () => {
  const requests: RecordedRequest[] = [];
  const { port, close } = await startScriptedServer([{ status: 401 }], requests);
  try {
    const url = `http://127.0.0.1:${port}`;
    process.env.API_BASE_URL = url;
    process.argv = ["node", "mastergo-magic-mcp", `--url=${url}`];
    const now = Math.floor(Date.now() / 1000);
    saveCredential(url, makeCred({ baseUrl: url, expiresAt: now + 3600 }));

    await assert.rejects(requestWithRetry(url, { url: "/mcp/dsl", method: "GET" }));
    assert.equal(requests.length, 1, "只发一次，不重试");
  } finally {
    close();
  }
});

test("PAT 模式 401：不重试（PAT 无续期链路）", async () => {
  const requests: RecordedRequest[] = [];
  const { port, close } = await startScriptedServer([{ status: 401 }], requests);
  try {
    const url = `http://127.0.0.1:${port}`;
    process.env.API_BASE_URL = url;
    process.argv = ["node", "mastergo-magic-mcp", `--url=${url}`];
    process.env.MG_MCP_TOKEN = "pat-only-token";
    process.env.MASTERGO_MCP_AUTH = "pat";

    await assert.rejects(requestWithRetry(url, { url: "/mcp/dsl", method: "GET" }));
    assert.equal(requests.length, 1);
  } finally {
    close();
  }
});

test("PAT 撞 401：不重试但 error.mgAuthHint 带迁移引导（auto 模式回落 PAT 也算）", async () => {
  const requests: RecordedRequest[] = [];
  const { port, close } = await startScriptedServer([{ status: 401 }], requests);
  try {
    const url = `http://127.0.0.1:${port}`;
    process.env.API_BASE_URL = url;
    process.argv = ["node", "mastergo-magic-mcp", `--url=${url}`];
    // 不设 MASTERGO_MCP_AUTH：auto 模式下无 OAuth 凭证回落 PAT——最大的迁移人群
    process.env.MG_MCP_TOKEN = "pat-fallback-token";

    let caught: unknown;
    try {
      await requestWithRetry(url, { url: "/mcp/dsl", method: "GET" });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, "PAT 401 必须抛错");
    assert.equal(requests.length, 1, "PAT 不重试");
    const hint = (caught as { mgAuthHint?: string }).mgAuthHint;
    assert.ok(typeof hint === "string" && hint.includes("--login"), `mgAuthHint 应含 --login：${hint}`);
    assert.match(hint!, /--url=http:\/\/127\.0\.0\.1:\d+/);
  } finally {
    close();
  }
});

test("OAuth 源 401 但未过期：抛错且不附加 mgAuthHint（权限问题不引导迁移）", async () => {
  const requests: RecordedRequest[] = [];
  const { port, close } = await startScriptedServer([{ status: 401 }], requests);
  try {
    const url = `http://127.0.0.1:${port}`;
    process.env.API_BASE_URL = url;
    process.argv = ["node", "mastergo-magic-mcp", `--url=${url}`];
    const now = Math.floor(Date.now() / 1000);
    saveCredential(url, makeCred({ baseUrl: url, expiresAt: now + 3600 }));

    let caught: unknown;
    try {
      await requestWithRetry(url, { url: "/mcp/dsl", method: "GET" });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, "401 必须抛错");
    assert.equal((caught as { mgAuthHint?: string }).mgAuthHint, undefined, "OAuth 源不附加迁移引导");
  } finally {
    close();
  }
});

test("并发 401：两个请求共享一次刷新，都用新票重试成功（不再误伤后到者）", async () => {
  const requests: RecordedRequest[] = [];
  // 每个 path 独立计数：第一次 401、第二次 200——避免两个并发请求交错时脚本位错配。
  const seen: Record<string, number> = {};
  const server = http.createServer((req, res) => {
    if (req.url?.includes("/api/v1/oauth/device/token") && req.method === "POST") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ access_token: "mgd-at-refreshed", refresh_token: "mgd-rt", token_type: "Bearer", expires_in: 86400 }));
      return;
    }
    const key = req.url || "";
    seen[key] = (seen[key] ?? 0) + 1;
    requests.push({ auth: req.headers["x-mg-useraccesstoken"], url: key });
    res.statusCode = seen[key] === 1 ? 401 : 200;
    res.setHeader("Content-Type", "application/json");
    res.end("{}");
  });
  const { port, close } = await new Promise<{ port: number; close: () => void }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ port: (server.address() as { port: number }).port, close: () => server.close() });
    });
  });
  try {
    const url = `http://127.0.0.1:${port}`;
    process.env.API_BASE_URL = url;
    process.argv = ["node", "mastergo-magic-mcp", `--url=${url}`];
    saveCredential(url, makeCred({ expiresAt: Math.floor(Date.now() / 1000) - 60 }));

    // 与 api.ts 同款接线，但 forceRefresh 换成可计数版本——验证并发只换一次票。
    let refreshCalls = 0;
    const handler = create401RetryHandler({
      wasRefreshed,
      resolveCredential: () => ({ token: "mgd-at-stale", source: "oauth_device" }),
      forceRefresh: () => { refreshCalls++; return forceRefreshTokens(url).then((r) => r?.accessToken ?? null); },
      getBaseUrl: () => url,
      isCredentialExpired: () => true,
    });

    const send = async (path: string) => {
      try {
        return await axios.request({ url: path, baseURL: url, headers: { "X-MG-UserAccessToken": "mgd-at-stale" } });
      } catch (e) {
        return await handler(e);
      }
    };
    const [r1, r2] = await Promise.all([send("/mcp/1"), send("/mcp/2")]);
    assert.equal(r1.status, 200, "请求1 重试成功");
    assert.equal(r2.status, 200, "请求2 也重试成功（旧实现会在此直接抛 401）");
    assert.equal(refreshCalls, 1, "并发只触发一次刷新");
    assert.equal(requests.length, 4, "两个业务请求各发两次（401 + 重试）");
  } finally {
    close();
  }
});

test("isExpiredForRetry: 30s skew 让临期票也触发重试，1h 外的票不触发", async () => {
  const { isExpiredForRetry } = await import("../src/auth/token-source");
  const { CRED_SCHEMA_VERSION, CLIENT_ID } = await import("../src/auth/credential-store");
  const now = Math.floor(Date.now() / 1000);
  const cred = (expiresAt: number) => ({
    version: CRED_SCHEMA_VERSION,
    baseUrl: "https://mg.example.com",
    clientId: CLIENT_ID,
    accessToken: "a",
    refreshToken: "r",
    scopes: [],
    expiresAt,
    authSource: "oauth_device" as const,
    updatedAt: new Date().toISOString(),
  });
  assert.equal(isExpiredForRetry(cred(now + 10)), true, "10s 后过期：视为临期，触发重试");
  assert.equal(isExpiredForRetry(cred(now - 5)), true, "已过期：触发重试");
  assert.equal(isExpiredForRetry(cred(now + 3600)), false, "1h 后过期：不触发");
});

// ---- helpers ----

function saveCredential(baseUrl: string, cred: Record<string, unknown>): void {
  // 通过 credential-store 走正规写入（原子写/锁与生产一致）
  // 直接 import 顶层 loadCredential 同源；这里用子进程不可行，改同进程：
  // credential-store 依赖 HOME —— 已在 beforeEach 设置。
  const { saveCredential: save } = require("../src/auth/credential-store") as {
    saveCredential: (baseUrl: string, cred: unknown) => void;
  };
  save(baseUrl, cred);
}

function makeCred(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    baseUrl: "https://mastergo.com",
    clientId: "mastergo-mcp-cli",
    accessToken: "mgd-at-stale-value",
    refreshToken: "mgd-rt-valid-for-mock",
    scopes: ["profile", "mcp:connect"],
    expiresAt: Math.floor(Date.now() / 1000) - 60,
    authSource: "oauth_device",
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

test("auto：续期被拒后，当前请求和后续请求都不切换到 PAT", async () => {
  const seen: string[] = [];
  let refreshCount = 0;
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && req.url === "/api/v1/oauth/device/token") {
      refreshCount++;
      res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" }));
      return;
    }
    seen.push(String(req.headers["x-mg-useraccesstoken"]));
    res.writeHead(401).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.API_BASE_URL = url;
    process.env.MG_MCP_TOKEN = "pat-test-only";
    const cred = makeCred({ baseUrl: url });
    saveCredential(url, cred);

    // 用真实请求头和响应拦截器，防止测试自行指定令牌而掩盖错误的来源选择。
    const { getCommonHeader } = await import("../src/utils/api");
    for (let i = 0; i < 2; i++) {
      await assert.rejects(
        axios.get(`${url}/mcp/dsl`, { headers: getCommonHeader(), timeout: 3000 }),
        (error: unknown) => axios.isAxiosError(error) && error.response?.status === 401
      );
    }
    assert.ok(refreshCount > 0, "必须实际尝试过续期");
    assert.deepEqual(seen, [cred.accessToken, cred.accessToken]);
  } finally {
    server.close();
  }
});

// ---- 竞态回归：resolveCredential 与 isCredentialExpired 两次读盘之间被其他进程续期落盘 ----
// （CI 双进程竞速实测：stdio-auth「双进程同时用过期凭证请求」偶发 unauthorized）
// 窗口：B 读到旧 AT（sent===cred.token）→ 磁盘被换成新 AT → isCredentialExpired=false
// → 旧实现直接 fail(loginHint) 误报；新实现复用同一次轮换的新令牌重试成功。
test("读盘竞态：两次读盘之间他进程已完成续期，复用新令牌重试而非误报 unauthorized", async () => {
  const requests: RecordedRequest[] = [];
  const { port, close } = await startScriptedServer([{ status: 401 }, { status: 200, body: '{}' }], requests);
  try {
    const url = `http://127.0.0.1:${port}`;
    process.env.API_BASE_URL = url;
    process.argv = ["node", "mastergo-magic-mcp", `--url=${url}`];
    const now = Math.floor(Date.now() / 1000);
    // 初始：过期旧票（B 发请求时携带，与请求头一致）
    saveCredential(url, makeCred({ baseUrl: url, expiresAt: now - 60 }));

    // 模拟「他进程续期落盘」夹在两次读盘之间：
    // resolveCredential 返回旧票 →（此刻磁盘换新）→ isCredentialExpired 读到新票（未过期）→ false
    let reloaded = false;
    const handler = create401RetryHandler({
      wasRefreshed: (base, prev, next) => prev === "mgd-at-stale-value" && next === "{{SECRET_nqyhcy4l}}",
      // 真实读盘：第一次读到旧票（sent 匹配），isCredentialExpired 触发换盘后第二次读到新票
      resolveCredential: () => {
        const cred = loadCredential(url);
        return cred ? { token: cred.accessToken, source: "oauth_device", sessionId: cred.sessionId } : null;
      },
      forceRefresh: () => { throw new Error("不应走续期：磁盘已换新"); },
      getBaseUrl: () => url,
      isCredentialExpired: () => {
        // 第二次读盘时模拟他进程已完成续期落盘
        reloaded = true;
        saveCredential(url, makeCred({ baseUrl: url, accessToken: "{{SECRET_nqyhcy4l}}", refreshToken: "mgd-rt", expiresAt: now + 3600 }));
        return false;
      },
    });

    const send = async () => {
      try {
        return await axios.request({ url: "/mcp/dsl", baseURL: url, headers: { "X-MG-UserAccessToken": "mgd-at-stale-value" } });
      } catch (e) {
        return await handler(e);
      }
    };
    const r = await send();
    assert.ok(reloaded, "isCredentialExpired 应被调用（模拟二次读盘）");
    assert.equal(r.status, 200, "复用他进程续期的新令牌重试成功（旧实现此处返回 unauthorized+authHint）");
    assert.equal(requests.length, 2, "业务请求 2 次（401 + 换新票重试）");
    assert.equal(requests[1].auth, "{{SECRET_nqyhcy4l}}", "重试携带新令牌");
  } finally {
    close();
  }
});
