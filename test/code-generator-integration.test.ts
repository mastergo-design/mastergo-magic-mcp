import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import axios from "axios";
import path from "node:path";

import { GetCodeGeneratorTool } from "../src/tools/get-code-generator";
import { integrationFixtures, integrationCalls, resetIntegrationFixtures } from "./stubs/api-stub";

// TC-C：getCodeGenerator 集成测试（api-stub 顶替 ../utils/api，见 build-integration.mjs）。
// 覆盖：android-xml 确定性落盘（shape/vector 直写 + 图片下载失败登记）、
// rootPath 拒绝、LLM 路引导、旧服务端 404 降级提示。

function parse(resp: any): any {
  assert.equal(resp.content.length, 1);
  assert.equal(resp.content[0].type, "text");
  return JSON.parse(resp.content[0].text);
}

function tmpProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mg-codegen-it-"));
  // Android 工程形态：使用模块根目录下的默认资源集
  fs.mkdirSync(path.join(dir, "src", "main", "res", "layout"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "main", "res", "drawable"), { recursive: true });
  return dir;
}

const NS = 'xmlns:android="http://schemas.android.com/apk/res/android"';
const SIZE = 'android:layout_width="24dp" android:layout_height="24dp"';
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const RENDER_FIXTURE = {
  xml: `<FrameLayout ${NS} ${SIZE} android:background="@drawable/shape_ab12">
    <TextView ${SIZE} android:text="Hi"/>
    <ImageView ${SIZE} android:src="@drawable/icon_arrow"/>
    <ImageView ${SIZE} android:src="@drawable/banner"/>
  </FrameLayout>`,
  shape: { "shape_ab12.xml": `<shape ${NS}><corners android:radius="12dp"/></shape>` },
  svg: {},
  img: {},
  resources: {
    svg: { "icon_arrow.svg": '<svg viewBox="0 0 24 24"><path d="M1 1"/></svg>' },
    img: { "banner.png": "https://127.0.0.1/should-be-blocked.png" },
    vector: { "icon_arrow.xml": `<vector ${NS} android:width="24dp" android:height="24dp" android:viewportWidth="24" android:viewportHeight="24"><path android:pathData="M1 1L10 10Z" android:fillColor="#FFFFFF"/></vector>` },
  },
  warnings: [],
  stats: { convertMs: 1, svgCount: 1, imgCount: 1 },
};

