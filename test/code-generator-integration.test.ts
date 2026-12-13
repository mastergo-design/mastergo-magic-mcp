import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { GetCodeGeneratorTool } from "../src/tools/get-code-generator";
import { integrationFixtures, integrationCalls, resetIntegrationFixtures } from "./stubs/api-stub";

// TC-C：getCodeGenerator 集成测试（api-stub 顶替 ../utils/api，见 build-integration.mjs）。
// 覆盖：android-xml 确定性落盘（shape/svg 直写 + 图片下载失败登记）、
// rootPath 拒绝、LLM 路引导、旧服务端 404 降级提示。

function parse(resp: any): any {
  assert.equal(resp.content.length, 1);
  assert.equal(resp.content[0].type, "text");
  return JSON.parse(resp.content[0].text);
}

function tmpProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mg-codegen-it-"));
  // Android 工程形态：res/layout 预先存在（工具应写 layout 而非 drawable 根下）
  fs.mkdirSync(path.join(dir, "res", "layout"), { recursive: true });
  fs.mkdirSync(path.join(dir, "res", "drawable"), { recursive: true });
  return dir;
}

const RENDER_FIXTURE = {
  xml: '<ScrollView><LinearLayout><TextView android:text="Hi"/></LinearLayout></ScrollView>',
  shape: { "shape_ab12.xml": '<shape><corners android:radius="12dp"/></shape>' },
  svg: {},
  img: {},
  resources: {
    svg: { "icon_arrow.svg": '<svg viewBox="0 0 24 24"><path d="M1 1"/></svg>' },
    img: { "banner.png": "https://127.0.0.1/should-be-blocked.png" },
    shape: { "shape_ab12.xml": '<shape><corners android:radius="12dp"/></shape>' },
  },
  warnings: [],
  stats: { convertMs: 1, svgCount: 1, imgCount: 1 },
};

test("TC-C01 android-xml 全链路落盘：layout + drawable(shape/svg) + manifest，图片被 SSRF 拦截登记 failed", async () => {
  resetIntegrationFixtures();
  integrationFixtures.renderCode = RENDER_FIXTURE;
  const root = tmpProject();

  const resp: any = await new GetCodeGeneratorTool().execute({
    rootPath: root,
    fileId: "123",
    layerId: "802:1",
    target: "android-xml",
  });
  const out = parse(resp);
  assert.equal(out.files.layoutXml, path.join(root, "res", "layout", "802_1.xml"));
  assert.ok(fs.existsSync(out.files.layoutXml));
  assert.ok(fs.readFileSync(out.files.layoutXml, "utf8").includes("android:text"));
  // shape / svg 直写 drawable
  assert.ok(fs.existsSync(path.join(root, "res", "drawable", "shape_ab12.xml")));
  assert.ok(fs.existsSync(path.join(root, "res", "drawable", "icon_arrow.svg")));
  // SSRF：127.0.0.1 被 isAllowedHttpUrl 拦截 → failed 登记，不静默成功
  assert.equal(out.assetSummary.failed, 1);
  assert.equal(out.failedAssets.length, 1);
  assert.ok(fs.existsSync(out.files.assetManifest));
  const manifest = JSON.parse(fs.readFileSync(out.files.assetManifest, "utf8"));
  assert.equal(manifest.target, "android-xml");
  assert.ok(integrationCalls.some((c) => c.method === "renderCode" && (c as any).target === "android-xml"));
});

test("TC-C03 rootPath 相对路径被拒", async () => {
  resetIntegrationFixtures();
  integrationFixtures.renderCode = RENDER_FIXTURE;
  const resp: any = await new GetCodeGeneratorTool().execute({
    rootPath: "relative/project",
    fileId: "123",
    layerId: "802:1",
    target: "android-xml",
  });
  assert.equal(resp.isError, true);
  const out = parse(resp);
  assert.equal(out.error, "Invalid rootPath");
});

test("TC-C04 LLM 路（compose）投递规范 + 组件 spec，不调 renderCode", async () => {
  resetIntegrationFixtures();
  integrationFixtures.componentStyleJson = [{ id: "802:1", name: "HeroCard", type: "FRAME", children: [] }];
  const root = tmpProject();
  const resp: any = await new GetCodeGeneratorTool().execute({
    rootPath: root,
    fileId: "123",
    layerId: "802:1",
    target: "android-compose",
  });
  const out = parse(resp);
  assert.ok(out.message.includes("android-compose"));
  assert.ok(out.message.includes("kotlin"));
  assert.ok(fs.existsSync(out.files.workflow), "workflow md written");
  assert.ok(fs.readFileSync(out.files.workflow, "utf8").includes("Android Compose"));
  assert.ok(out.files.componentSpec && fs.existsSync(out.files.componentSpec), "component spec written");
  assert.ok(fs.existsSync(out.files.assetManifest));
  assert.equal(integrationCalls.some((c) => c.method === "renderCode"), false);
  assert.equal(integrationCalls.some((c) => c.method === "getComponentStyleJson"), true);
});

