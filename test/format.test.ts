import { test } from "node:test";
import assert from "node:assert/strict";
import yaml from "js-yaml";
import {
  formatOutput,
  formatToolError,
  normalizeFormat,
  FORMAT_VALUES,
} from "../src/utils/format";

// ---- helpers ----
const isJson = (s: string) => {
  const t = s.trimStart();
  return t.startsWith("{") || t.startsWith("[");
};
const roundTripYaml = (data: unknown) =>
  yaml.load(formatOutput(data, "yaml")) as unknown;

// ---- structured HTTP tool errors ----
test("formatToolError: preserves a parsed 10017 response object", () => {
  const response = {
    code: "10017",
    status: 413,
    message: "Layer data exceeds the 20MB limit",
    info: { turtleSize: 36.1 * 1024 * 1024 },
  };
  assert.equal(
    formatToolError({ response: { status: 413, data: response } }, "getPageLayers"),
    JSON.stringify(response),
  );
});

test("formatToolError: parses JSON string bodies without dropping the code", () => {
  const response = { code: "10017", status: 413, message: "Too large" };
  assert.equal(
    formatToolError({ response: { data: JSON.stringify(response) } }, "getDesignSections"),
    JSON.stringify(response),
  );
});

test("formatToolError: wraps non-JSON response text", () => {
  assert.deepEqual(
    JSON.parse(formatToolError({ response: { data: "upstream unavailable" } }, "getPageLayers")),
    { error: "getPageLayers failed", message: "upstream unavailable" },
  );
});

test("formatToolError: falls back to the local error message", () => {
  assert.deepEqual(
    JSON.parse(formatToolError(new Error("local failure"), "getDesignSections")),
    { error: "getDesignSections failed", message: "local failure" },
  );
});

test("formatToolError: surfaces HTTP status for gateway bodies without a code", () => {
  // e.g. an nginx HTML 413 page — no parseable code, but the status still tells the
  // caller this is a capacity error so the OVERSIZED guidance applies.
  assert.deepEqual(
    JSON.parse(formatToolError({ response: { status: 413, data: "<html>413</html>" } }, "getPageLayers")),
    { error: "getPageLayers failed", status: 413, message: "<html>413</html>" },
  );
});

test("formatToolError: JSON-stringifies non-object response bodies", () => {
  assert.deepEqual(
    JSON.parse(formatToolError({ response: { status: 500, data: ["a", "b"] } }, "getDesignSections")),
    { error: "getDesignSections failed", status: 500, message: ["a", "b"] },
  );
});

// ---- fixtures matching the real server response shapes ----
const rawDsl = {
  styles: { "paint_1:1": { value: ["#FFFFFF"] } },
  nodes: [
    {
      type: "FRAME",
      id: "1:2",
      name: "Root",
      layoutStyle: { width: 10, height: 10, relativeX: 0, relativeY: 0 },
    },
  ],
};
const sectionDsl = {
  sectionIndex: 0,
  section: { id: "1:2", name: "Hero", type: "FRAME" },
  dsl: {
    styles: {},
    nodes: [
      {
        type: "TEXT",
        id: "1:3",
        name: "Title",
        layoutStyle: { width: 80, height: 24, relativeX: 0, relativeY: 0 },
        text: [{ text: "Hi", font: "f:1" }],
      },
    ],
  },
};
const getDslPayload = { dsl: rawDsl, componentDocumentLinks: [], rules: ["r1"] };
const sectionList = {
  sections: [
    {
      id: "1:2",
      name: "Hero",
      type: "FRAME",
      nodeCount: 5,
      x: 0,
      y: 0,
      width: 1040,
      height: 800,
    },
  ],
  totalSections: 1,
  totalNodes: 5,
  rootContainer: { width: 1040 },
};
const svgsPayload = { svgs: { "S0:Icon|1:3": "<svg/>" }, nodeCount: 1 };
const svgsEmpty = { message: "No cached SVG data found.", svgs: {}, nodeCount: 0 };
const textsPayload = { texts: { "T0|1:3": "已启用" }, textCount: 1 };
const textsEmpty = { message: "No cached text data found.", texts: {}, textCount: 0 };
const extractSvgPayload = {
  count: 2,
  svgs: [
    { name: "a", id: "1:2", svg: "<svg/>" },
    { name: "b", id: "1:3", svg: "<svg>\n  <path/>\n</svg>" },
  ],
};
const extractSvgEmpty = { count: 0, svgs: [] };
const metaPayload = { result: { site: "x" }, rules: "# Rules\n- one" };

