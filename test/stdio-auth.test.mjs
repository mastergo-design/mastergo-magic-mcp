// 启动真实 stdio 子进程。登录、数据与续期均使用本地模拟服务和隔离的用户目录。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entry = resolve(".test/stdio-auth-server.cjs");
await build({
  entryPoints: ["src/index.ts"], outfile: entry, bundle: true, platform: "node",
  format: "cjs", loader: { ".md": "text" },
});

function signal() {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  return { ready, release };
}

async function setup(t, data) {
  const home = mkdtempSync(join(tmpdir(), "magic-stdio-"));
  const env = { HOME: home, USERPROFILE: home, MG_MCP_TOKEN: "static", MASTERGO_MCP_DISCOVERY: "off" };
  const clients = [];
  const state = { login: 0, expired: false, refreshes: 0, requests: [] };
  const server = createServer(async (req, res) => {
    function reply(body, status = 200) {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    }
    if (req.url === "/api/v1/oauth/device/code") {
      return reply({ device_code: "test", user_code: "test", verification_uri_complete: url });
    }
    if (req.url === "/api/v1/oauth/device/revoke") return reply({ revoked: true, scope: "client_wide" }, state.revokeStatus);
    if (req.url === "/api/v1/oauth/device/token") {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (new URLSearchParams(body).get("grant_type") === "refresh_token") {
        state.refreshes++;
        if (state.beforeRefresh) await state.beforeRefresh();
        if (state.unavailable) return reply({}, 503);
        if (state.reject) return reply({ error: "invalid_grant" }, 400);
        return reply({ access_token: "renewed", refresh_token: "next", scope: state.refreshScope, expires_in: 3600 });
      }
      const id = ++state.login;
      return reply({ access_token: "login-" + id, refresh_token: "refresh-" + id, scope: state.loginScope, expires_in: state.expired ? -1 : (state.lifetime ?? 3600) });
    }
    const token = req.headers["x-mg-useraccesstoken"];
    state.requests.push(token);
    await data(token, reply, state);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const args = [entry, "--url=" + url];
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await Promise.all(clients.map(c => c.close()));
    rmSync(home, { recursive: true, force: true });
  });
  const cli = flag => promisify(execFile)(process.execPath, [...args, flag], { env, timeout: 5000 });
  async function connect(...flags) {
    const client = new Client({ name: "test", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [...args, ...flags], env, stderr: "ignore" }));
    return client;
  }
  async function start() {
    const client = await connect();
    return async (layerId = "1:2", name = "mcp__getDsl") => {
      const result = await client.callTool({ name, arguments: { fileId: "123456789012345", layerId } });
      const body = JSON.parse(result.content[0].text);
      return result.isError ? body : body.dsl.nodes[0].name;
    };
  }
  return { state, cli, start, connect, url };
}

const respond = (name, reply) => reply({ nodes: [{ name }] });

test("切图和图层截图工具不再注册，旧工具名不能触发请求", async t => {
  const { connect, state } = await setup(t, respond);
  for (const prefix of ["mcp__", ""]) {
    const client = prefix ? await connect() : await connect("--no-prefix");
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === prefix + "extractSvg"));
    for (const name of ["getExportList", "downloadExportAssets", "renderLayers"]) {
      assert.ok(!tools.some(tool => tool.name.endsWith(name)), name);
      assert.ok(!client.getInstructions().includes(name), name);
      const result = await client.callTool({ name: prefix + name, arguments: {} });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Tool .* not found/);
    }
  }
  assert.deepEqual(state.requests, []);
});

test("服务端仍下发切图时，分区列表只引导按图层还原", async t => {
  const { connect } = await setup(t, (_, reply) => reply({
    sections: [{ id: "1:3", name: "图标", structureSiblingCount: 2 }],
    totalSections: 1,
    slices: [{ layerId: "1:3", layerName: "图标" }],
    sliceTotal: 1,
    sliceScope: "layer",
    slicePageDocFallback: false,
    nextAction: "SLICES: render each listed node as ONE whole image block",
  }));
  const client = await connect();
  const result = await client.callTool({
    name: "mcp__getDesignSections", arguments: { fileId: "123456789012345", layerId: "1:2" },
  });
  const body = JSON.parse(result.content[0].text);
  assert.deepEqual(Object.keys(body).filter(key => key.startsWith("slice")), []);
  assert.equal(body.sections[0].name, "图标");
  assert.doesNotMatch(body.nextAction, /SLICES:/);
  assert.match(body.nextAction, /sectionIndex=0/);
  assert.match(body.nextAction, /structureSiblingCount/);
});

test("登录和状态显示实际权限及到期时间，注销未确认时仍可重试", async t => {
  const { state, cli } = await setup(t, respond);
  state.lifetime = 120;
  state.loginScope = "  mcp:connect   mcp:connect ";
  const login = await cli("--login");
  assert.match(login.stdout, /授权完成。scopes: mcp:connect$/m);
  assert.doesNotMatch(login.stdout, /24 小时/);
  state.revokeStatus = 503;
  await assert.rejects(cli("--logout"), { code: 1 });
  const status = await cli("--status");
  assert.match(status.stdout, /scopes：mcp:connect$/m);
  assert.match(status.stdout, /访问令牌到期时间：.+/);
  assert.doesNotMatch(status.stdout, /24h/);
  state.revokeStatus = 200;
  await cli("--logout");
  assert.match((await cli("--status")).stdout, /本地凭证：无/);
});

test("同一图层从静态令牌切到登录、重新登录再注销，缓存随会话隔离", async t => {
  const { start, cli, state } = await setup(t, respond);
  const read = await start();
  assert.equal(await read(), "static");
  await cli("--login");
  assert.equal(await read(), "login-1");
  assert.equal(await read(), "login-1");
  await cli("--login");
  assert.equal(await read(), "login-2");
  await cli("--logout");
  assert.equal(await read(), "static");
  assert.deepEqual(state.requests, ["static", "login-1", "login-2", "static"]);
});