test("TC-C01 android-xml 全链路落盘：layout + drawable(shape/vector) + manifest，图片被 SSRF 拦截登记 failed", async () => {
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
  assert.equal(path.dirname(out.files.layoutXml), path.join(root, "src/main/res/layout"));
  assert.match(path.basename(out.files.layoutXml), /^mg_802_1_[a-f0-9]{16}\.xml$/);
  assert.ok(fs.existsSync(out.files.layoutXml));
  assert.ok(fs.readFileSync(out.files.layoutXml, "utf8").includes("android:text"));
  const xml = fs.readFileSync(out.files.layoutXml, "utf8");
  assert.ok(xml.includes("@android:color/transparent"));
  assert.ok(!xml.includes("@drawable/banner"));
  assert.ok(xml.includes("@drawable/icon_arrow"));
  assert.ok(!fs.existsSync(path.join(root, "res")));
  assert.ok(!fs.existsSync(path.join(out.files.drawableDir, "icon_arrow.svg")));
  // shape 和 vector 使用 XML，原始 SVG 不放入 Android 资源目录。
  assert.ok(fs.existsSync(path.join(root, "src", "main", "res", "drawable", "shape_ab12.xml")));
  assert.ok(fs.existsSync(path.join(root, "src", "main", "res", "drawable", "icon_arrow.xml")));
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

test("TC-C04 LLM 路（compose）投递规范 + 组件 spec，资源不可用时保留规范", async () => {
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
  assert.equal(JSON.parse(fs.readFileSync(out.files.assetManifest, "utf8")).assetsDownloaded, false);
  assert.match(out.rules.join(" "), /No images or icons were downloaded/);
  assert.doesNotMatch(fs.readFileSync(out.files.workflow, "utf8"), /already.downloaded|already on disk|already does this/);
  assert.equal(integrationCalls.some((c) => c.method === "renderCode"), true);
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
  assert.match(out.rules.join(" "), /Contents.json/);
  assert.doesNotMatch(fs.readFileSync(out.files.workflow, "utf8"), /already downloaded/);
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
  assert.deepEqual(fs.readdirSync(path.join(root, "src/main/res/layout")), []);
});

test("TC-C08 android-xml 自定义 featureName 生成合法的 Android 布局名", async () => {
  resetIntegrationFixtures();
  integrationFixtures.renderCode = RENDER_FIXTURE;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mg-codegen-nores-"));
  const resp: any = await new GetCodeGeneratorTool().execute({
    rootPath: root, fileId: "123", layerId: "802:1", target: "android-xml", featureName: "MyFeature",
  });
  const out = parse(resp);
  // 即使工程尚未创建资源目录，仍应写到默认资源集。
  assert.match(path.basename(out.files.layoutXml), /^mg_my_feature_[a-f0-9]{16}\.xml$/);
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
  assert.match(out.rules.join(" "), /Contents.json/);
  assert.doesNotMatch(fs.readFileSync(out.files.workflow, "utf8"), /already downloaded/);
  assert.ok(fs.readFileSync(out.files.workflow, "utf8").includes("UIKit"));
  assert.ok(out.files.componentSpec && fs.existsSync(out.files.componentSpec));
});

test("TC-C10 featureName 路径穿越被 sanitize 压平", async () => {
  resetIntegrationFixtures();
  integrationFixtures.renderCode = RENDER_FIXTURE;
  const root = tmpProject();
  const resp: any = await new GetCodeGeneratorTool().execute({
    rootPath: root, fileId: "123", layerId: "802:1", target: "android-xml",
    featureName: "../../evil",
  });
  const out = parse(resp);
  // sanitize 后只剩安全词，不逃逸出 res/layout
  assert.ok(!out.files.layoutXml.includes(".."));
  assert.ok(out.files.layoutXml.startsWith(path.join(root, "src", "main", "res")));
  assert.ok(fs.existsSync(out.files.layoutXml));
});

test("旧版相对路径、非法资源名和缺失的 drawable 不写入工程", async () => {
  const root = tmpProject();
  for (const partial of [
    { xml: '<ImageView android:src="./asset/images/banner"/>' },
    { xml: '<ImageView android:src="@drawable/missing"/>' },
    { shape: { "A-B.xml": "<shape/>" } },
  ]) {
    resetIntegrationFixtures();
    integrationFixtures.renderCode = { ...RENDER_FIXTURE, ...partial };
    const resp: any = await new GetCodeGeneratorTool().execute({
      rootPath: root, fileId: "123", layerId: "802:1", target: "android-xml",
    });
    assert.equal(resp.isError, true);
    assert.deepEqual(fs.readdirSync(path.join(root, "src/main/res/drawable")), []);
  }
});

// 本地可传入实际 render-code 响应数组。图片用本地 PNG 代替，编译过程无需网络。
// 优先使用显式指定的工具，否则查找本机或 CI 镜像内已安装的稳定版 SDK。
function sdkTool(dir: string, version: RegExp, file: string) {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk || !fs.existsSync(path.join(sdk, dir))) return undefined;
  const versions = fs.readdirSync(path.join(sdk, dir)).filter((v) => version.test(v));
  return versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    .map((v) => path.join(sdk, dir, v, file))
    .find((candidate) => fs.existsSync(candidate));
}
const aapt2 = process.env.MG_TEST_AAPT2 || sdkTool("build-tools", /^\d+\.\d+\.\d+$/, process.platform === "win32" ? "aapt2.exe" : "aapt2");
const androidJar = process.env.MG_TEST_ANDROID_JAR || sdkTool("platforms", /^android-\d+$/, "android.jar");
test("Android SDK 链接布局、编译 R.java", { skip: !aapt2 || !androidJar }, async (t) => {
  const root = tmpProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const responses = process.env.MG_TEST_RENDER_RESPONSES
    ? JSON.parse(fs.readFileSync(process.env.MG_TEST_RENDER_RESPONSES, "utf8"))
    : [{
        ...RENDER_FIXTURE,
        resources: { ...RENDER_FIXTURE.resources, img: { "banner.png": "https://example.com/banner.png" } },
      }];
  assert.ok(responses.length);
  const errorUrl = "https://example.com/error-page";
  t.mock.method(axios, "get", async (url: string) => ({
    data: url === errorUrl ? Buffer.from("<html>Not found</html>") : png,
  }));
  for (const [index, response] of responses.entries()) {
    resetIntegrationFixtures();
    integrationFixtures.renderCode = response;
    const res: any = await new GetCodeGeneratorTool().execute({
      rootPath: root, fileId: "123", layerId: `37:0${index}`, target: "android-xml",
    });
    const out = parse(res);
    assert.ok(!res.isError, JSON.stringify(out));
    assert.ok(fs.existsSync(out.files.layoutXml));
    assert.equal(out.assetSummary.failed, 0);
  }
  // 让真实编译器检查降级后的布局，也能发现误写入 drawable 的错误页。
  resetIntegrationFixtures();
  integrationFixtures.renderCode = {
    ...RENDER_FIXTURE,
    xml: RENDER_FIXTURE.xml.replace("@drawable/banner", "@drawable/unavailable"),
    resources: { ...RENDER_FIXTURE.resources, img: { "unavailable.png": errorUrl } },
  };
  const fallback = await new GetCodeGeneratorTool().execute({
    rootPath: root, fileId: "123", layerId: "38:1", target: "android-xml",
  });
  assert.equal(parse(fallback).assetSummary.failed, 1);
  fs.writeFileSync(path.join(root, "AndroidManifest.xml"), '<manifest package="com.example.render"><application/></manifest>');
  const run = (command: string, args: string[]) => execFileSync(command, args, { cwd: root });
  run(aapt2!, ["compile", "--dir", "src/main/res", "-o", "res.zip"]);
  run(aapt2!, ["link", "--manifest", "AndroidManifest.xml", "-I", androidJar!, "--java", "java", "-o", "app.apk", "res.zip"]);
  run("javac", ["java/com/example/render/R.java"]);
});

test("HTTP 200 的错误页、截断图片和格式错配均降级，不覆盖已有资源", async (t) => {
  const root = tmpProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  resetIntegrationFixtures();
  const data: Record<string, Buffer> = {
    "banner.png": Buffer.from("<html>Image unavailable</html>"),
    "cut.png": png.subarray(0, 35),
    "wrong.jpg": png,
    "empty.webp": Buffer.alloc(0),
    "valid.png": png,
  };
  const img = Object.fromEntries(Object.keys(data).map(name => [name, "https://example.com/" + name]));
  integrationFixtures.renderCode = {
    ...RENDER_FIXTURE,
    resources: { ...RENDER_FIXTURE.resources, img },
    xml: RENDER_FIXTURE.xml.replace("</FrameLayout>", '<ImageView ' + SIZE + ' android:src="@drawable/valid"/></FrameLayout>'),
  };
  const dir = path.join(root, "src/main/res/drawable");
  fs.writeFileSync(path.join(dir, "banner.png"), png);
  t.mock.method(axios, "get", async (url: string) => ({
    status: 200, data: data[path.basename(url)], headers: { "content-type": "image/png" },
  }));
  const result = await new GetCodeGeneratorTool().execute({
    rootPath: root, fileId: "123", layerId: "802:1", target: "android-xml",
  });
  const out = parse(result);
  assert.equal(out.assetSummary.failed, 4);
  assert.deepEqual(out.failedAssets.map((a: any) => a.name).sort(), ["banner.png", "cut.png", "empty.webp", "wrong.jpg"]);
  const manifest = JSON.parse(fs.readFileSync(out.files.assetManifest, "utf8"));
  assert.equal(manifest.assets.filter((a: any) => a.status === "failed").length, 4);
  assert.deepEqual(fs.readFileSync(path.join(dir, "banner.png")), png);
  assert.deepEqual(fs.readFileSync(path.join(dir, "valid.png")), png);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["banner.png", "icon_arrow.xml", "shape_ab12.xml", "valid.png"]);
  const xml = fs.readFileSync(out.files.layoutXml, "utf8");
  assert.match(xml, /android:src="@android:color\/transparent"/);
  assert.match(xml, /android:src="@drawable\/valid"/);
});

