/**
 * MCP stdio 冒烟：起真实 server 走 initialize → tools/list → version → getDsl。
 *
 * 用途：CI 里的单测只覆盖 auth 逻辑，不覆盖 "server 真的能握手、工具真的能出数"。
 * 这个脚本用真实 stdio 帧（newline-delimited JSON-RPC）跑一遍，可在盯发布/排查时手跑。
 *
 * 用法：
 *   SMOKE_FILE_ID=xxx SMOKE_LAYER_ID=yyy node scripts/mcp-smoke.mjs dist/index.js --url=https://dev.mastergo.com
 *
 * 前置：需要可用的鉴权（OAuth 凭证文件或 MG_MCP_TOKEN），且该账号对目标文件有席位。
 *
 * 可选 env：
 *   SMOKE_REPEAT_DELAY_MS=4000   第一次 getDsl 后等 N 毫秒再调一次
 *                                （配合 SMOKE_EXPECT_FIRST_FAIL=1 验证 R3：鉴权头必须每次请求
 *                                 现场求值——把凭证换成失效 access token 但保留有效 refresh token，
 *                                 第一次应 401 并触发主动续期，第二次必须成功）
 *   SMOKE_EXPECT_FIRST_FAIL=1    第一次 getDsl 失败视为预期（不计入总失败）
 *
 * 退出码：0 全绿；1 任一非预期失败；2 参数缺失。
 */
import { spawn } from "node:child_process";

const [target, ...serverArgs] = process.argv.slice(2);
if (!target) {
  console.error("usage: node mcp-smoke.mjs <entry> [server args...]");
  process.exit(2);
}

const FILE_ID = process.env.SMOKE_FILE_ID || "";
const LAYER_ID = process.env.SMOKE_LAYER_ID || "";
const REPEAT_DELAY = Number(process.env.SMOKE_REPEAT_DELAY_MS || 0);

const child = spawn(process.execPath, [target, ...serverArgs], {
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
  cwd: process.cwd(),
});

let stdoutBuf = "";
let stderrBuf = "";
const pending = new Map();
const noise = [];
let seq = 0;

child.stderr.on("data", (d) => {
  const s = d.toString();
  stderrBuf += s;
  for (const line of s.split("\n")) {
    if (!line.trim()) continue;
    noise.push(`[stderr] ${line}`);
  }
});

child.stdout.on("data", (d) => {
  stdoutBuf += d.toString();
  let idx;
  while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
    const line = stdoutBuf.slice(0, idx).trim();
    stdoutBuf = stdoutBuf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      noise.push(`[non-json stdout] ${line.slice(0, 300)}`);
      continue;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const fn = pending.get(msg.id);
      pending.delete(msg.id);
      fn(msg);
    } else {
      noise.push(`[notification] ${line.slice(0, 200)}`);
    }
  }
});

function send(obj) {
  child.stdin.write(JSON.stringify(obj) + "\n");
}

function rpc(method, params, timeoutMs = 90_000) {
  const id = ++seq;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`rpc timeout: ${method} (${timeoutMs}ms)`));
    }, timeoutMs);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) {
        reject(new Error(`rpc error: ${method} -> ${msg.error.code} ${msg.error.message}`));
        return;
      }
      resolve(msg.result);
    });
  });
}

/** 从 tools/call 结果里取文本内容；同时识别 isError。 */
function readCallResult(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const text = content
    .filter((c) => c?.type === "text")
    .map((c) => c.text || "")
    .join("\n");
  return { isError: result?.isError === true, text, content };
}

function summarizeDsl(text) {
  try {
    const j = JSON.parse(text);
    const nodes = j?.nodes ?? j?.dsl?.nodes;
    return {
      kind: "json",
      topKeys: Object.keys(j).slice(0, 8),
      nodeCount: Array.isArray(nodes) ? nodes.length : undefined,
    };
  } catch {
    return { kind: "text" };
  }
}

