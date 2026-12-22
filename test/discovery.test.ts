import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import {
  discoverEndpoints,
  chooseEndpoints,
  isDiscoveryEnabled,
  type MetadataFetcher,
} from "../src/auth/discovery";
import { defaultEndpoints, defaultPoster } from "../src/auth/device-flow";

const BASE = "https://mg.example.com";

function fetcher(data: any, contentType = "application/json; charset=utf-8", status = 200): MetadataFetcher {
  return async () => ({ status, contentType, data });
}

const META = {
  issuer: BASE,
  device_authorization_endpoint: `${BASE}/api/v1/oauth/device/code`,
  revocation_endpoint: `${BASE}/api/v1/oauth/device/revoke`,
  token_endpoint: `${BASE}/api/v1/oauth/token`,
};

// ---- discoverEndpoints ----

test("discoverEndpoints: 元数据齐全时返回三个端点", async () => {
  const ep = await discoverEndpoints(BASE, fetcher(META));
  assert.ok(ep);
  assert.equal(ep.deviceAuthorization, META.device_authorization_endpoint);
  assert.equal(ep.revocation, META.revocation_endpoint);
  assert.equal(ep.token, META.token_endpoint);
  assert.equal(ep.issuer, BASE);
});

test("discoverEndpoints: 请求 URL 是根域名 well-known（去掉尾部斜杠）", async () => {
  let seen = "";
  const f: MetadataFetcher = async (url) => {
    seen = url;
    return { status: 200, contentType: "application/json", data: META };
  };
  await discoverEndpoints(`${BASE}///`, f);
  assert.equal(seen, `${BASE}/.well-known/oauth-authorization-server`);
});

test("discoverEndpoints: 非 JSON（官网 HTML 兜底）→ null", async () => {
  const ep = await discoverEndpoints(BASE, fetcher("<html>mastergo</html>", "text/html;charset=utf-8", 200));
  assert.equal(ep, null);
});

test("discoverEndpoints: 404 → null", async () => {
  const ep = await discoverEndpoints(BASE, fetcher(null, "application/json", 404));
  assert.equal(ep, null);
});

test("discoverEndpoints: 缺字段 / 非绝对 URL → null", async () => {
  const broken = { ...META, revocation_endpoint: "/relative/path" };
  assert.equal(await discoverEndpoints(BASE, fetcher(broken)), null);
  const missing = { issuer: BASE, device_authorization_endpoint: META.device_authorization_endpoint };
  assert.equal(await discoverEndpoints(BASE, fetcher(missing)), null);
});

test("discoverEndpoints: 签发方不匹配或任一端点不可信时整体回落", async () => {
  const fallback = defaultEndpoints(BASE);
  for (const change of [
    { issuer: "https://other.example.com" },
    { issuer: BASE + "/other" },
    { issuer: BASE + "?other" },
    { token_endpoint: "https://other.example.com/token" },
    { device_authorization_endpoint: "http://mg.example.com/code" },
    { revocation_endpoint: "https://mg.example.com:9443/revoke" },
    { revocation_endpoint: "https://user@mg.example.com/revoke" },
    { token_endpoint: BASE + "/token#fragment" },
  ]) {
    const result = await discoverEndpoints(BASE, fetcher({ ...META, ...change }));
    assert.equal(result, null, JSON.stringify(change));
    assert.deepEqual(chooseEndpoints(result, fallback), fallback);
  }
});

test("discoverEndpoints: 保留同源的私有部署路径，允许签发方末尾斜杠", async () => {
  const token = BASE + "/gateway/oauth/token";
  const result = await discoverEndpoints(BASE, fetcher({ ...META, issuer: BASE + "/", token_endpoint: token }));
  assert.equal(result?.token, token);
  assert.equal(result?.issuer, BASE);
});

test("发现请求和设备流表单都不跟随重定向", async t => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === "/redirected") return res.writeHead(200).end();
    res.writeHead(307, { Location: "/redirected" }).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  assert.equal(await discoverEndpoints(base), null);
  assert.equal((await defaultPoster(base + "/token", { grant_type: "refresh_token" })).status, 307);
  assert.deepEqual(requests, ["/.well-known/oauth-authorization-server", "/token"]);
});

test("discoverEndpoints: fetch 抛错（网络不通）→ null（静默回落）", async () => {
  const boom: MetadataFetcher = async () => {
    throw new Error("ENOTFOUND");
  };
  assert.equal(await discoverEndpoints(BASE, boom), null);
});

test("discoverEndpoints: MASTERGO_MCP_DISCOVERY=off 时跳过网络直接 null", async () => {
  const prev = process.env.MASTERGO_MCP_DISCOVERY;
  process.env.MASTERGO_MCP_DISCOVERY = "off";
  let called = false;
  const spy: MetadataFetcher = async () => {
    called = true;
    return { status: 200, contentType: "application/json", data: META };
  };
  try {
    assert.equal(isDiscoveryEnabled(), false);
    assert.equal(await discoverEndpoints(BASE, spy), null);
    assert.equal(called, false, "关闭时不应发起网络调用");
  } finally {
    if (prev === undefined) delete process.env.MASTERGO_MCP_DISCOVERY;
    else process.env.MASTERGO_MCP_DISCOVERY = prev;
  }
});

// ---- chooseEndpoints ----

test("chooseEndpoints: 发现成功覆盖全部端点；token 用元数据宣告的 /oauth/token", () => {
  const discovered = {
    deviceAuthorization: META.device_authorization_endpoint,
    revocation: META.revocation_endpoint,
    token: META.token_endpoint,
    issuer: BASE,
  };
  const chosen = chooseEndpoints(discovered, defaultEndpoints(BASE));
  assert.equal(chosen.deviceAuthorization, META.device_authorization_endpoint);
  assert.equal(chosen.revocation, META.revocation_endpoint);
  assert.equal(chosen.token, META.token_endpoint);
  assert.notEqual(chosen.token, defaultEndpoints(BASE).token, "发现走 /oauth/token，硬编码走 /device/token，LEM 双挂同 handler");
});

test("chooseEndpoints: 发现失败回落全部硬编码", () => {
  assert.deepEqual(chooseEndpoints(null, defaultEndpoints(BASE)), defaultEndpoints(BASE));
});