test("切换账号后不复用旧请求，迟到的响应也不能覆盖新缓存", { timeout: 15000 }, async t => {
  const started = signal(), finish = signal();
  const { start, cli, state } = await setup(t, async (token, reply) => {
    if (token === "login-1") {
      started.release();
      await finish.ready;
    }
    respond(token, reply);
  });
  await cli("--login");
  const read = await start();
  const old = read();
  await started.ready;
  await cli("--login");
  try { assert.equal(await read(), "login-2"); } finally { finish.release(); }
  await old;
  assert.equal(await read(), "login-2");
  assert.deepEqual(state.requests, ["login-1", "login-2"]);
});

test("双进程同时用过期凭证请求，续期一次且两次首调用都成功", { timeout: 15000 }, async t => {
  const both = signal();
  const { start, cli, state } = await setup(t, async (token, reply, s) => {
    if (token === "renewed") return respond(token, reply);
    if (s.requests.length === 2) both.release();
    await both.ready;
    reply({ error: "unauthorized" }, 401);
  });
  state.expired = true;
  state.beforeRefresh = () => both.ready;
  state.refreshScope = "mcp:connect";
  await cli("--login");
  assert.match((await cli("--status")).stdout, /scopes：mcp:connect profile$/m);
  const clients = await Promise.all([start(), start()]);
  assert.deepEqual(await Promise.all(clients.map(read => read())), ["renewed", "renewed"]);
  assert.equal(state.refreshes, 1);
  assert.match((await cli("--status")).stdout, /scopes：mcp:connect$/m);
  assert.deepEqual(state.requests.sort(), ["login-1", "login-1", "renewed", "renewed"]);
  assert.equal(await clients[0](), "renewed");
  assert.equal(state.requests.length, 4, "正常续期保留同一登录的缓存");
});

test("请求等待期间重新登录，旧请求收到 401 后不得借新账号重试", { timeout: 15000 }, async t => {
  const started = signal(), finish = signal();
  const { start, cli, state } = await setup(t, async (token, reply) => {
    started.release();
    await finish.ready;
    reply({ error: "unauthorized" }, 401);
  });
  await cli("--login");
  const read = await start();
  const old = read();
  await started.ready;
  await cli("--login");
  finish.release();
  assert.equal((await old).error, "unauthorized");
  assert.deepEqual(state.requests, ["login-1"]);
});

test("静态令牌和 OAuth 失效时，数据工具保留原错误并指向当前部署的登录命令", async t => {
  const { cli, start, state, url } = await setup(t, (_, reply) => reply({ error: "unauthorized" }, 401));
  const read = await start();
  const pat = await read();
  assert.match(pat.authHint, /升级为.*OAuth/);
  assert.ok(pat.authHint.includes("--url=" + url));
  state.expired = true;
  state.reject = true;
  await cli("--login");
  for (const tool of ["mcp__getDsl", "mcp__getMeta"]) {
    const error = await read("1:2", tool);
    assert.equal(error.error, "unauthorized");
    assert.ok(error.authHint.includes("--login --url=" + url));
  }
  assert.deepEqual(state.requests, ["static", "login-1", "login-1"]);
});

test("续期服务暂不可用时提示稍后重试，不切换身份", async t => {
  const { start, cli, state } = await setup(t, (_, reply) => reply({ error: "unauthorized" }, 401));
  state.expired = state.unavailable = true;
  await cli("--login");
  const read = await start();
  const error = await read();
  assert.match(error.authHint, /稍后重试/);
  assert.doesNotMatch(error.authHint, /--login/);
  assert.deepEqual(state.requests, ["login-1"]);
});

test("403 提示检查权限，429 保留限流指引，两者均不发起续期", async t => {
  const { start, cli, state } = await setup(t, (_, reply, s) => reply({}, s.requests.length === 1 ? 403 : 429));
  await cli("--login");
  const read = await start();
  assert.match((await read()).authHint, /权限/);
  assert.equal((await read()).rateLimited, true);
  assert.equal(state.refreshes, 0);
});

test("仍在有效期内的凭证被撤销时只提示重新登录", async t => {
  const { start, cli, state } = await setup(t, (_, reply) => reply({ error: "unauthorized" }, 401));
  await cli("--login");
  const read = await start();
  const error = await read();
  assert.match(error.authHint, /重新登录.*--login/);
  assert.equal(state.refreshes, 0);
  assert.deepEqual(state.requests, ["login-1"]);
});

test("持锁进程异常退出后可恢复，多个等待进程仍互斥", async t => {
  const home = mkdtempSync(join(tmpdir(), "magic-lock-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = join(home, "store.cjs");
  await build({ entryPoints: ["src/auth/credential-store.ts"], outfile: store, bundle: true, platform: "node" });
  const script = `
    const { withCredentialLock } = require("./store.cjs");
    const fs = require("node:fs");
    withCredentialLock("https://example.invalid", async () => {
      if (process.argv[1] === "crash") process.exit(23);
      // 同时进入临界区会因重复创建哨兵文件而失败。
      fs.writeFileSync("active", "", { flag: "wx" });
      await new Promise(resolve => setTimeout(resolve, 120));
      fs.unlinkSync("active");
    }, { timeoutMs: 2000 }).catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const run = mode => promisify(execFile)(process.execPath, ["-e", script, mode], {
    cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 5000,
  });
  await assert.rejects(run("crash"), { code: 23 });
  await Promise.all([run("wait"), run("wait"), run("wait")]);
  await run("again");
});