const report = [];
const fail = [];
function ok(label, detail) {
  report.push(`[PASS] ${label}${detail ? " — " + detail : ""}`);
}
function bad(label, detail) {
  report.push(`[FAIL] ${label}${detail ? " — " + detail : ""}`);
  fail.push(label);
}

let exitCode = 1;
try {
  const startedAt = Date.now();
  const init = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "mcp-stdio-smoke", version: "1.0.0" },
  });
  const si = init?.serverInfo || {};
  const capKeys = Object.keys(init?.capabilities || {});
  if (si.name) {
    ok("initialize", `server=${si.name}@${si.version} protocol=${init.protocolVersion} capabilities=[${capKeys}] ${Date.now() - startedAt}ms`);
  } else {
    bad("initialize", "no serverInfo");
  }

  send({ jsonrpc: "2.0", method: "notifications/initialized" });

  const list = await rpc("tools/list", {});
  const tools = (list?.tools || []).map((t) => t.name);
  // version 工具是动态命名 `version_<x_y_z>`（既有设计，唯一不带 mcp__ 前缀的），其余必须带前缀。
  const verTool = tools.find((n) => n.startsWith("version_"));
  const unprefixed = tools.filter((n) => !n.startsWith("mcp__") && n !== verTool);
  if (tools.length >= 15 && verTool && unprefixed.length === 0) {
    ok("tools/list", `${tools.length} 个工具；version 工具=${verTool}；其余均带 mcp__ 前缀`);
  } else {
    bad("tools/list", `count=${tools.length} verTool=${verTool} 异常前缀=${JSON.stringify(unprefixed)}`);
  }

  if (verTool) {
    const ver = readCallResult(await rpc("tools/call", { name: verTool, arguments: {} }));
    if (!ver.isError && ver.text.trim()) {
      ok(`tools/call ${verTool}`, ver.text.trim().split("\n")[0].slice(0, 90));
    } else {
      bad(`tools/call ${verTool}`, ver.text.slice(0, 200));
    }
  }

  if (!FILE_ID || !LAYER_ID) {
    bad("tools/call getDsl", "缺少 SMOKE_FILE_ID / SMOKE_LAYER_ID");
  } else {
    const callDsl = async (tag, { expectFail = false } = {}) => {
      const t0 = Date.now();
      const res = readCallResult(
        await rpc("tools/call", { name: "mcp__getDsl", arguments: { fileId: FILE_ID, layerId: LAYER_ID } })
      );
      const ms = Date.now() - t0;
      if (res.isError) {
        if (expectFail) {
          report.push(`[EXPECTED-FAIL] tools/call ${tag} — ${res.text.slice(0, 160).replace(/\s+/g, " ")} ${ms}ms`);
          return true;
        }
        bad(`tools/call ${tag}`, res.text.slice(0, 300));
        return false;
      }
      const s = summarizeDsl(res.text);
      ok(
        `tools/call ${tag}`,
        `DSL ${res.text.length}B (${s.kind}${s.nodeCount !== undefined ? `, nodes=${s.nodeCount}` : ""}) ${ms}ms`
      );
      return true;
    };

    const expectFirstFail = process.env.SMOKE_EXPECT_FIRST_FAIL === "1";
    await callDsl("getDsl#1", { expectFail: expectFirstFail });
    if (REPEAT_DELAY > 0) {
      await new Promise((r) => setTimeout(r, REPEAT_DELAY));
      // 第二次必须成功：能证明鉴权头是每次请求现场求值的（R3）。
      await callDsl(`getDsl#2(+${REPEAT_DELAY}ms)`);
    }
  }

  exitCode = fail.length === 0 ? 0 : 1;
} catch (e) {
  bad("fatal", e instanceof Error ? e.message : String(e));
  exitCode = 1;
} finally {
  child.stdin.end();
  child.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 150));
}

console.log(report.join("\n"));
if (noise.length) {
  console.log("--- server logs ---");
  console.log(noise.slice(0, 40).join("\n"));
}
console.log(fail.length === 0 ? `RESULT: PASS (${report.length} checks)` : `RESULT: FAIL (${fail.join(" | ")})`);
process.exit(exitCode);
