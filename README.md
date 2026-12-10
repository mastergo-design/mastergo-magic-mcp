# MasterGo Magic MCP

[![MCP Toplist](https://mcptoplist.com/badge/glama%2Fmastergo-design%2Fmastergo-magic-mcp.svg)](https://mcptoplist.com/server/glama%2Fmastergo-design%2Fmastergo-magic-mcp)

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/mastergo-design/mastergo-magic-mcp)

MasterGo Magic MCP is a standalone MCP (Model Context Protocol) service designed to connect MasterGo design tools with AI models. It enables AI models to directly retrieve DSL data from MasterGo design files.

## Key Features

- Retrieves DSL data from MasterGo design files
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

No token needed. Run the login command once — a browser window opens, you approve, done:

> **Using a remote endpoint (SSE / Streamable HTTP) instead of a local install?**
> Jump to [Option 4: Remote server via Streamable HTTP](#option-4-remote-server-via-streamable-http-no-local-install) in your client's section below — it supports both automatic OAuth discovery (client-managed token) and a static token header.

```bash
npx -y @mastergo/magic-mcp --login
```

- A verification link and a user code are printed; opening the link in a browser where you are logged in to MasterGo is enough (the code is a fallback if the link opens elsewhere).
- After approval, credentials are saved locally (`~/.config/mastergo-mcp/`, permission `0600`) and **refresh automatically** — as long as you keep using the tool, the login stays valid; only after a long idle period (~30 days) do you need to `--login` again.
- Point your MCP client config at this package **without any token** (see the config snippets below). Multiple MCP clients share the same login.
- Useful variants:
  - `--url=https://<your-mastergo-host>` — for non-default environments (private deployment, etc.); credentials are stored per-host.
  - `--scope="profile mcp:connect"` — override the requested scopes (see [Upgrading to new permissions](#upgrading-to-new-permissions)).
  - `--logout` — revoke the authorization server-side and delete local credentials.
  - `--status` / `--status --online` — show login state; `--online` also verifies the credential against the server.
  - Re-login after revocation — no client restart needed; the next request picks up the new credentials automatically.

**Already have a personal access token?** PAT keeps working exactly as before — nothing to migrate. If both exist, the OAuth credential wins; `MASTERGO_MCP_AUTH=pat` forces PAT-only. See [Token priority](#token-priority).

#### How the credential stays valid

Two different lifetimes are involved — this is the most common source of confusion:

| | Access token | Authorization (refresh token) |
|---|---|---|
| Lifetime | ~24 hours | long (configurable per deployment, 30 days by default) |
| What it means | a short-lived key attached to each request | how long your login survives **without being used** |
| What you do | nothing — it renews itself | nothing, as long as you use the tool now and then |

So "the access token expires in 24 hours" does **not** mean you log in every day. Every request picks up a fresh key automatically; only a long idle period (30 days by default) requires `--login` again. `--status` prints both:

```
凭证详情：access token 约 24h 轮换（12/8/2026, 4:19:17 PM 前自动续期）
授权状态：已登录（持续使用自动保持有效）
```

If the access token happens to be past its time when you check, the same command says so without alarming you — the login is still fine:

```
凭证详情：access token 约 24h 轮换（当前已过期，将在下次请求时自动续期）
授权状态：已登录（access token 已到期，自动续期会在下次请求时完成，无需操作）
```

#### If something looks wrong

Run `--status --online` first — it tells you which credential is actually in effect and re-checks it against the server.

| Symptom | Meaning | Fix |
|---|---|---|
| `授权状态：已到期` | The access token lapsed, but the login is still good | Do nothing — the next request renews it automatically |
| `401` after weeks of not using it | The authorization itself expired (idle too long) | `--login` again |
| `可能已在其他设备重新授权` | Logged in again on another machine — sessions are per account, not per device | `--login` on this machine to take it back |
| `--online` says invalid but local looks fine | The server revoked or rotated the token | `--login` again |

#### Upgrading to new permissions

Permissions are fixed **at login time** — a credential keeps the scopes it was issued with, and token refresh does not widen them. So when a new version of this package can do more (for example, writing back to the canvas), an existing login does not pick that up automatically.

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
提示：服务端暂不支持新权限（mcp:write），已按 profile mcp:connect 登录。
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
| `auto` (default) | OAuth credential file first; falls back to PAT when there is no valid credential (never logged in, or the credential expired) | Almost everyone |
| `oauth` (alias `oauth_device`) | OAuth only — no PAT fallback | Policy: force the OAuth path |
| `pat` | PAT only — OAuth credentials are ignored | Backing out to the old behaviour, or an automation account that must use a static token |

Two things worth knowing about `auto`:

- **An existing OAuth login wins over `MG_MCP_TOKEN`.** This is deliberate: a leftover `MG_MCP_TOKEN` in your shell must not silently override a login you just completed. Use `MASTERGO_MCP_AUTH=pat` if you really want the PAT.
- **An expired OAuth credential falls back to PAT rather than failing.** If you have both and the login lapses, requests keep working — `--status` will show the PAT is in effect.

`--status` always prints the source actually in effect (`实际生效来源`), so you never have to guess.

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

- **Credentials are isolated per environment.** The credential file is `~/.config/mastergo-mcp/cred-<hash>.json` where `hash` = SHA-256 of the **host only** (scheme is ignored, port counts). So a staging deployment and production hold two independent logins. When checking a non-production login with `--status`, pass the same base URL (`API_BASE_URL=https://private.mastergo.com npx -y @mastergo/magic-mcp --status`, or `--url=...`), otherwise you are looking at the production credential and will see "本地凭证：无".
- **For non-default environments, always set the base URL explicitly.** Without `API_BASE_URL` (and without `--url`) everything silently falls back to production. Naming your config entry "dev" in the MCP client does nothing — the env value is what decides.

Note also that the auth layer (`--login` / `--status` / credential storage) passes the value through as-is, while the HTTP layer strips any path from it (requests always go to the origin). Keep the value to a bare origin (`https://<host>`, optionally with port) so both layers behave identically.

### Obtaining MG_MCP_TOKEN (Alternative: Personal Access Token)

If you prefer a static token (e.g. for headless CI where browser login is not possible):

1. Visit https://mastergo.com
2. Enter personal settings
3. Click the Security Settings tab
4. Find the personal access token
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
npx @mastergo/magic-mcp --token=YOUR_TOKEN [--url=API_URL] [--rule=RULE_NAME] [--proxy=PROXY_URL] [--format=FORMAT] [--header "Key: Value"] [--debug] [--no-rule] [--no-prefix]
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

- `--token=YOUR_TOKEN` (optional if logged in via `--login`): MasterGo API token for authentication. When both exist, the OAuth credential file takes priority — see [Token priority](#token-priority).
- `--url=API_URL` (optional): API base URL. Resolution order: `API_BASE_URL` env → `--url` argument → default `https://mastergo.com` (see [Which environment am I talking to?](#which-environment-am-i-talking-to-base-url-resolution))
- `--rule=RULE_NAME` (optional): Add design rules to apply, can be used multiple times
- `--proxy=PROXY_URL` (optional): HTTP/HTTPS proxy URL (e.g., `http://127.0.0.1:7890`), also supports `HTTPS_PROXY` / `HTTP_PROXY` environment variables
- `--header "Key: Value"` (optional): Custom HTTP request header, can be used multiple times. **Quote the value** when it contains spaces. Custom headers override the defaults — including `Content-Type` and the auth token — so match the default key exactly when overriding. Also settable via the `MG_EXTRA_HEADERS` environment variable as a JSON object (e.g. `MG_EXTRA_HEADERS='{"X-Custom":"val"}'`); CLI headers take precedence over env.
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

- `MG_MCP_TOKEN` or `MASTERGO_API_TOKEN`: MasterGo API token (only used when no valid OAuth credential exists — see [Token priority](#token-priority))
- `MASTERGO_MCP_AUTH`: Force a credential source — `auto` (default: OAuth credential file first, fall back to PAT) | `oauth` (OAuth only, no PAT fallback) | `pat` (PAT only, ignore OAuth credentials). Also accepts the legacy alias `MG_MCP_AUTH`.
- `API_BASE_URL`: API base URL — same resolution as `--url` (env takes priority over the argument; default `https://mastergo.com`). Credentials are isolated per environment, see [Which environment am I talking to?](#which-environment-am-i-talking-to-base-url-resolution)
- `RULES`: JSON array of rules (e.g., `'["rule1", "rule2"]'`)
- `DEFAULT_FORMAT`: Default output format for design-data tools (`json` | `yaml` | `tree`); the `--format` argument and an explicit per-call `format` tool parameter take precedence.
- `MG_NO_PREFIX`: Set to `1`/`true`/`yes` to register tools without the `mcp__` name prefix (the `--no-prefix` argument takes priority).
- `HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` / `http_proxy`: HTTP(S) proxy URL (the `--proxy` argument takes priority)

### Tool Output Format

The design-data tools (`mcp__getDesignSections`, `mcp__getDsl`, `mcp__getDesignSvgs`, `mcp__getDesignTexts`, `mcp__extractSvg`, `mcp__getMeta`) accept an optional `format` parameter that controls how the payload is serialized. It defaults to `json`, or to the value set via `--format` / `DEFAULT_FORMAT` (see [Command Line Options](#command-line-options)).

| Value | Description |
| --- | --- |
| `json` | **Default.** Compact JSON — useful when piping output into tools that expect JSON. Byte-identical to the prior behavior. |
| `yaml` | Fewer tokens than JSON for typical designs (flat layouts with repeated values benefit most). |
| `tree` | Experimental compact format. Structural keys (`id`, `name`, `type`) are encoded positionally on each node line, and style values stay deduplicated in a `globalVars` block. Designs with heavy style reuse see the largest token savings. |

The format is chosen per tool call by the AI model. To influence it, mention the desired format in your prompt, for example:

```
Restore design, use tree format: https://{domain}/file/{fileId}?layer_id={layerId}
```

Notes:

- `tree` applies to all six tools' responses: `mcp__getDesignSections` (section list and per-section DSL), `mcp__getDsl`, `mcp__getDesignSvgs`, `mcp__getDesignTexts`, `mcp__extractSvg`, and `mcp__getMeta`. `mcp__getMeta` falls back to JSON under `tree` because its `rules` field is markdown (the tree layout would corrupt the markdown's headings/code blocks); other payloads render as tree. Truly unknown shapes also fall back to JSON — no data is ever mis-formatted.
- For `mcp__getDesignTexts`, `json` is recommended for maximum verbatim-text fidelity — though all formats round-trip without data loss.
- All formats round-trip without data loss. An invalid or omitted `format` value falls back to `json`.

### Installing via Smithery Marketplace

Smithery is an MCP server marketplace that makes it easy to install and manage MCP services.

#### Method 1: Install via Smithery Website

1. Visit [Smithery Marketplace](https://smithery.ai/server/master/mastergo-magic-mcp-smithery)
2. Click the "Connect" or "Install" button
3. Select your MCP client (e.g., Claude Desktop, Cursor, etc.)
4. Follow the prompts to complete installation and configuration

### LINGMA Usage

Search for LINGMA in the VSCode extension marketplace and install it.

<img src="https://github.com/mastergo-design/mastergo-magic-mcp/blob/main/images/image-20250507174245589.png" alt="image-20250507174245589" style="zoom:25%;" />

After logging in, click on [MCP tools] in the chat box.

<img src="https://github.com/mastergo-design/mastergo-magic-mcp/blob/main/images/image-20250507174511910.png" alt="image-20250507174511910" style="zoom:25%;" />

Click on [MCP Square] at the top to enter the MCP marketplace, find the MasterGo design collaboration tool and install it.

<img src="https://github.com/mastergo-design/mastergo-magic-mcp/blob/main/images/image-20250507174840456.png" alt="image-20250507174840456" style="zoom:25%;" />

After installation, go back to [MCP Servers], and edit our MCP service to replace it with your own MasterGo token.

<img src="https://github.com/mastergo-design/mastergo-magic-mcp/blob/main/images/image-20250507175005364.png" alt="image-20250507175005364" style="zoom:25%;" />

Finally, switch the chat mode to agent mode in the chat interface.

<img src="https://github.com/mastergo-design/mastergo-magic-mcp/blob/main/images/image-20250507175107044.png" alt="image-20250507175107044" style="zoom:25%;" />

### cursor Usage

Cursor Mcp usage guide reference: https://docs.cursor.com/context/model-context-protocol#using-mcp-tools-in-agent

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

If your MCP client supports OAuth discovery (for example, newer Cursor or Claude Desktop versions), add the remote endpoint **without a token header**. The client sends an unauthenticated request, follows the server's `401` + `WWW-Authenticate: Bearer resource_metadata="..."` challenge to discover the authorization server, opens the browser authorization page, exchanges the authorization code, and automatically renews the access token with the refresh token:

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

> **Availability note:** the OAuth-discovery flow (no-token config) is currently verified on internal/staging deployments only. On the production SaaS (`mastergo.com`), the discovery endpoints are not yet enabled — use the static-header form below (a PAT is recommended) until discovery support ships there.

If your MCP client does not support OAuth discovery, it cannot complete the browser flow itself. In that case provide a token statically in the `x-mg-useraccesstoken` header. A personal access token (PAT) is the recommended static credential because it does not have the OAuth access token's ~24-hour lifetime. An OAuth access token obtained through `--login` (`mgd-at-...`) also works in this header, but a client that cannot refresh it will stop working after ~24 hours until you replace the header value.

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
See [Obtaining MG_MCP_TOKEN](#obtaining-mg_mcp_token-alternative-personal-access-token) for the PAT alternative.

### cline Usage

**Option 1: OAuth login (recommended — no token anywhere)**

Run `npx -y @mastergo/magic-mcp --login` once in a terminal, approve in the browser, then use:

```json
{
  "mcpServers": {
    "@master/mastergo-magic-mcp": {
      "command": "npx",
      "args": ["-y", "@mastergo/magic-mcp"],
      "env": {}
    }
  }
}
```

**Option 2: Static token via command line arguments**

```json
{
  "mcpServers": {
    "@master/mastergo-magic-mcp": {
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

```json
{
  "mcpServers": {
    "@master/mastergo-magic-mcp": {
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

> **Remote Streamable HTTP supports OAuth discovery in clients that implement it.** Add `https://mastergo.com/mcp/xf/sse` without a token header, and the client follows the server's OAuth discovery/authorization flow and refreshes the access token itself. For clients without OAuth discovery, use the static `x-mg-useraccesstoken` header described in [Remote server via Streamable HTTP](#option-4-remote-server-via-streamable-http-no-local-install); a PAT is recommended for a long-lived static credential, while an OAuth access token from `--login` works but expires in ~24 hours unless the client can refresh it. See [Remote server via Streamable HTTP](#option-4-remote-server-via-streamable-http-no-local-install).
> **Availability note:** the discovery flow is currently verified on internal/staging deployments only; on production `mastergo.com` use the static-header form (PAT recommended).

### Open Code Usage

Open Code uses a `mcp` configuration block with `type: "local"` and `command` array.

With OAuth login (run `npx -y @mastergo/magic-mcp --login` once first, no token needed):

```json
{
  "mcp": {
    "mastergo-magic-mcp": {
      "type": "local",
      "command": [
        "npx",
        "-y",
        "@mastergo/magic-mcp",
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

With a static token:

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

## Project Structure

### src Directory

The `src` directory contains the core implementation of the MasterGo Magic MCP service:

- `index.ts`: Entry point of the application that initializes the MCP server and registers all tools
- `http-util.ts`: Utility for handling HTTP requests to the MasterGo API
- `types.d.ts`: TypeScript type definitions for the project

#### src/tools

Contains implementations of MCP tools:

- `base-tool.ts`: Base class for all MCP tools
- `get-dsl.ts`: Tool for retrieving DSL (Domain Specific Language) data from MasterGo design files
- `get-component-link.ts`: Tool for retrieving component documentation from links
- `get-meta.ts`: Tool for retrieving metadata information
- `get-component-workflow.ts`: Tool providing structured component development workflow for Vue and React components, generating workflow files and component specifications

#### src/markdown

Contains markdown files with additional documentation:

- `meta.md`: Documentation about metadata structure and usage
- `component-workflow.md`: Component development workflow documentation guiding structured component development process

## Local Development

1. Run `yarn` and `yarn build` to install dependencies and build the code
2. Find the absolute path of `dist/index.js`
3. Add local MCP configuration with your token

```json
"mastergo-mcp-local": {
  "command": "node",
  "args": [
    "absolute/path/to/dist/index.js",
    "--token=mg_xxxxxx",
    "--url=https://mastergo.com",
    "--debug"
  ],
  "env": {}
},
```

4. Restart your editor to ensure the local MCP is enabled

After successful execution, you can debug based on the local running results. You can build your own MCP service based on your modifications.

We welcome your code contributions and look forward to building MasterGo's MCP service together.

## License

ISC
