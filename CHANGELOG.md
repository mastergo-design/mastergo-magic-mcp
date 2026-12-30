# Changelog

> 本文件由 GitHub Releases 自动生成，请勿手动编辑；发版后由 CI（.github/workflows/publish.yml）自动更新。

## v0.3.3 (2026-12-30)

## What's Changed
* fix(mcp): 暂时下线切图查询、下载和图层截图工具 by @zhourui01 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/160

## New Contributors
* @zhourui01 made their first contribution in https://github.com/mastergo-design/mastergo-magic-mcp/pull/160

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.3.2...v0.3.3


## v0.3.2 (2026-12-25)

## What's Changed
* fix(cli): 限制分区请求并发并对队列满做一次退避重试 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/157
* fix(cli): 401 重试读盘竞态——他进程续期落盘夹缝中误报 unauthorized by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/158


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.3.1...v0.3.2


## v0.3.1 (2026-12-25)

## What's Changed
* fix(codegen): 隔离多端产物并按平台转码和交付原生资源 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/156


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.3.0...v0.3.1


## v0.3.0 (2026-12-25)

## What's Changed
* feat(auth): 支持本地 MCP OAuth 登录、自动续期与多客户端会话隔离 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/153
* feat(codegen): getCodeGenerator for Android/iOS code restoration (android-xml deterministic + Compose/SwiftUI/UIKit specs) by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/154


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.26...v0.3.0


## v0.2.26 (2026-12-01)

## What's Changed
* feat(identity): 宿主标识 short+raw 双字段（新平台免发版） by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/151
* feat(identity): 宿主标识 short+raw 双字段（新平台免发版） by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/152


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.25...v0.2.26


## v0.2.25 (2026-12-01)

## What's Changed
* feat(identity): 自报宿主标识（X-MG-Client 补 host= 段） by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/150


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.24...v0.2.25


## v0.2.24 (2026-11-28)

## What's Changed
* feat(identity): 请求头自报客户端身份（User-Agent + X-MG-Client） by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/149


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.23...v0.2.24


## v0.2.23 (2026-11-24)

## What's Changed
* fix(api): collect single-component documentLink into top-level aggregation (req 13982) by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/147
* feat(rate-limit): 429 错误转译为带退避指引的 rateLimited envelope by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/148


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.22...v0.2.23


## v0.2.22 (2026-11-20)

## What's Changed
* feat(prompt): 切图不可用时静默降级 SVG 还原，不再提示联系客服/加白名单 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/146


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.21...v0.2.22


## v0.2.21 (2026-11-19)

## What's Changed
* docs(prompt): tool 描述补 interactive 语义与 flowItems 限制（LLM 实际读到的这份） by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/145


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.20...v0.2.21


## v0.2.20 (2026-11-18)

## What's Changed
* feat(tools): 新增 mcp__renderLayers 任意图层截图（oncall 13887） by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/144


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.19...v0.2.20


## v0.2.19 (2026-11-18)

## What's Changed
* feat(get-page-layers): support fileId-only mode to list document pages by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/142
* fix(deps): bundle fast-uri 3.1.9 via yarn resolutions (Yarn v1 ignores npm overrides) by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/143


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.18...v0.2.19


## v0.2.18 (2026-11-16)