const allShapes = [
  sectionDsl,
  rawDsl,
  getDslPayload,
  sectionList,
  svgsPayload,
  textsPayload,
  extractSvgPayload,
  metaPayload,
];

// ---- 1. format dispatch per shape ----

test("json: every shape returns JSON byte-identical to JSON.stringify", () => {
  for (const data of allShapes) {
    assert.equal(formatOutput(data, "json"), JSON.stringify(data));
  }
});

test("yaml: round-trips losslessly for every serializable shape", () => {
  for (const data of allShapes) {
    assert.deepEqual(roundTripYaml(data), data);
  }
});

test("tree: dispatches every shape except getMeta (markdown rules fall back to JSON)", () => {
  for (const data of [
    sectionDsl,
    rawDsl,
    getDslPayload,
    sectionList,
    svgsPayload,
    textsPayload,
    extractSvgPayload,
  ]) {
    const out = formatOutput(data, "tree");
    assert.ok(!isJson(out), `expected tree, got JSON: ${out.slice(0, 80)}`);
  }
  // getMeta carries markdown `rules` — tree must fall back to JSON, not mangle it.
  assert.equal(formatOutput(metaPayload, "tree"), JSON.stringify(metaPayload));
});

// ---- 2. specific tree renderings ----

test("tree/section DSL: globalVars + positional node header", () => {
  const out = formatOutput(sectionDsl, "tree");
  assert.match(out, /globalVars:/);
  assert.match(out, /TEXT 1:3 "Title" 80x24 @0,0/);
});

test("tree/getDesignSvgs: block + inline value; empty -> 'svgs: {}'", () => {
  assert.match(formatOutput(svgsPayload, "tree"), /svgs:\n {2}S0:Icon\|1:3: <svg\/>/);
  assert.match(formatOutput(svgsEmpty, "tree"), /svgs: \{\}/);
});

test("tree/getDesignTexts: block + verbatim CJK; empty -> 'texts: {}'", () => {
  assert.match(formatOutput(textsPayload, "tree"), /texts:\n {2}T0\|1:3: 已启用/);
  assert.match(formatOutput(textsEmpty, "tree"), /texts: \{\}/);
});

test("tree/extractSvg: [i] entries, multi-line svg indented; empty -> 'svgs: []'", () => {
  const out = formatOutput(extractSvgPayload, "tree");
  assert.match(out, /\[0\] "a" \(1:2\)/);
  assert.match(out, /\[1\] "b" \(1:3\)/);
  assert.match(out, / {4}<svg>/); // multi-line svg value indented beneath the entry
  assert.match(out, / {6}<path\/>/);
  assert.match(formatOutput(extractSvgEmpty, "tree"), /svgs: \[\]/);
});

test("tree/section list: [i] entry with page-absolute bbox", () => {
  assert.match(
    formatOutput(sectionList, "tree"),
    /\[0\] FRAME 1:2 "Hero" 1040x800 @0,0 nodeCount=5/
  );
});

// ---- 3. resolution / fallbacks ----

test("normalizeFormat: accepts valid, rejects invalid/unset", () => {
  assert.equal(normalizeFormat("yaml"), "yaml");
  assert.equal(normalizeFormat("tree"), "tree");
  assert.equal(normalizeFormat("bogus"), null);
  assert.equal(normalizeFormat(undefined), null);
  assert.equal(normalizeFormat(""), null);
});

test("resolveFormat precedence: explicit param > DEFAULT_FORMAT env > json", () => {
  process.env.DEFAULT_FORMAT = "yaml";
  try {
    assert.match(formatOutput(rawDsl, "tree"), /globalVars:/); // explicit tree wins
    assert.ok(formatOutput(rawDsl).startsWith("styles:")); // env yaml (rawDsl starts with styles:)
    assert.equal(formatOutput(rawDsl, "json"), JSON.stringify(rawDsl)); // explicit json wins
  } finally {
    delete process.env.DEFAULT_FORMAT;
  }
});

test("resolveFormat: bogus DEFAULT_FORMAT env -> json", () => {
  process.env.DEFAULT_FORMAT = "xml";
  try {
    assert.equal(formatOutput(rawDsl), JSON.stringify(rawDsl));
  } finally {
    delete process.env.DEFAULT_FORMAT;
  }
});

test("resolveFormat: no explicit, no env -> json", () => {
  delete process.env.DEFAULT_FORMAT;
  assert.equal(formatOutput(rawDsl), JSON.stringify(rawDsl));
});

test("invalid format arg -> json", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.equal(formatOutput(rawDsl, "xml" as any), JSON.stringify(rawDsl));
});