test("TC-C06 LLM 路 style 取数失败时降级 sections 且不崩", async () => {
  resetIntegrationFixtures();
  integrationFixtures.componentStyleJson = undefined;
  const root = tmpProject();
  const resp: any = await new GetCodeGeneratorTool().execute({
    rootPath: root,
    fileId: "123",
    layerId: "802:1",
    target: "ios-swiftui",
  });
  const out = parse(resp);
  assert.ok(out.message.includes("ios-swiftui"));
  assert.ok(out.message.includes("swift"));
  assert.ok(fs.existsSync(out.files.workflow));
  assert.equal(out.files.componentSpec, null);
});

test("TC-C05 旧服务端 404 → 明确升级提示", async () => {
  resetIntegrationFixtures();
  integrationFixtures.renderCodeError = new Error("render-code API not available on this server. Please update frontend-mcp-server to the latest version to enable deterministic Android code generation.");
  const root = tmpProject();
  const resp: any = await new GetCodeGeneratorTool().execute({
    rootPath: root,
    fileId: "123",
    layerId: "802:1",
    target: "android-xml",
  });
  assert.equal(resp.isError, true);
  const out = parse(resp);
  assert.ok(out.error.includes("renderCode failed:"));
  assert.ok(out.hint.includes("upgrade frontend-mcp-server"));
});

test("TC-C07 android-xml 空 XML 响应 → 明确错误不写假文件", async () => {
  resetIntegrationFixtures();
  integrationFixtures.renderCode = { xml: "   ", shape: {}, resources: { svg: {}, img: {} }, warnings: ["w1"] };
  const root = tmpProject();
  const resp: any = await new GetCodeGeneratorTool().execute({
    rootPath: root, fileId: "123", layerId: "802:1", target: "android-xml",
  });
  assert.equal(resp.isError, true);
  const out = parse(resp);
  assert.ok(out.error.includes("No Android XML"));
  assert.deepEqual(out.warnings, ["w1"]);
  assert.equal(fs.existsSync(path.join(root, "res", "layout", "802_1.xml")), false);
});

test("TC-C08 android-xml 自定义 featureName 落 res/layout（drawable 先行建 res/，回退分支实际不可达）", async () => {
  resetIntegrationFixtures();
  integrationFixtures.renderCode = { ...RENDER_FIXTURE, resources: { svg: {}, img: {}, shape: {} } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mg-codegen-nores-"));
  const resp: any = await new GetCodeGeneratorTool().execute({
    rootPath: root, fileId: "123", layerId: "802:1", target: "android-xml", featureName: "MyFeature",
  });
  const out = parse(resp);
  // 实现先 ensureDir(res/drawable) 建出 res/，故 layout 分支恒命中（回退同级分支为防御性死代码）；
  // 本用例锁住真实行为：自定义 featureName 决定文件名且落在 res/layout。
  assert.equal(out.files.layoutXml, path.join(root, "res", "layout", "MyFeature.xml"));
  assert.ok(fs.existsSync(out.files.layoutXml));
});

test("TC-C09 ios-uikit LLM 路投递 UIKit 规范", async () => {
  resetIntegrationFixtures();
  integrationFixtures.componentStyleJson = [{ id: "802:1", name: "Panel", type: "FRAME", children: [] }];
  const root = tmpProject();
  const resp: any = await new GetCodeGeneratorTool().execute({
    rootPath: root, fileId: "123", layerId: "802:1", target: "ios-uikit",
  });
  const out = parse(resp);
  assert.ok(out.message.includes("ios-uikit"));
  assert.ok(out.message.includes("swift"));
  assert.ok(fs.readFileSync(out.files.workflow, "utf8").includes("UIKit"));
  assert.ok(out.files.componentSpec && fs.existsSync(out.files.componentSpec));
});

test("TC-C10 featureName 路径穿越被 sanitize 压平", async () => {
  resetIntegrationFixtures();
  integrationFixtures.renderCode = { ...RENDER_FIXTURE, resources: { svg: {}, img: {}, shape: {} } };
  const root = tmpProject();
  const resp: any = await new GetCodeGeneratorTool().execute({
    rootPath: root, fileId: "123", layerId: "802:1", target: "android-xml",
    featureName: "../../evil",
  });
  const out = parse(resp);
  // sanitize 后只剩安全词，不逃逸出 res/layout
  assert.ok(!out.files.layoutXml.includes(".."));
  assert.ok(out.files.layoutXml.startsWith(path.join(root, "res")));
  assert.ok(fs.existsSync(out.files.layoutXml));
});
