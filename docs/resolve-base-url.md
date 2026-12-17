# resolveBaseUrl 的顺序与默认值说明

> 适用代码：`@mastergo/magic-mcp`（mastergo-magic-mcp PR #153 起）
> 涉及文件：`src/auth/token-source.ts`（resolveBaseUrl）、`src/utils/args.ts`（parseUrl）、`src/utils/api.ts`（getBaseUrl）、`src/auth/credential-store.ts`（hostHash）

## 一、解析顺序（三级瀑布）

```ts
// src/auth/token-source.ts:20
export function resolveBaseUrl(): string {
  return process.env.API_BASE_URL || parseUrl() || DEFAULT_BASE_URL;
}
export const DEFAULT_BASE_URL = "https://mastergo.com";
```

| 优先级 | 来源 | 取值方式 | 典型场景 |
|---|---|---|---|
| **1. 环境变量** | `API_BASE_URL` | 进程 env，原样取用（含空串跳过） | WorkBuddy/Cline 等 env 配置；CI |
| **2. 命令行参数** | `--url <url>` 或 `--url=<url>` | argv 逐个扫描，取**第一个**命中 | 手动跑 CLI（`--login`/`--status`） |
| **3. 默认值** | `https://mastergo.com` | 常量 `DEFAULT_BASE_URL` | SaaS 生产兜底 |

判定规则：**取第一个非空值**。`API_BASE_URL` 若存在但为空串，视为未设置，继续向下。

注意两点：

- `--url=` 后接空串会被 `split("=")[1]` 解析成 `""`，`parseUrl()` 返回空串时瀑布继续——所以 `--url=` 空值不会阻断 env 或默认值兜底（与 `||` 空串跳过语义一致）。
- argv 扫描同时支持空格分隔（`--url x`）与等号连接（`--url=x`）两种写法。

## 二、登录与工具使用相同的服务地址

登录、状态检查和工具请求都通过 `resolveBaseUrl()` 选择环境。未配置地址时默认使用 `https://mastergo.com`。

工具请求通过 `getBaseUrl()` 解析并缓存协议、主机名和端口。解析失败会报错，不会切换到其他环境。
自托管部署请填写完整的服务源地址（如 `https://mg.example.com:8443`），不要附加路径、查询参数或片段。

## 三、与凭证隔离的关系（hostHash）

凭证文件名 = `~/.config/mastergo-mcp/cred-<hostHash>.json`：

```ts
// src/auth/credential-store.ts:47
export function hostHash(baseUrl: string): string {
  const host = new URL(baseUrl).host;          // ⚠ 只取 host（不含 scheme、不含 path）
  return crypto.createHash("sha256").update(host).digest("hex").slice(0, 8);
}
```

- 输入是 auth 层 `resolveBaseUrl()` 的**原串**再取 host；
- host 含端口：`mg.example.com:8443` 与 `mg.example.com` 是**两份凭证**；
- `https://mg.example.com` 与 `mg.example.com` 的 host 相同 → **同一份凭证**（scheme 不参与 hash）；

**手写凭证文件的唯一正确姿势**：`new URL(baseUrl).host` 取 host 再 hash——带 scheme 算出来的 hash 是错的（实测踩坑：按含 scheme 算 hash，CLI 永远读不到该文件）。

## 四、`--status` 查看指定环境的凭证

`--status` 不带参数时按瀑布解析（通常是生产）。查非生产环境（staging/私有化）凭证：

```bash
# 方式一：env（与 WorkBuddy 配置里的值一致）
API_BASE_URL=https://mg.example.com npx -y @mastergo/magic-mcp --status

# 方式二：argv
npx -y @mastergo/magic-mcp --status --url=https://mg.example.com
```

"本地凭证：无（OAuth 未登录）"如果出现，先用上面方式确认是不是查错了环境——凭证按 host 隔离，**每个环境一份登录**。

## 五、WorkBuddy stdio 配置中的落点

```json
"mastergo-dev-oauth": {
  "command": "/opt/homebrew/bin/node",
  "args": ["/path/to/dist/index.js"],
  "env": {
    "API_BASE_URL": "https://mg.example.com",   // ← 优先级 1，唯一需要关心的
    "MG_OUTPUT_ROOT": "..."                        // 与 baseUrl 无关
  }
}
```

- env 设了 `API_BASE_URL` → argv 兜底和默认值都轮不到，行为确定；
- **不设 env 时** argv 是 `dist/index.js`（无 `--url`）→ 落到默认 `https://mastergo.com`，读**生产**凭证；
- 因此 dev 接入**必须**写 `API_BASE_URL`，只靠文件名里带 "dev" 没有意义。

## 六、速查表

| 场景 | baseUrl 由谁决定 | 凭证文件 |
|---|---|---|
| WorkBuddy env 配置 | `API_BASE_URL`（优先级 1） | hash(`URL().host`)[:8] |
| 终端 `--login --url=x` | argv（优先级 2） | 同上 |
| 终端裸 `--login` | 默认 `https://mastergo.com` | hash(`mastergo.com`)[:8] |
| `API_BASE_URL` 带路径 | auth 层原串参与 hash；api 层 strip path | ⚠ 两层不一致，**避免** |
| host 带端口 | 端口参与 hash 与请求 | 独立凭证 |
