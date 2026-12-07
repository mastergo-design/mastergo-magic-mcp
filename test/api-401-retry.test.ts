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
import { forceRefreshTokens } from "../src/auth/token-source";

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
    resolveCredential: (u) => {
      const cred = loadCredential(u);
      if (!cred) {
        // PAT 回落（resolveAccessToken 的 auto 语义简化版，够测试用）
        const pat = process.env.MG_MCP_TOKEN;
        return pat ? { token: pat, source: "pat" } : null;
      }
      return { token: cred.accessToken, source: "oauth_device" };
    },
    forceRefresh: (u) => forceRefreshTokens(u).then((r) => r?.accessToken ?? null),
    getBaseUrl: () => baseUrl,
    isCredentialExpired: (u) => {
      const cred = loadCredential(u);
      return !!cred && typeof cred.expiresAt === "number" && cred.expiresAt > 0 && cred.expiresAt <= Math.floor(Date.now() / 1000);
    },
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