test("转码按清单生成真实 PNG，单张异常不影响同页其他引用", async (t) => {
  resetIntegrationFixtures();
  const rootPath = tmpProject();
  t.after(() => fs.rmSync(rootPath, { recursive: true, force: true }));
  const sharp = require("node:module").createRequire(__filename)("sharp");
  const data: Record<string, Buffer> = {
    "hero.avif": await sharp(png).avif().toBuffer(),
    "icon.svg": Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="14"><circle cx="6" cy="7" r="5"/></svg>'),
    "other.bin": await sharp(png).jpeg().toBuffer(),
    "bad.heic": Buffer.from("invalid"),
  };
  const names = Object.keys(data);
  const resources = {
    img: Object.fromEntries(names.map(n => [n, "https://example.com/" + n])),
    imageConversions: Object.fromEntries(names.map(n => [n, path.parse(n).name + ".png"])),
  };
  const xml = `<FrameLayout ${NS} ${SIZE}>` + names.map(n =>
    `<ImageView ${SIZE} android:src="@drawable/${path.parse(n).name}"/>`).join("") + "</FrameLayout>";
  integrationFixtures.renderCode = { xml, resources };
  t.mock.method(axios, "get", async (url: string) => ({ data: data[path.basename(url)] }));
  const params = { rootPath, fileId: "1", layerId: "2", target: "android-xml" as const };
  const tool = new GetCodeGeneratorTool();
  const out = parse(await tool.execute(params));
  assert.equal(out.assetSummary.downloaded, 3);
  assert.deepEqual(out.failedAssets.map((f: any) => f.name), ["bad.png"]);
  assert.deepEqual(fs.readdirSync(out.files.drawableDir).sort(), ["hero.png", "icon.png", "other.png"]);
  for (const name of ["hero", "icon", "other"]) {
    assert.equal((await sharp(path.join(out.files.drawableDir, name + ".png")).metadata()).format, "png");
  }
  const layout = fs.readFileSync(out.files.layoutXml, "utf8");
  assert.match(layout, /@drawable\/hero/);
  assert.doesNotMatch(layout, /@drawable\/bad/);
  assert.match(layout, /@android:color\/transparent/);
  resources.imageConversions["hero.avif"] = "../hero.png";
  assert.equal((await tool.execute(params)).isError, true);
});

