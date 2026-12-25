[![MseeP.ai Security Assessment Badge](https://mseep.net/pr/mastergo-design-mastergo-magic-mcp-badge.png)](https://mseep.ai/app/mastergo-design-mastergo-magic-mcp)

# MasterGo Magic MCP

[![MCP Toplist](https://mcptoplist.com/badge/glama%2Fmastergo-design%2Fmastergo-magic-mcp.svg)](https://mcptoplist.com/server/glama%2Fmastergo-design%2Fmastergo-magic-mcp)

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/mastergo-design/mastergo-magic-mcp)

MasterGo Magic MCP is a standalone MCP (Model Context Protocol) service designed to connect MasterGo design tools with AI models. It enables AI models to read MasterGo design files — DSL, sectioned page content, layer trees, SVG icons, metadata — and turn them into production-ready code.

## Key Features

- **Read design data**: DSL (`getDsl`), sectioned page content (`getDesignSections`), layer trees (`getPageLayers`), SVG icons (`extractSvg`), metadata (`getMeta`), design-to-code helpers (`getD2c` / `getC2d`)
- **Restore designs to code**: section-based full-page workflow with `applyDesign` to finalize generated code (real SVG/text data) and save it to disk
- **Slices & rendering**: `getExportList` / `downloadExportAssets` for 切图, `renderLayers` for PNG/JPG/WEBP rendering to local files
- **Token-saving output formats**: optional `json` / `yaml` / `tree` serialization on all design-data tools
- **OAuth login with auto-renewal**: one `--login` command, credentials stored locally and refreshed automatically (see [Authentication](#authentication-recommended-oauth-login)). Static `MG_MCP_TOKEN` credentials still work for private deployments and automation but are **not recommended for new setups** and will be **discontinued in a future release**.
- Runs directly with npx
- No external dependencies required, only Node.js environment needed

## Tutorial

- [https://mastergo.com/file/192644601973042](https://mastergo.com/file/192644601973042)

## Example Prompts

Once the MCP server is connected, you can use the following prompts in your AI chat:

**Extract SVG and preview in HTML:**

```
Extract SVG and preview in HTML: https://{domain}/file/{fileId}?layer_id={layerId}
```

**Restore a design to code:**

```
Restore design: https://{domain}/file/{fileId}?layer_id={layerId}
```

Replace `{domain}`, `{fileId}`, and `{layerId}` with your actual values. You can also use short links:

```
Restore design: https://{domain}/goto/{shortLink}
```

**Restore a design and save as an HTML file:**

```
Restore design, save as HTML file: https://{domain}/file/{fileId}?layer_id={layerId}
```

You can also use short links:

```
Restore design, save as HTML file: https://{domain}/goto/{shortLink}
```

## Usage

### Authentication (Recommended: OAuth Login)

Run the login command and open the printed link in your browser to approve access.

> **Using a remote endpoint (SSE / Streamable HTTP) instead of a local install?**
> See the remote server instructions in your client's section below — it supports both automatic OAuth discovery (client-managed token) and a static token header.

```bash
npx -y @mastergo/magic-mcp --login
```

- Sign in to MasterGo in your browser and confirm the authorization request.
- After approval, credentials are saved locally (`~/.config/mastergo-mcp/`, permission `0600`) and refresh automatically during use. Run `--login` again if the authorization expires or is revoked.
- Point your MCP client config at this package **without any token** (see the config snippets below). Multiple MCP clients share the same login.
- Useful variants:
  - `--url=https://mg.example.com` — replace `mg.example.com` with your deployment host. Credentials are stored per host.
  - `--scope="profile mcp:connect"` — override the requested scopes (see [Upgrading to new permissions](#upgrading-to-new-permissions)).
  - `--logout` — revoke the authorization server-side and delete local credentials.
  - `--status` / `--status --online` — show login state; `--online` also verifies the credential against the server.
  - Re-login after revocation — no client restart needed; the next request picks up the new credentials automatically.

> **Static tokens will be discontinued.** The static-token options described in this README — `--token`, `MG_MCP_TOKEN` / `MASTERGO_API_TOKEN` (and the legacy `MASTERGO_MCP_AUTH` modes), and the `x-mg-useraccesstoken` request header — still work today so existing setups do not break, but they are **not recommended** and will be **discontinued in a future release**. Use OAuth login (`--login`, or your client's OAuth discovery) for anything new, and migrate existing setups when you can.

**Already using `MG_MCP_TOKEN`?** It still works — nothing breaks today. If a local OAuth login also exists, the OAuth credential wins; `MASTERGO_MCP_AUTH=token` forces the static token. See [Token priority](#token-priority) and [Migrating from MG_MCP_TOKEN to OAuth login](#migrating-from-mg_mcp_token-to-oauth-login).

**Which method should I use?**

| Situation | Use |
|---|---|
| Hosted `mastergo.com`, or a deployment with OAuth discovery enabled | **OAuth login** (`--login`, or the client's OAuth discovery) — no token in any config |
| Private deployment whose server does not yet expose OAuth discovery endpoints | `MG_MCP_TOKEN` as a temporary stopgap until the server is upgraded |
| Headless CI / automation with no browser available | `MG_MCP_TOKEN` as a temporary stopgap |

OAuth login is the recommended and only forward-looking method. It requires the deployment to expose the OAuth device-authorization and discovery endpoints; the hosted `mastergo.com` service does. On a private deployment whose server does not expose those endpoints yet, `--login` cannot complete — use `MG_MCP_TOKEN` there temporarily, and switch to OAuth once the server is upgraded.

**Risk of staying on static tokens:** they are not recommended and will be discontinued in a future release. Static credentials also carry operational risks that OAuth login does not — see [Known limitations and risks](#known-limitations-and-risks).

#### How the credential stays valid

Two different lifetimes are involved — this is the most common source of confusion:

| | Access token | Authorization (refresh token) |
|---|---|---|
| Lifetime | `expires_in` | `refresh_token_expires_in` |
| What it means | a short-lived key attached to each request | how long your login survives **without being used** |
| What you do | nothing — it renews itself | nothing, as long as you use the tool now and then |

The CLI renews short-lived access tokens during use. Run `--status` to check the current credential and its expiry.

```
访问令牌到期时间：12/8/2026, 4:19:17 PM
授权状态：已登录（持续使用自动保持有效）
```

When the access token has expired, the next tool request will attempt renewal.

```
访问令牌到期时间：12/8/2026, 4:19:17 PM（当前已过期）
授权状态：已登录（access token 已到期，下次请求将尝试自动续期）
```

#### If something looks wrong

Run `--status --online` to check the selected credential against the server. This check does not renew the access token.

| Symptom | Meaning | Fix |
|---|---|---|
| `access token 已到期` | The access token has expired | Retry a tool call to trigger renewal. If renewal fails, run `--login` again |
| `401` after weeks of not using it | The authorization itself expired (idle too long) | `--login` again |
| `可能已在其他设备重新授权` | Logged in again on another machine — sessions are per account, not per device | `--login` on this machine to take it back |
| `--online` says invalid but local looks fine | The server revoked or rotated the token | `--login` again |

#### Upgrading to new permissions

Permissions are fixed **at login time** — a credential keeps the scopes it was issued with, and token refresh does not widen them. So when a new version of this package adds a capability that needs a new permission, an existing login does not pick that up automatically.

Upgrading is one command — **do not `--logout` first**:

```bash
npx -y @mastergo/magic-mcp --login
```

The CLI requests the **union** of what your current credential already holds and what this version supports, so:

| Situation | Result |
|---|---|
| New version adds a permission | Re-run `--login` → the new permission is added |
| Older CLI version re-login | Previously granted permissions are **kept**, never dropped |
| No change needed | Just keep using it — no action required |

No client restart is needed after re-login; the next request uses the new credential.

**If the server has not been updated yet**, `--login` falls back to the scopes the server does support and tells you which permissions are still missing:

```
提示：服务端暂不支持新权限（<new-scope>），已按 profile mcp:connect 登录。
      待服务端升级后重新 --login 即可获得完整权限（无需重启 MCP 客户端）。
```

Logging in still succeeds in this case — only the new permission is deferred until the server catches up.

To request an exact scope set instead of the union (advanced, e.g. read-only by choice or for troubleshooting), pass `--scope` explicitly:

```bash
npx -y @mastergo/magic-mcp --login --scope="profile mcp:connect"
```

An explicit `--scope` is used as-is: there is no union and no fallback, so an unsupported value fails loudly.

#### Token priority

Three auth modes, selected by `MASTERGO_MCP_AUTH`:

| Mode | Behaviour | When to use |
|---|---|---|
| `auto` (default) | Uses `MG_MCP_TOKEN` **only when no local OAuth credential is found for this host** | Almost everyone |
| `oauth` (alias `oauth_device`) | OAuth only — **never** uses `MG_MCP_TOKEN` | Policy: force the login path, fail rather than silently degrade |
| `token` | **Only** the token you configured (`MG_MCP_TOKEN`); any OAuth login is ignored | An automation account that must use a static token, or backing out to the old behaviour (not recommended; will be discontinued) |

What each combination actually does:

| Your setup | `auto` (default) | `oauth` | `token` |
|---|---|---|---|
| Logged in, no token configured | ✅ OAuth login | ✅ OAuth login | ❌ fails — token mode has nothing to use |
| Logged in, token also configured | ✅ OAuth login (login wins) | ✅ OAuth login | ⚠️ the configured token (login ignored) |
| Not logged in, token configured | ✅ the configured token | ❌ fails | ✅ the configured token |
| OAuth access token expired, static token configured | Renew OAuth | Renew OAuth | ✅ the configured token |
| OAuth renewal rejected, static token configured | ❌ request fails | ❌ request fails | ✅ the configured token |
| Neither | ❌ fails, tells you how to log in | ❌ fails, tells you how to log in | ❌ fails, tells you to configure a token |

In `auto` mode, an expired access token still belongs to the saved OAuth login. If renewal fails, the CLI returns the error and keeps that identity. Run `--login` again for the same host if the authorization has expired or been revoked.

Use `--status` to check the selected credential (`实际生效来源`). Set `MASTERGO_MCP_AUTH=oauth` to require OAuth even when no local login exists.

#### Migrating from MG_MCP_TOKEN to OAuth login

For **local stdio**, first upgrade the running server to a version with OAuth support. In `auto` mode you can keep your current token during verification.

1. If you set `MASTERGO_MCP_AUTH=token`, switch to `auto` or `oauth` and reload the server configuration.
2. Run `npx -y @mastergo/magic-mcp --login` and approve access. Use the same system user, host and auth mode as your MCP client.
3. Run `npx -y @mastergo/magic-mcp --status --online` and check for `oauth_device`. In the MCP client, call `getDsl` on a layer you can access and verify the returned design data.
4. Remove `--token`, `MG_MCP_TOKEN`, `MASTERGO_API_TOKEN` and any manual authentication header. Reload the configuration and verify the data again.

Local clients under the same system user share a login per host. Token renewal preserves cached data. Signing in again starts a separate cache. After logout, `auto` can use a remaining static token. Choose `oauth` to require a login.

For **remote OAuth**, remove the static header and authorize through the client. Local CLI login does not authorize a remote connector. Use `https://mastergo.com/mcp/xf/stream` for Trae CN.

#### Which environment am I talking to? (base URL resolution)

The API base URL comes from a three-level waterfall — the first non-empty value wins:

```ts
process.env.API_BASE_URL || --url <argv> || "https://mastergo.com"
```

| Priority | Source | Typical use |
|---|---|---|
| 1 | `API_BASE_URL` environment variable | MCP client `env` configs, CI |
| 2 | `--url <url>` / `--url=<url>` argument | Running the CLI by hand |
| 3 | Default `https://mastergo.com` | SaaS production fallback |

An empty string counts as unset and the waterfall continues.

Two consequences worth knowing:

- **Credentials are isolated per environment.** The credential file is `~/.config/mastergo-mcp/cred-<hash>.json` where `hash` = SHA-256 of the **host only** (scheme is ignored, port counts). So a staging deployment and production hold two independent logins. When checking a non-production login with `--status`, pass the same base URL (`API_BASE_URL=https://mg.example.com npx -y @mastergo/magic-mcp --status`, or `--url=...`), otherwise you are looking at the production credential and will see "本地凭证：无".
- **For non-default environments, always set the base URL explicitly.** Without `API_BASE_URL` (and without `--url`) everything silently falls back to production. Naming your config entry "dev" in the MCP client does nothing — the env value is what decides.

Note also that the auth layer (`--login` / `--status` / credential storage) passes the value through as-is, while the HTTP layer strips any path from it (requests always go to the origin). Keep the value to a bare origin (for example, `https://mg.example.com` or `https://mg.example.com:8443`) so both layers behave identically.

### Known limitations and risks

OAuth login is the recommended path, but it is newer than the static-token path. Read this before rolling it out to a team.

#### Static tokens (not recommended)

| Risk | Detail | Mitigation |
|---|---|---|
| Discontinuation | Static tokens will be removed in a future release; configs that rely on them will break at that point | Use OAuth login now, or migrate before upgrading past that release |
| Long-lived secret in plain config | A token in `mcpServers` args / env / a request header is stored in plain text and copied with the config file, shell history, screenshots and CI logs | Never commit configs containing tokens; rotate on any suspected exposure |
| No expiry, no revocation feedback | A leaked static token stays valid until manually regenerated; the client never learns it was revoked | Prefer OAuth, whose access token rotates roughly every 24 hours and can be revoked server-side |
| Per-account sharing | One token is typically shared by a whole team or CI job, so audit trails cannot distinguish individual users | Use one OAuth login per person |
| No automatic renewal | If the token is regenerated, every client config using it must be updated by hand | — |

#### OAuth login

| Risk | Detail | Mitigation |
|---|---|---|
| Requires server support | Private deployments must expose the OAuth discovery and device-authorization endpoints before `--login` or client-side discovery can work | Keep `MG_MCP_TOKEN` as a stopgap until the server is upgraded |
| Client-specific behaviour | Remote OAuth depends on the client implementing discovery correctly; not every MCP client does, and behaviour differs between releases | Check the per-client section; fall back to the static-header form where discovery is unavailable |
| Browser step required | Device flow needs a browser approval, so fully headless environments cannot complete it | Keep a static token for those cases until they can be replaced |
| Local credential file | Credentials live in `~/.config/mastergo-mcp/` with permission `0600`; anyone who can read that file (or runs as the same user, including other tools) can use the login | Treat the machine as trusted; use `--logout` on shared machines |
| Credential is per host | A login is bound to one host, so staging and production need separate logins | Pass the matching `--url` / `API_BASE_URL` when checking status |
| Permission changes need re-login | Scopes are fixed at login time and refresh does not widen them | Re-run `--login` after upgrading to a version that needs new permissions |

If a client shows *connected but every tool call fails*, check whether the deployment actually exposes OAuth discovery before assuming the token or scope is wrong.

### Obtaining MG_MCP_TOKEN (Alternative: Static Token)

> **Not recommended; will be discontinued.** Static tokens only exist for private deployments, headless CI, and automation that cannot complete a browser login — use them as a stopgap, not as the default. They will be discontinued in a future release, so plan the move to OAuth login. See [Known limitations and risks](#known-limitations-and-risks).

If you prefer a static token (e.g. for headless CI where browser login is not possible):

1. Visit https://mastergo.com
2. Enter personal settings
3. Click the Security Settings tab
4. Find the personal access token (this value is your `MG_MCP_TOKEN`)
5. Click to generate the token

### Permission Requirements

**Important**: If the tool is connected but returns a "no permission" error, please check the following conditions:

1. **Account Version Requirement**:
   - Requires **Team Edition** or higher MasterGo account
   - Personal free edition does not support MCP tool access

2. **File Location Requirement**:
   - Design files must be placed in **Team Projects**
   - Files in draft box cannot be accessed via MCP tools

### Command Line Options

```
npx @mastergo/magic-mcp [--token=YOUR_TOKEN] [--url=API_URL] [--rule=RULE_NAME] [--proxy=PROXY_URL] [--format=FORMAT] [--header "Key: Value"] [--debug] [--no-rule] [--no-prefix]
```

#### Login commands

These run as one-off commands in a terminal — they do not start an MCP server:

| Command | What it does |
|---|---|
| `--login` | Device-flow authorization: prints a link, you approve in the browser, credentials are saved locally. Re-running it also picks up new permissions (see [Upgrading to new permissions](#upgrading-to-new-permissions)) |
| `--logout` | Revokes the authorization on the server and deletes local credentials. Note: this is per account, so other machines using the same account will need to log in again |
| `--status` | Prints auth source, scopes, lifetime, and whether the login is still good |
| `--status --online` | Same as `--status`, plus a live check against the server |

`--login` accepts the same `--url` / `--proxy` / `--scope` options as the server command, so it works against private deployments and corporate proxies too.

#### Parameters:

- `--token=YOUR_TOKEN` (optional if logged in via `--login`): MasterGo API token for authentication. Not recommended (will be discontinued in a future release); use `--login` instead. When both exist, the OAuth credential file takes priority — see [Token priority](#token-priority).
- `--url=API_URL` (optional): API base URL. Resolution order: `API_BASE_URL` env → `--url` argument → default `https://mastergo.com` (see [Which environment am I talking to?](#which-environment-am-i-talking-to-base-url-resolution))
- `--rule=RULE_NAME` (optional): Add design rules to apply, can be used multiple times
- `--proxy=PROXY_URL` (optional): HTTP/HTTPS proxy URL (e.g., `http://127.0.0.1:7890`), also supports `HTTPS_PROXY` / `HTTP_PROXY` environment variables
- `--header "Key: Value"` (optional): Custom HTTP request header, can be used multiple times. **Quote the value** when it contains spaces. Remove custom authentication headers when using OAuth. Also settable via the `MG_EXTRA_HEADERS` environment variable as a JSON object (e.g. `MG_EXTRA_HEADERS='{"X-Custom":"val"}'`); CLI headers take precedence over env.
- `--format=FORMAT` (optional): Default output format for design-data tools — one of `json` (default), `yaml`, `tree`. An explicit per-call `format` tool parameter overrides this. Also settable via the `DEFAULT_FORMAT` environment variable.
- `--debug` (optional): Enable debug mode for detailed error information
- `--no-rule` (optional): Disable default rules
- `--no-prefix` (optional): Register tools without the `mcp__` name prefix (e.g. `getDsl` instead of `mcp__getDsl`). Some MCP clients (such as Grok Build) silently skip tools whose fully-qualified `server__tool` name contains more than one `__` separator — since the server is already prefixed, a `mcp__getDsl` tool name becomes `server__mcp__getDsl` and is dropped. Enable this flag for those clients. Also settable via the `MG_NO_PREFIX` environment variable (`1`/`true`/`yes`).

You can also use space-separated format for parameters:

```
npx @mastergo/magic-mcp --token YOUR_TOKEN --url API_URL --rule RULE_NAME --proxy PROXY_URL --format FORMAT --header "Key: Value" --debug
```

#### Environment Variables

Alternatively, you can use environment variables instead of command line arguments:

- `MG_MCP_TOKEN` or `MASTERGO_API_TOKEN`: MasterGo API token (in `auto`, used only when no local OAuth credential exists for this host — see [Token priority](#token-priority)). Not recommended and will be discontinued in a future release.
- `MASTERGO_MCP_AUTH`: Force a credential source — `auto` (default: OAuth login first, fall back to `MG_MCP_TOKEN` only when no local OAuth credential exists for this host) | `oauth` (OAuth only, never falls back) | `token` (only the configured static token). Also accepts the legacy variable name `MG_MCP_AUTH`. The `token` mode will be discontinued with static tokens.
- `API_BASE_URL`: API base URL — same resolution as `--url` (env takes priority over the argument; default `https://mastergo.com`). Credentials are isolated per environment, see [Which environment am I talking to?](#which-environment-am-i-talking-to-base-url-resolution)
- `RULES`: JSON array of rules (e.g., `'["rule1", "rule2"]'`)
- `DEFAULT_FORMAT`: Default output format for design-data tools (`json` | `yaml` | `tree`); the `--format` argument and an explicit per-call `format` tool parameter take precedence.
- `MG_NO_PREFIX`: Set to `1`/`true`/`yes` to register tools without the `mcp__` name prefix (the `--no-prefix` argument takes priority).
- `HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` / `http_proxy`: HTTP(S) proxy URL (the `--proxy` argument takes priority)

### Tool Output Format

The design-data tools accept an optional `format` parameter that controls how the payload is serialized: `mcp__getDesignSections`, `mcp__getDsl`, `mcp__getPageLayers`, `mcp__getExportList`, `mcp__downloadExportAssets`, `mcp__extractSvg`, `mcp__getMeta`, and `mcp__renderLayers`. It defaults to `json`, or to the value set via `--format` / `DEFAULT_FORMAT` (see [Command Line Options](#command-line-options)).

| Value | Description |
| --- | --- |
| `json` | **Default.** Compact JSON — useful when piping output into tools that expect JSON. Byte-identical to the prior behavior. |
| `yaml` | Fewer tokens than JSON for typical designs; applies to any payload. |
| `tree` | Experimental compact format. Structural keys (`id`, `name`, `type`) are encoded positionally on each node line, and style values stay deduplicated in a `globalVars` block. Designs with heavy style reuse see the largest token savings. |

The format is chosen per tool call by the AI model. To influence it, mention the desired format in your prompt, for example:

```
Restore design, use tree format: https://{domain}/file/{fileId}?layer_id={layerId}
```

Notes:

- `tree` only applies to node-tree payloads (objects carrying a `nodes` array — DSL, section DSL, layer trees). Non-tree payloads such as section lists, metadata, export/asset summaries, and error objects automatically fall back to JSON, so data is never mis-formatted.
- All formats round-trip without data loss. An invalid or omitted `format` value falls back to `json`.
- `mcp__renderLayers` uses a separate `imageFormat` parameter (`PNG`/`JPG`/`WEBP`) for the rendered image format; its `format` parameter controls output serialization only. The two are deliberately named apart to avoid ambiguity.
- The remaining tools (`mcp__getD2c`, `mcp__getC2d`, `mcp__getComponentLink`, the workflow tools, `mcp__applyDesign`, `mcp__getVersion`) do not take a `format` parameter.

### Installing via Smithery Marketplace

Smithery is an MCP server marketplace that makes it easy to install and manage MCP services.

1. Visit [Smithery Marketplace](https://smithery.ai/server/master/mastergo-magic-mcp-smithery)
2. Click the "Connect" or "Install" button
3. Select your MCP client (e.g., Claude Desktop, Cursor, etc.)
4. Follow the prompts to complete installation and configuration

### LINGMA Usage

Search for LINGMA in the VSCode extension marketplace and install it.

> The steps below use a static token. You can skip the token step entirely: run `npx -y @mastergo/magic-mcp --login` once in a terminal and approve in the browser — credentials are stored locally and shared by every stdio config without a token (see [Authentication](#authentication-recommended-oauth-login)).

<img src="https://github.com/mastergo-design/mastergo-magic-mcp/blob/main/images/image-20250507174245589.png" alt="image-20250507174245589" style="zoom:25%;" />

After logging in, click on [MCP tools] in the chat box.

<img src="https://github.com/mastergo-design/mastergo-magic-mcp/blob/main/images/image-20250507174511910.png" alt="image-20250507174511910" style="zoom:25%;" />

Click on [MCP Square] at the top to enter the MCP marketplace, find the MasterGo design collaboration tool and install it.

<img src="https://github.com/mastergo-design/mastergo-magic-mcp/blob/main/images/image-20250507174840456.png" alt="image-20250507174840456" style="zoom:25%;" />

After installation, check the launch command in MCP Servers and remove the token placeholder when using OAuth.

<img src="https://github.com/mastergo-design/mastergo-magic-mcp/blob/main/images/image-20250507175005364.png" alt="image-20250507175005364" style="zoom:25%;" />

Finally, switch the chat mode to agent mode in the chat interface.

<img src="https://github.com/mastergo-design/mastergo-magic-mcp/blob/main/images/image-20250507175107044.png" alt="image-20250507175107044" style="zoom:25%;" />

### cursor Usage

Cursor Mcp usage guide reference: https://docs.cursor.com/context/model-context-protocol#using-mcp-tools-in-agent

> Cursor has been renamed to **Grok Build**. The configs below apply to both — the OAuth flows were verified end-to-end on Grok Build.

You can configure the MCP server using either command line arguments or environment variables:

**Option 1: OAuth login (recommended — no token anywhere)**

Run `npx -y @mastergo/magic-mcp --login` once in a terminal, approve in the browser, then use:

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "command": "npx",
      "args": ["-y", "@mastergo/magic-mcp"],
      "env": {}
    }
  }
}
```

**Option 2: Static token via command line arguments**

> **Not recommended; will be discontinued:** the static credential still works for private deployments, CI, and automation, but it is not recommended and will be discontinued in a future release. Use the OAuth option above instead.

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "command": "npx",
      "args": [
        "-y",
        "@mastergo/magic-mcp",
        "--token=<YOUR_TOKEN>",
        "--url=https://mastergo.com"
      ],
      "env": {}
    }
  }
}
```

**Option 3: Static token via environment variables**

> **Not recommended; will be discontinued:** the static credential still works for private deployments, CI, and automation, but it is not recommended and will be discontinued in a future release. Use the OAuth option above instead.

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "command": "npx",
      "args": ["-y", "@mastergo/magic-mcp"],
      "env": {
        "MG_MCP_TOKEN": "<YOUR_TOKEN>",
        "API_BASE_URL": "https://mastergo.com"
      }
    }
  }
}
```

**Option 4: Remote server via Streamable HTTP (no local install)**

The MCP server can also run remotely, so nothing is installed locally.

If your MCP client supports OAuth discovery — verified end-to-end with Grok Build (formerly Cursor), Claude Code, Cline, Open Code, and WorkBuddy — add the remote endpoint **without a token header**. The client sends an unauthenticated request, follows the server's `401` + `WWW-Authenticate: Bearer resource_metadata="..."` challenge to discover the authorization server, opens the browser authorization page, exchanges the authorization code, and automatically renews the access token with the refresh token:

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "type": "http",
      "url": "https://mastergo.com/mcp/xf/sse"
    }
  }
}
```

**Standard-client discovery is deployment/configuration dependent:** the protected-resource and authorization-server metadata declare the authorization-code flow only after the corresponding server capability is enabled for that environment. If your client does not start browser authorization, use one of the static-header forms below instead.

> **Availability note (updated 2026-12-16):** OAuth discovery is now live on the hosted production service (`mastergo.com`) and verified end-to-end (device flow → SSE → revocation). The no-token discovery config below works there today. Self-hosted/private deployments expose the OAuth endpoints only after their server is upgraded — on an older deployment, use the static-header form instead.

If your MCP client does not support OAuth discovery, it cannot complete the browser flow itself. In that case a token can be supplied statically in the `x-mg-useraccesstoken` header — a static `MG_MCP_TOKEN` is preferable to an OAuth access token there because it does not expire after ~24 hours. An OAuth access token obtained through `--login` (`mgd-at-...`) also works in this header, but a client that cannot refresh it will stop working after ~24 hours until you replace the header value.

> **Not recommended; will be discontinued.** The static `x-mg-useraccesstoken` header keeps working as a fallback for clients that cannot do OAuth discovery, but it is not recommended and will be discontinued in a future release, like the other static-token options above.

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "type": "http",
      "url": "https://mastergo.com/mcp/xf/sse",
      "headers": {
        "x-mg-useraccesstoken": "<YOUR_TOKEN>"
      }
    }
  }
}
```

For the automatic-renewal, no-token-in-config experience with a client that does not perform OAuth discovery, use the local install (`Option 1`) with `--login`; the local CLI stores and refreshes its credential.
See [Obtaining MG_MCP_TOKEN](#obtaining-mg_mcp_token-alternative-static-token) for the static-token alternative.

### cline Usage

**Option 1: OAuth login (recommended — no token anywhere)**

Run `npx -y @mastergo/magic-mcp --login` once in a terminal, approve in the browser, then use:

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "command": "npx",
      "args": ["-y", "@mastergo/magic-mcp"],
      "env": {}
    }
  }
}
```

**Option 2: Static token via command line arguments**

> **Not recommended; will be discontinued:** the static credential still works for private deployments, CI, and automation, but it is not recommended and will be discontinued in a future release. Use the OAuth option above instead.

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "command": "npx",
      "args": [
        "-y",
        "@mastergo/magic-mcp",
        "--token=<YOUR_TOKEN>",
        "--url=https://mastergo.com"
      ],
      "env": {}
    }
  }
}
```

**Option 3: Static token via environment variables**

> **Not recommended; will be discontinued:** the static credential still works for private deployments, CI, and automation, but it is not recommended and will be discontinued in a future release. Use the OAuth option above instead.

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "command": "npx",
      "args": ["-y", "@mastergo/magic-mcp"],
      "env": {
        "MG_MCP_TOKEN": "<YOUR_TOKEN>",
        "API_BASE_URL": "https://mastergo.com"
      }
    }
  }
}
```

**Option 4: Remote server via Streamable HTTP (verified end-to-end)**

Add the remote endpoint **without a token header** — Cline performs OAuth discovery itself (DCR + PKCE) and stores and renews the token automatically. Add it either via the MCP panel (**Add Remote Server**) or in `cline_mcp_settings.json` (note Cline's type is camelCase `streamableHttp`):

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "type": "streamableHttp",
      "url": "https://mastergo.com/mcp/xf/sse",
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

On connect Cline shows *"This MCP server requires authentication to get started"* with an **Authenticate** button and opens the MasterGo authorization page in the browser; after approval it exchanges the code on a local callback (`127.0.0.1:<port>/mcp/oauth/callback`) and the panel turns green with all tools listed.

> **Availability note (updated 2026-12-16):** verified live on production `mastergo.com` end-to-end; discovery works there today. For clients without OAuth discovery support, a static `MG_MCP_TOKEN` header still works as a temporary fallback, but it is not recommended and will be discontinued in a future release.

### Open Code Usage

Open Code uses a `mcp` configuration block with `type: "local"` and `command` array.

With OAuth login (run `npx -y @mastergo/magic-mcp --login` once first, no token needed; the default base URL is `https://mastergo.com` so no `--url` is required):

```json
{
  "mcp": {
    "mastergo-magic-mcp": {
      "type": "local",
      "command": [
        "npx",
        "-y",
        "@mastergo/magic-mcp"
      ],
      "environment": {
        "NPM_CONFIG_REGISTRY": "https://registry.npmjs.org/"
      },
      "enabled": true
    }
  }
}
```

With a static token:

> **Not recommended; will be discontinued:** the static credential still works for private deployments, CI, and automation, but it is not recommended and will be discontinued in a future release. Use the OAuth option above instead.

```json
{
  "mcp": {
    "mastergo-magic-mcp": {
      "type": "local",
      "command": [
        "npx",
        "-y",
        "@mastergo/magic-mcp",
        "--token=<YOUR_TOKEN>",
        "--url=https://mastergo.com"
      ],
      "environment": {
        "NPM_CONFIG_REGISTRY": "https://registry.npmjs.org/"
      },
      "enabled": true
    }
  }
}
```

**Option 3: Remote server via Streamable HTTP (no local install, OAuth discovery)**

Open Code performs OAuth discovery itself (DCR + PKCE) and stores and renews the token automatically — verified end-to-end:

```bash
opencode mcp add mastergo-magic-mcp --url https://mastergo.com/mcp/xf/sse
```

or directly in `opencode.json`:

```json
{
  "mcp": {
    "mastergo-magic-mcp": {
      "type": "remote",
      "url": "https://mastergo.com/mcp/xf/sse"
    }
  }
}
```

> **Availability note (updated 2026-12-16):** verified live on production `mastergo.com` end-to-end; discovery works there today. For clients without OAuth discovery support, a static `MG_MCP_TOKEN` header still works as a temporary fallback, but it is not recommended and will be discontinued in a future release — see the remote-server Option 4 in each client's section.

### Claude Desktop Usage

Claude Desktop supports the remote OAuth flow through a **Custom Connector**. Add the production MCP endpoint in the app rather than placing the HTTP URL in `claude_desktop_config.json` (that file is for local stdio servers):

1. Open **Settings → Connectors**.
2. Select **Add custom connector**.
3. Set the connector name to `MasterGo Magic MCP` and the URL to `https://mastergo.com/mcp/xf/sse`.
4. Add the connector, then choose **Connect** / **Authorize** and approve the MasterGo request in the browser.
5. Confirm the connector shows **Connected** and its MCP tools are listed. Start a chat and call a tool such as `mcp__getVersion` to verify it responds.

This flow was verified on production on 2026-12-16: the connector completes OAuth authorization, connects, and lists its tools. No static token is needed. If the Custom Connector entry is unavailable in your Claude Desktop account, use Claude Code's HTTP transport below or one of the static-header configurations above.

### Claude Code Usage

**Option 1: OAuth login (stdio, recommended)**

Run `npx -y @mastergo/magic-mcp --login` once in a terminal, approve in the browser, then add a stdio server without any token:

```bash
claude mcp add mastergo-magic-mcp -- npx -y @mastergo/magic-mcp
```

**Option 2: Remote server via HTTP (verified end-to-end)**

```bash
claude mcp add --transport http mastergo-magic-mcp https://mastergo.com/mcp/xf/sse
```

Claude Code performs OAuth discovery itself (DCR + PKCE): `claude mcp list` shows `✘ Needs authentication` until you approve in the browser, then turns `✔ Connected` with all tools listed. In the VSCode extension the same flow is available from the MCP servers panel (Authenticate button); the OAuth callback lands on a local port (`localhost:<port>/callback`). Tokens are stored encrypted in the system keychain.

> **Availability note (updated 2026-12-16):** verified live on production `mastergo.com` end-to-end; discovery works there today. For clients without OAuth discovery support, a static `MG_MCP_TOKEN` header still works as a temporary fallback, but it is not recommended and will be discontinued in a future release.

### WorkBuddy Usage

**Option 1: OAuth login (stdio, recommended)**

Run `npx -y @mastergo/magic-mcp --login` once in a terminal, approve in the browser, then add a stdio server without any token:

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "command": "npx",
      "args": ["-y", "@mastergo/magic-mcp"],
      "env": {}
    }
  }
}
```

**Option 2: Remote server via Streamable HTTP (verified end-to-end)**

Add the remote endpoint without a token header. WorkBuddy's built-in OAuth manager follows the server's discovery challenge, opens the browser for authorization, and renews the token automatically (verified: browser approval → 13/13 tools enabled → tools callable):

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "type": "streamable-http",
      "url": "https://mastergo.com/mcp/xf/sse"
    }
  }
}
```

> **Note:** WorkBuddy reads `mcp.json` when a **session is created**. After editing the file, start a new session (restarting the app and resuming the old session does not pick up changes), then connect the server in the MCP panel and approve in the browser.
> **Availability note (updated 2026-12-16):** verified live on production `mastergo.com` end-to-end; discovery works there today. For clients without OAuth discovery support, a static `MG_MCP_TOKEN` header still works as a temporary fallback, but it is not recommended and will be discontinued in a future release.

### Trae Usage

**Use the `/mcp/xf/stream` endpoint, not `/mcp/xf/sse`.**

Trae picks its transport **before** sending any request, based only on the shape of the URL: a path ending in `/sse` is treated as the legacy HTTP+SSE transport, everything else as Streamable HTTP. On the legacy path Trae waits for JSON-RPC responses to arrive on a separate stream, while this server returns them in the POST response body — the connection authenticates successfully and then stalls until it times out.

`/mcp/xf/stream` is the same endpoint under a name that does not end in `/sse`, so Trae selects Streamable HTTP and OAuth works. Both paths serve identical content; `/mcp/xf/sse` remains available for clients already configured with it.

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "url": "https://mastergo.com/mcp/xf/stream"
    }
  }
}
```

**Steps:**

1. Open **MCP** in Trae's settings and add the server above (or edit `mcp.json` directly).
2. Because the URL differs from any previous entry, Trae treats it as a new server — **you must authorize again**. Stored credentials are keyed by URL, so an existing login will not carry over.
3. Approve in the browser, then confirm the server shows as connected with its tools listed.

> **Symptom reference:** if you see `SSE error: Non-200 status code (404)` or `Request timed out` after authorizing, the configured URL most likely still ends in `/sse`. Switch it to `/mcp/xf/stream` and re-authorize.
> **Current limitation:** this applies to Trae versions that select transport by URL name. If a future release implements standard Streamable HTTP negotiation, either endpoint will work.

#### Trae with a local (stdio) server

Trae's remote entry above is the recommended setup: Trae runs the whole OAuth flow itself and renews the token for you.

Trae can also launch this package as a **local stdio server**. In that mode **Trae does not do any OAuth** — its stdio config has no authentication step at all, and it never contacts an authorization server. Authorization is entirely this CLI's job: log in once on the machine, and every stdio client there shares the credential.

```json
{
  "mcpServers": {
    "mastergo-magic-mcp": {
      "command": "npx",
      "args": ["-y", "@mastergo/magic-mcp"]
    }
  }
}
```

**Steps:**

1. Log in once, in a terminal (not in Trae): `npx -y @mastergo/magic-mcp --login`. Add `--url=https://mg.example.com` for a non-default deployment, replacing `mg.example.com` with your host.
2. Add the config above. Run `--status` first if you want to confirm the login is what will be used.
3. Restart Trae (or reconnect the server in the MCP panel) and check the tools are listed.

**Keep these in mind:**

- **No token in the config.** The CLI reads the credential file itself (`~/.config/mastergo-mcp/cred-<hostHash>.json`, one per environment host). Adding an `MG_MCP_TOKEN` entry `env` block only creates a second, competing credential — see [Token priority](#token-priority).
- **The working directory is your home folder, not your project.** Trae starts stdio servers with `cwd` set to `$HOME`. Use absolute paths everywhere in `command` / `args`.
- **A self-hosted or other non-default deployment needs `--url` on the login *and* the server.** Credentials are keyed by host, so a login against `mg.example.com` is invisible to a server pointed at `mastergo.com`.
- **Upgrading this package does not upgrade an existing login's permissions.** Re-run `--login` after a version that adds scopes (no `--logout` needed).

#### What happens when you are not logged in

**With no local OAuth login and no static token, the MCP connection still works.** Trae still shows the server as connected and lists its tools — the MCP connection and the MasterGo login are separate things. A design-data call is what triggers the login check:

| Step | What happens |
|---|---|
| Start the server | `initialize` succeeds; the MCP connection is up |
| List tools | All tools are listed (including design-data tools) |
| Call a design-data tool, e.g. `getDsl` | Returns `isError: true` with an `auth_required` error, **not** an empty result and **not** a timeout |
| Call a local-only tool, e.g. `version_0_2_26` | Works normally — local tools do not need a login |
| Log in from a terminal | The **next call works without restarting Trae** |

Example response in `auto` mode for a self-hosted deployment. The login command includes the configured host.

```json
{
  "error": "auth_required",
  "message": "未登录：本机没有可用的 MasterGo 授权凭证（OAuth 未登录，也没有配置 token），工具无法访问设计数据 (Not authorized: no MasterGo credential — not logged in and no token configured)",
  "fix": "在终端运行一次登录命令后重试（无需重启 MCP 客户端）: npx -y @mastergo/magic-mcp --login --url=https://mg.example.com",
  "authMode": "auto",
  "baseUrl": "https://mg.example.com"
}
```

A one-line notice with the same login command is also written to **stderr**, which Trae forwards to its output panel.

In `MASTERGO_MCP_AUTH=oauth` mode, the error instead says that OAuth-only mode is set but the machine is not logged in. That mode never uses a static token, even if one is configured — see [Token priority](#token-priority).

## Project Structure

### src Directory

The `src` directory contains the core implementation of the MasterGo Magic MCP service:

- `index.ts`: Entry point of the application that initializes the MCP server, registers all tools, and holds the server instructions sent to clients
- `types.d.ts`: TypeScript type definitions for the project

#### src/auth

OAuth device-flow authorization (used by `--login` / `--logout` / `--status` and the stdio server):

- `auth-gate.ts`: Startup authorization check (a single stderr line, zero network) — makes "connected but not logged in" visible in server logs
- `cli-commands.ts`: CLI entry points for `--login` / `--logout` / `--status`, with RFC 8414 discovery and silent fallback when discovery is unavailable
- `credential-store.ts`: Local credential persistence (`~/.config/mastergo-mcp/cred-<hostHash>.json`, permission `0600`), isolated per host
- `device-flow.ts`: OAuth 2.1 device authorization flow (PKCE, token polling, refresh, revocation)
- `discovery.ts`: Authorization-server metadata discovery (RFC 8414) with fallback to well-known defaults
- `token-source.ts`: Credential source resolution and refresh scheduling (the `auto`, `oauth` and `token` modes)

#### src/tools

Contains implementations of MCP tools:

- `base-tool.ts`: Base class for all MCP tools
- `get-version.ts`: Server version and client info echo
- `get-design-sections.ts`: Paged, section-based design content retrieval (the primary tool for full-page restore)
- `get-page-layers.ts`: Layer-tree enumeration (also lists a document's pages)
- `get-dsl.ts`: DSL retrieval for a specific layer
- `get-d2c.ts` / `get-c2d.ts`: Design-to-code / component helpers
- `get-component-link.ts`: Component documentation from links
- `get-meta.ts`: Metadata and design rules
- `get-component-workflow.ts` / `get-flutter-workflow.ts`: Structured component development workflows (Vue/React and Flutter)
- `extract-svg.ts`: Standalone SVG icon extraction
- `apply-design.ts`: Finalizes generated design code — fills real SVG/text data from the design cache and writes the file to disk
- `get-export-list.ts` / `download-export-assets.ts`: Slices (切图) — export metadata list and downloading assets to local files
- `render-layers.ts`: Renders layers to PNG/JPG/WEBP files locally

#### src/utils

- `api.ts` / `api-401-retry.ts`: MasterGo API client with 401 retry and concurrent-refresh deduplication
- `format.ts`: Output-format support (`json` / `yaml` / `tree`) shared by the design-data tools
- `args.ts`: CLI argument parsing
- `host-detect.ts`: Base-URL / host resolution and per-host credential hashing
- `page-restore-tracker.ts`: Multi-layer page-restore progress tracking
- `security.ts`: Path-safety guards for tools that write files
- `tool-prefix.ts`: `mcp__` tool-name prefix handling (`--no-prefix`)

#### src/markdown

Contains markdown files with additional documentation:

- `meta.md`: Documentation about metadata structure and usage
- `component-workflow.md`: Component development workflow documentation guiding structured component development process
- `flutter-component-workflow.md`: Flutter variant of the component workflow

## Local Development

1. Run `yarn` and `yarn build` to install dependencies and build the code
2. Find the absolute path of `dist/index.js`
3. Add local MCP configuration. No token needed — run `npx -y @mastergo/magic-mcp --login` once in a terminal (credentials are stored per host, so your local build shares the same login). Passing `--token` still works but is not recommended (static tokens will be discontinued in a future release):

```json
{
  "mcpServers": {
    "mastergo-mcp-local": {
      "command": "node",
      "args": ["/path/to/dist/index.js"]
    }
  }
}
```

4. Restart your editor to ensure the local MCP is enabled

After successful execution, you can debug based on the local running results. You can build your own MCP service based on your modifications.

We welcome your code contributions and look forward to building MasterGo's MCP service together.

## License

ISC