## What's Changed
* fix(tools): 未知参数校验失效——base-tool 只传 shape 被 SDK 剥离未知键 (issue #137) by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/139
* docs(prompt): add 10020 fallback guidance — restore slice nodes as normal layers by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/140


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.17...v0.2.18


## v0.2.17 (2026-11-12)

## What's Changed
* fix(slice): 消费 section list 下发的 slices，修正 scope 语义避免误导用 page id by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/138


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.16...v0.2.17


## v0.2.16 (2026-11-10)

## What's Changed
* feat(export): 新增 mcp__downloadExportAssets，把切图下载到用户本地目录 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/136


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.15...v0.2.16


## v0.2.15 (2026-11-05)

## What's Changed
* docs(prompt): 补 constraint / preserveRatio / blendMode 三级字段语义 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/133
* docs(prompt): 补 mask / maskVisible 蒙版语义（L4） by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/135
* feat(types): extractSvg 响应 svgs[] 项补充 layout 字段（L5a） by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/134


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.14...v0.2.15


## v0.2.14 (2026-11-04)

## What's Changed
* docs(prompt): flex item 契约改为 flexGrow/alignSelf，flex-shrink 由 flexGrow 派生 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/132
* fix(prompt): 同步 page_id=M 与空结果两分支契约（client ↔ server） by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/131


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.13...v0.2.14


## v0.2.13 (2026-11-03)

## What's Changed
* feat(prompt): 同步 MCP 链接透出教学——text 分段 link 与 interactive link by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/130
* feat(prompt): read typography from the styles table instead of guessing by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/129


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.12...v0.2.13


## v0.2.12 (2026-10-30)

## What's Changed
* feat(magic-mcp): auto-orchestrate multi-layer page restoration by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/128


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.11...v0.2.12


## v0.2.11 (2026-10-23)

## What's Changed
* fix(magic-mcp): preserve structured oversized-layer errors by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/127


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.10...v0.2.11


## v0.2.10 (2026-10-15)

## What's Changed
* fix(security): mitigate CVE-2026-15749/15750/15751 (path traversal & SSRF) by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/125


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.9...v0.2.10


## v0.2.9 (2026-08-25)

## What's Changed
* fix(get-d2c): 保留中文资源文件名并修正图片格式 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/118
* fix(release): 修复 npm 发布配置 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/119
* fix(ci): make yarn workflows reliable by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/120


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.8...v0.2.9


## v0.2.8 (2026-08-12)

## What's Changed
* Add MCP Toplist rank badge by @chrstphe in https://github.com/mastergo-design/mastergo-magic-mcp/pull/114
* feat: 新增 mcp__getPageLayers 客户端 tool by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/113

## New Contributors
* @chrstphe made their first contribution in https://github.com/mastergo-design/mastergo-magic-mcp/pull/114

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.7...v0.2.8


## v0.2.7 (2026-08-04)

## What's Changed
* feat: 支持 --no-prefix / MG_NO_PREFIX 无前缀工具名注册（兼容 Grok Build） by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/116


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.6...v0.2.7


## v0.2.6 (2026-07-21)

## What's Changed
* perf: fs 同步调用改异步 + 上传/响应大小上限保护 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/112


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.5...v0.2.6


## v0.2.5 (2026-07-19)

## What's Changed
* feat: svgKey → svgShortKey 同步更新，对齐 mcp-server 的短 key 方案 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/111


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.4...v0.2.5


## v0.2.4 (2026-07-15)

## What's Changed
* docs: update svgKey format examples to scoped S{si}:{name}|{nodeId} by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/110


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.3...v0.2.4


## v0.2.3 (2026-07-14)

## What's Changed
* fix: report actual package version in McpServer serverInfo by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/109
* feat: replace getDesignSvgs/Texts with applyDesign tool, strengthen section workflow & anti-hallucination rules by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/103


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.2...v0.2.3


## v0.2.2 (2026-07-01)

## What's Changed
* feat: add output format support for design data tools by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/99
* 支持自定义HTTP header头。fix issue #64 私有化部署后被内部网关拦截无法使用MCP的问题 by @superbear in https://github.com/mastergo-design/mastergo-magic-mcp/pull/100
* feat: custom HTTP headers (#64) + security hardening + dependency audit (0 vulnerabilities) by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/101
* feat(changelog): 基于 GitHub Releases 自动生成 CHANGELOG 并集成发版 CI by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/102
* Add Flutter component workflow support by @U2yyy in https://github.com/mastergo-design/mastergo-magic-mcp/pull/82
* fix(flutter): Flutter 工作流工具安全加固和正确性修复 by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/104

## New Contributors
* @superbear made their first contribution in https://github.com/mastergo-design/mastergo-magic-mcp/pull/100
* @U2yyy made their first contribution in https://github.com/mastergo-design/mastergo-magic-mcp/pull/82

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.1...v0.2.2


## v0.2.1 (2026-07-01)

## What's Changed
* feat(getDesignSections): enforce absolute positioning via per-section bbox and rootContainer by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/98


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.2.0...v0.2.1


## v0.2.0 (2026-07-01)

## What's Changed
* fix: replace colons in layer ids when generating image urls by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/95
* Add npm source and issue metadata by @wowsofine in https://github.com/mastergo-design/mastergo-magic-mcp/pull/96
* feat: add getDesignSvgs API and supporting tooling by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/87

## New Contributors
* @wowsofine made their first contribution in https://github.com/mastergo-design/mastergo-magic-mcp/pull/96

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.8...v0.2.0


### v0.1.9-alpha.0 (2026-07-01)

## What's Changed
* fix: replace colons in layer ids when generating image urls by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/95


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.8...v0.1.9-alpha.0


## v0.1.8 (2026-07-01)

## What's Changed
* fix: add prepare script for GitHub install by @lewis617 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/92
* refactor(proxy): use axios built-in proxy support, drop https-proxy-agent by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/93


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.7...v0.1.8


### v0.1.7-beta.0 (2026-07-01)

## What's Changed
* feat(tools): add support for source_layer_id parameter in API calls by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/84


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.6-beta.4...v0.1.7-beta.0


## v0.1.7 (2026-07-01)

## What's Changed
* feat(tools): add support for source_layer_id parameter in API calls by @muzi131313 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/84
* feat: add --proxy CLI argument support by @lewis617 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/91


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.6...v0.1.7


### v0.1.6-beta.4 (2026-07-01)

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.6-beta.3...v0.1.6-beta.4


### v0.1.6-beta.3 (2026-07-01)

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.6-beta.2...v0.1.6-beta.3


### v0.1.6-beta.2 (2026-07-01)

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.6-beta.1...v0.1.6-beta.2


### v0.1.6-beta.1 (2026-07-01)

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.6-beta.0...v0.1.6-beta.1


### v0.1.6-beta.0 (2026-07-01)

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.5...v0.1.6-beta.0


## v0.1.6 (2026-07-01)

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.5...v0.1.6


## v0.1.5 (2026-07-01)

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.4...v0.1.5


## v0.1.4 (2026-07-01)

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.2...v0.1.4


## v0.1.2 (2026-07-01)

## What's Changed
* fix: ssl error by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/56
* docs: update README and README.zh-CN to reflect new entry point for l… by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/57


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.1...v0.1.2


## v0.1.1 (2026-07-01)

## What's Changed
* feat: url parser improvement by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/49


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.1.0...v0.1.1


## v0.1.0 (2026-07-01)

## What's Changed
* refactor: remove bin directory and CLI script, update build process t… by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/46


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.6...v0.1.0


### v0.0.7-beta.0 (2026-07-01)

## What's Changed
* refactor: remove bin directory and CLI script, update build process t… by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/46


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.6...v0.0.7-beta.0


## v0.0.6 (2026-07-01)

## What's Changed
* fix: update short link description in GetDslTool by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/44


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.5...v0.0.6


## v0.0.5 (2026-07-01)

## What's Changed
* feat: support short link by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/42
* fix: description by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/43


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.4...v0.0.5


### v0.0.4-beta.11 (2026-07-01)

## What's Changed
* feature:增加env配置token选项 by @yansanmu90 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/27


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.4-beta.10...v0.0.4-beta.11


### v0.0.4-beta.10 (2026-07-01)

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.4-beta.9...v0.0.4-beta.10


### v0.0.4-beta.9 (2026-07-01)

## What's Changed
* feat: update Readme by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/21


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.4-beta.8...v0.0.4-beta.9


### v0.0.4-beta.8 (2026-07-01)

## What's Changed
* feat: generator handle svg by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/20


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.4-beta.7...v0.0.4-beta.8


### v0.0.4-beta.7 (2026-07-01)

## What's Changed
* update readme & add version by @yansanmu90 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/15
* feat: component set -> vue component by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/17


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.4-beta.6...v0.0.4-beta.7


### v0.0.4-beta.6 (2026-07-01)

## What's Changed
* update meta.md by @yansanmu90 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/14


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.4-beta.5...v0.0.4-beta.6


### v0.0.4-beta.5 (2026-07-01)

## What's Changed
* feature:增加meta能力 by @yansanmu90 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/13


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.4-beta.4...v0.0.4-beta.5


### v0.0.4-beta.4 (2026-07-01)

## What's Changed
* fix: improve error handling in GetDslTool by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/12


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.4-beta.3...v0.0.4-beta.4


### v0.0.4-beta.3 (2026-07-01)

## What's Changed
* feat: --rule args by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/5


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/compare/v0.0.4-beta.2...v0.0.4-beta.3


### v0.0.4-beta.2 (2026-07-01)

## What's Changed
* feat: getComponentLink by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/2
* feat: CICD by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/3
* fix: cd error by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/4


**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/commits/v0.0.4-beta.2


## v0.0.4 (2026-07-01)

## What's Changed
* feat: getComponentLink by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/2
* feat: CICD by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/3
* fix: cd error by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/4
* feat: --rule args by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/5
* fix: improve error handling in GetDslTool by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/12
* feature:增加meta能力 by @yansanmu90 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/13
* update meta.md by @yansanmu90 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/14
* update readme & add version by @yansanmu90 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/15
* feat: component set -> vue component by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/17
* feat: generator handle svg by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/20
* feat: update Readme by @Seann0824 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/21
* feature:增加env配置token选项 by @yansanmu90 in https://github.com/mastergo-design/mastergo-magic-mcp/pull/27
* Deployment: Dockerfile and Smithery config by @calclavia in https://github.com/mastergo-design/mastergo-magic-mcp/pull/30
* fix: tool命名兼容augment by @Luc-xz in https://github.com/mastergo-design/mastergo-magic-mcp/pull/36

## New Contributors
* @yansanmu90 made their first contribution in https://github.com/mastergo-design/mastergo-magic-mcp/pull/13
* @calclavia made their first contribution in https://github.com/mastergo-design/mastergo-magic-mcp/pull/30
* @Luc-xz made their first contribution in https://github.com/mastergo-design/mastergo-magic-mcp/pull/36

**Full Changelog**: https://github.com/mastergo-design/mastergo-magic-mcp/commits/v0.0.4