test("同层跨文件、同文件中文功能名和跨端清单隔离，重复出码保护手改布局", async (t) => {
  resetIntegrationFixtures();
  const rootPath = tmpProject();
  t.after(() => fs.rmSync(rootPath, { recursive: true, force: true }));
  integrationFixtures.renderCode = RENDER_FIXTURE;
  const params = { rootPath, fileId: "1", layerId: "1:1", featureName: "首页", target: "android-xml" as const };
  const tool = new GetCodeGeneratorTool();
  const a = parse(await tool.execute(params)).files;
  const b = parse(await tool.execute({ ...params, fileId: "2" })).files;
  const c = parse(await tool.execute({ ...params, featureName: "详情" })).files;
  assert.equal(new Set([a.layoutXml, b.layoutXml, c.layoutXml]).size, 3);
  assert.equal(new Set([a.assetManifest, b.assetManifest, c.assetManifest]).size, 3);
  assert.equal(parse(await tool.execute(params)).files.layoutXml, a.layoutXml);
  fs.writeFileSync(a.layoutXml, "manual");
  assert.equal((await tool.execute(params)).isError, true);
  assert.equal(fs.readFileSync(a.layoutXml, "utf8"), "manual");
});

test("Compose 与 iOS 交付原生资源，保留图层绑定、旧目录及独立清单", async (t) => {
  resetIntegrationFixtures();
  const rootPath = tmpProject();
  t.after(() => fs.rmSync(rootPath, { recursive: true, force: true }));
  const catalog = path.join(rootPath, "Assets.xcassets");
  fs.mkdirSync(catalog);
  const index = '{"info":{"author":"xcode","version":1}}';
  fs.writeFileSync(path.join(catalog, "Contents.json"), index);
  integrationFixtures.renderCode = {
    ...RENDER_FIXTURE, resources: {
      ...RENDER_FIXTURE.resources, img: { "banner.png": "https://example.com/banner.png" },
      assetNodes: { "icon_arrow.svg": ["1:2", "1:3"], "banner.png": ["1:4"] },
    },
  };
  t.mock.method(axios, "get", async () => ({ data: png }));
  const manifests = new Set<string>();
  for (const target of ["android-compose", "ios-uikit", "ios-swiftui"] as const) {
    const out = parse(await new GetCodeGeneratorTool().execute({ rootPath, fileId: "1", layerId: "1:1", target }));
    const manifest = JSON.parse(fs.readFileSync(out.files.assetManifest, "utf8"));
    manifests.add(out.files.assetManifest);
    assert.equal(manifest.summary.downloaded, 2, JSON.stringify(manifest.failedAssets));
    const icon = manifest.assets.find((a: any) => a.kind === "vector");
    assert.deepEqual(icon.nodeIds, ["1:2", "1:3"]);
    assert.equal(icon.resourceName, "icon_arrow");
    if (target === "android-compose") {
      assert.match(fs.readFileSync(icon.localPath, "utf8"), /^<vector/);
    } else {
      for (const item of manifest.assets) {
        const meta = JSON.parse(fs.readFileSync(path.join(path.dirname(item.localPath), "Contents.json"), "utf8"));
        assert.equal(meta.images[0].filename, path.basename(item.localPath));
        assert.equal(fs.readFileSync(item.localPath).toString("hex", 0, 8), "89504e470d0a1a0a");
      }
    }
  }
  assert.equal(fs.readFileSync(path.join(catalog, "Contents.json"), "utf8"), index);
  assert.equal(manifests.size, 3);
  assert.deepEqual(fs.readdirSync(path.join(rootPath, "src/main/res/layout")), []);
});