// ---- 4. yaml error fallback: pure JSON + warn, never the comment hybrid ----

test("yaml fallback: serialization failure returns pure JSON (no '#' prefix) and warns", () => {
  // Function value: js-yaml.dump throws, JSON.stringify omits it -> {"b":2}
  const tricky = { a: (() => 1) as unknown as number, b: 2 };
  const warned: string[] = [];
  const orig = console.warn;
  console.warn = (m: string) => warned.push(m);
  try {
    const out = formatOutput(tricky, "yaml");
    assert.equal(out, JSON.stringify(tricky));
    assert.ok(!out.startsWith("#"), "must not return the old comment+JSON hybrid");
    assert.equal(warned.length, 1);
    assert.match(warned[0], /yaml serialization failed/);
  } finally {
    console.warn = orig;
  }
});

// ---- 5. sanity ----

test("FORMAT_VALUES is exactly json/yaml/tree", () => {
  assert.deepEqual([...FORMAT_VALUES], ["json", "yaml", "tree"]);
});

// ---- 429 rate limit: guidance envelope ----

test("formatToolError: 429 with body retryAfter → rateLimited envelope with guidance", () => {
  const out = formatToolError(
    { response: { status: 429, data: { code: "10001", message: "🕒 请求超限，请稍候后重试", retryAfter: 53 } } },
    "getPageLayers",
  );
  const parsed = JSON.parse(out) as Record<string, unknown>;
  assert.equal(parsed.rateLimited, true);
  assert.equal(parsed.retryAfter, 53);
  assert.match(String(parsed.guidance), /Do NOT retry immediately/);
  assert.match(String(parsed.guidance), /53 seconds/);
  // 服务端原始字段保留
  assert.equal(parsed.code, "10001");
});

test("formatToolError: 429 falls back to Retry-After header when body lacks it", () => {
  const out = formatToolError(
    {
      response: {
        status: 429,
        headers: { "retry-after": "25" },
        data: { code: "10001", message: "🕒 请求超限" },
      },
    },
    "getDsl",
  );
  const parsed = JSON.parse(out) as Record<string, unknown>;
  assert.equal(parsed.retryAfter, 25);
  assert.match(String(parsed.guidance), /25 seconds/);
});

test("formatToolError: 429 with no retry info anywhere → generic wait guidance", () => {
  const out = formatToolError(
    { response: { status: 429, data: { code: "10001", message: "🕒 请求超限" } } },
    "getDesignSections",
  );
  const parsed = JSON.parse(out) as Record<string, unknown>;
  assert.equal(parsed.rateLimited, true);
  assert.equal(parsed.retryAfter, undefined);
  assert.match(String(parsed.guidance), /a few seconds/);
});

test("formatToolError: 429 with non-JSON body (gateway page) → envelope with status", () => {
  const out = formatToolError(
    { response: { status: 429, data: "<html>rate limited</html>" } },
    "extractSvg",
  );
  const parsed = JSON.parse(out) as Record<string, unknown>;
  assert.equal(parsed.rateLimited, true);
  assert.equal(parsed.status, 429);
  assert.equal(parsed.message, "<html>rate limited</html>");
});

test("formatToolError: non-429 errors keep original behavior (no rateLimited flag)", () => {
  const out = formatToolError(
    { response: { status: 413, data: { code: "10017", message: "TURTLE_TOO_LARGE" } } },
    "getPageLayers",
  );
  const parsed = JSON.parse(out) as Record<string, unknown>;
  assert.equal(parsed.rateLimited, undefined);
  assert.equal(parsed.code, "10017");
});

// ---- PAT → OAuth 迁移引导（mgAuthHint → authHint 字段透出）----

test("formatToolError: surfaces mgAuthHint as authHint on 401 errors", () => {
  const err = {
    response: { status: 401, data: { message: "token invalid" } },
    mgAuthHint: "run npx -y @mastergo/magic-mcp --login",
  };
  const parsed = JSON.parse(formatToolError(err, "getDsl")) as Record<string, unknown>;
  assert.equal(parsed.authHint, "run npx -y @mastergo/magic-mcp --login");
  assert.equal(parsed.message, "token invalid");
});

test("formatToolError: no authHint field when mgAuthHint is absent", () => {
  const parsed = JSON.parse(
    formatToolError({ response: { status: 401, data: { message: "x" } } }, "getDsl"),
  ) as Record<string, unknown>;
  assert.ok(!("authHint" in parsed), "无引导时不应出现 authHint 键");
});