test("iOS 亚像素矢量等比采样，透明和超大资源不能登记成功", async (t) => {
  resetIntegrationFixtures();
  const rootPath = tmpProject();
  t.after(() => fs.rmSync(rootPath, { recursive: true, force: true }));
  const icon = (width: string, x: number) =>
    `<svg width="${width}" height="0.125" viewBox="0 0 0.25 0.125" xmlns="http://www.w3.org/2000/svg"><path d="M${x} 0h0.25v0.125H${x}Z" fill="#4080ff"/></svg>`;
  integrationFixtures.renderCode = {
    ...RENDER_FIXTURE, resources: { svg: {
      "small.svg": icon("0.25", 0), "empty.svg": icon("0.25", 2), "huge.svg": icon("500000", 0),
    }, assetNodes: { "small.svg": ["1:2"] }, img: {} },
  };
  for (const target of ["ios-uikit", "ios-swiftui"] as const) {
    const out = parse(await new GetCodeGeneratorTool().execute({ rootPath, fileId: "1", layerId: "1:2", target }));
    const manifest = JSON.parse(fs.readFileSync(out.files.assetManifest, "utf8"));
    assert.equal(manifest.summary.downloaded, 1);
    assert.equal(manifest.summary.failed, 2);
    const item = manifest.assets.find((a: any) => a.source === "small.svg");
    assert.deepEqual(item.nodeIds, ["1:2"]);
    const png = fs.readFileSync(item.localPath);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [8, 4]);
  }
});
