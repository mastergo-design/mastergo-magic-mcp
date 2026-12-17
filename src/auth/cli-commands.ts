/**
 * CLI 子命令实现：--login / --logout / --status。
 *
 * 硬约束（多设备互踢防护）：
 *   - 任何 401 后**禁止**自动重新发起设备流——只提示，由人决定是否重新 --login；
 *   - --logout 文案是 client_wide 语义，**禁止写「仅本设备」**；
 *   - 5xx 撤销失败 → 本地凭证保留、提示可重试（不做「假撤销」）。
 */
import { randomUUID } from "node:crypto";
import axios from "axios";
import {
  loadCredential,
  saveCredential,
  deleteCredential,
  withCredentialLock,
  warnCredentialPermissionsIfWindows,
  CLIENT_ID,
  CRED_SCHEMA_VERSION,
  type CredentialFile,
} from "./credential-store";
import {
  startDeviceFlow, pollForToken, revokeGrant, OAuthError,
  defaultPoster, defaultEndpoints, type OAuthEndpoints,
} from "./device-flow";
import {
  discoverEndpoints, chooseEndpoints, defaultFetcher, type MetadataFetcher,
} from "./discovery";
import { resolveBaseUrl, resolveAuthMode, resolveAccessToken, patToken, isExpired, authModeInput, DEFAULT_BASE_URL } from "./token-source";
import { parseClientName, parseScope } from "../utils/args";

/**
 * CLI 主动路径的端点解析：先试 AS 元数据发现，失败静默回落硬编码。
 * 发现是增强不是依赖——服务端还没上元数据（私有化旧版）时登录/登出照常工作。
 * fetcher 注入仅为单测用，生产走默认实现。
 */
async function resolveCliEndpoints(
  baseUrl: string,
  fetcher: MetadataFetcher = defaultFetcher
): Promise<OAuthEndpoints> {
  const discovered = await discoverEndpoints(baseUrl, fetcher);
  return chooseEndpoints(discovered, defaultEndpoints(baseUrl));
}

/** --logout 成功文案（client_wide 语义）。 */
export const LOGOUT_SUCCESS_TEXT = "已撤销该客户端的授权；同一账号的其它设备需重新 --login";
/** 一期只读：写相关参数直接拒绝。 */
export const WRITE_NOT_AVAILABLE_TEXT = "写权限将在后续版本开放，当前仅支持只读授权。";
/** 401 终态提示（禁止自动重授权——多设备互踢成环防护）。 */
export const RELOGIN_HINT_TEXT = "可能已在其他设备重新授权，请重新 --login";
/**
 * 登录成功的「授权保持」说明。
 * ⚠ 用户视角的「有效期」是授权关系（refresh token，滑动续期），不是 24h 的 access token。
 * 曾经直白打印「access token 有效期至：<明天>」，多轮用户反馈被误读成「授权一天就过期」。
 */
export function loginKeepText(refreshExpiresIn: number): string {
  // 服务端透出了真实 RT TTL → 按天数表述（<2 天按小时，避免「约 0 天」）；
  // 旧版本服务端（缺省）→ 不猜数字，模糊表述。
  if (refreshExpiresIn >= 2 * 86400) {
    const days = Math.round(refreshExpiresIn / 86400);
    return `授权状态：已登录。只要持续使用，授权会自动保持有效；连续约 ${days} 天不使用后需要重新 --login。`;
  }
  return "授权状态：已登录。只要持续使用，授权会自动保持有效；长期不使用后需要重新 --login。";
}

/**
 * 本版本 CLI 期望的 scope 全集（**升级时在此追加，永不删减**）。
 *
 * 语义：实际申请的 scope = union(已有凭证的 scopes, 本全集)。
 * - 只增不减 → 回退到旧版 CLI 重新登录不会把已获得的权限覆盖掉（多机防缩水）
 * - 新增权限 → 老用户升级后重新 --login 即自动获得，不必先 --logout
 *
 * ⚠ scope 只在登录那一刻决定（服务端 Refresh 沿用 grant 的 scopes），所以升级
 * 后**主动 --login 一次**即可生效，无需等 RT 过期、也无需重启 MCP 客户端。
 */
export const CLI_SCOPES = ["profile", "mcp:connect"];

/**
 * 计算本次 --login 要申请的 scope。
 *
 * 优先级：--scope 显式指定 > union(已有凭证 scopes, CLI_SCOPES)。
 * union 是「只增不减」语义——既防多机回退缩水，又能让升级新增的权限自动生效。
 */
export function resolveLoginScopes(explicit: string[] | undefined, existing: string[] | undefined): string[] {
  if (explicit && explicit.length > 0) return explicit;
  return dedupeScopes([...(existing ?? []), ...CLI_SCOPES]);
}

export function dedupeScopes(input: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const scope = raw.trim();
    if (!scope || seen.has(scope)) continue;
    seen.add(scope);
    out.push(scope);
  }
  return out.sort();
}

/**
 * scope 降级的兜底候选集。
 *
 * 触发条件：服务端不支持 CLI_SCOPES 里的新增权限（升级窗口期）。返回的候选必须
 * 是「服务端一定认识」的子集——取已有凭证的 scopes（它们上一轮登录成功过），
 * 再并上 old 只读最小集；显式 --scope 时不降级（用户意图明确，失败就该报错）。
 *
 * 返回 null 表示不降级（没有可回退的子集，或本来就是降级后的集合）。
 */
const LEGACY_MINIMAL_SCOPES = ["profile", "mcp:connect"];

export function downgradeScopes(
  attempted: string[],
  existing: string[] | undefined,
  explicit: string[] | undefined
): string[] | null {
  if (explicit && explicit.length > 0) return null;
  const fallback = dedupeScopes([...(existing ?? []), ...LEGACY_MINIMAL_SCOPES]);
  // 与本次尝试完全相同 → 降级没有意义，直接让原始错误冒出去
  if (fallback.length === attempted.length && fallback.every((x, i) => x === attempted[i])) {
    return null;
  }
  return fallback;
}

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

function formatUnix(ts: number): string {
  return new Date(ts * 1000).toLocaleString();
}

/**
 * 发起设备授权（只读）。
 *
 * scope 粘性：无参 `--login` 沿用上次 scopes（多机间不静默降级）；
 * 首次登录签 `profile mcp:connect`。
 */
export async function runLogin(): Promise<number> {
  const baseUrl = resolveBaseUrl();
  warnCredentialPermissionsIfWindows();

  const existing = loadCredential(baseUrl);
  const explicitScope = parseScope();
  let scopes = resolveLoginScopes(explicitScope, existing?.scopes);
  const endpoints = await resolveCliEndpoints(baseUrl);

  console.log("正在发起 MasterGo 设备授权…");
  let grant;
  try {
    grant = await startDeviceFlow(baseUrl, CLIENT_ID, scopes.join(" "), defaultPoster, endpoints);
  } catch (err) {
    // 升级窗口期降级：CLI 已发版但服务端还没支持新 scope 时，/device/code
    // 返回 invalid_scope（description 只说 "scope is not allowed"，不指出是哪个）。
    // 回退到「已持有 + 旧版只读最小集」重试一次，让用户先能登录，并明确告知。
    const fallback = downgradeScopes(scopes, existing?.scopes, explicitScope);
    if (!(err instanceof OAuthError) || err.code !== "invalid_scope" || !fallback) {
      if (err instanceof OAuthError) {
        console.error(`发起授权失败：${err.message}`);
        return 1;
      }
      throw err;
    }
    const dropped = scopes.filter((x) => !fallback.includes(x));
    console.warn(
      `提示：服务端暂不支持新权限（${dropped.join("、")}），已按 ${fallback.join(" ")} 登录。\n` +
        "      待服务端升级后重新 --login 即可获得完整权限（无需重启 MCP 客户端）。"
    );
    scopes = fallback;
    grant = await startDeviceFlow(baseUrl, CLIENT_ID, scopes.join(" "), defaultPoster, endpoints);
  }

  // read 登录打印 verification_uri_complete（一键直达）。
  console.log("");
  console.log("请在浏览器打开以下链接完成授权（10 分钟内有效）：");
  console.log(`  ${grant.verification_uri_complete}`);
  console.log("");
  console.log("等待你在浏览器中确认授权…");

  let token;
  try {
    let prompted = false;
    token = await pollForToken(baseUrl, CLIENT_ID, grant.device_code, {
      intervalSeconds: grant.interval,
      expiresInSeconds: grant.expires_in,
      endpoints,
      onPoll: () => {
        if (!prompted) {
          prompted = true; // 只提示一次，5s 一次的轮询进度是噪音
          console.log("（授权确认后本命令会自动继续，无需其它操作）");
        }
      },
    });
  } catch (err) {
    if (err instanceof OAuthError) {
      console.error(`授权失败：${err.message}`);
      return 1;
    }
    throw err;
  }

  const cred: CredentialFile = {
    version: CRED_SCHEMA_VERSION,
    sessionId: randomUUID(),
    baseUrl,
    clientId: CLIENT_ID,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    scopes,
    expiresAt: nowUnix() + token.expires_in,
    refreshExpiresIn: token.refresh_token_expires_in || 0,
    authSource: "oauth_device",
    updatedAt: new Date().toISOString(),
  };
  // 覆盖提示：响应里没有稳定账号标识（user_id），无法区分「同账号续登」与
  // 「换了账号」——凡是替换既有凭证（同一环境）都提示一行，避免静默覆盖。
  // 覆盖是 client_wide 语义的一部分（旧授权已在服务端被本机新登录顶掉）。
  // existing 是函数开头读过的（scope 粘性），无需重复读文件。
  if (existing) {
    console.log(
      `提示：本环境已有授权（${formatUnix(Date.parse(existing.updatedAt) / 1000)} 登录），已被本次登录替换；旧授权在服务端已随 client_wide 语义失效。`
    );
  }
  await withCredentialLock(baseUrl, () => saveCredential(baseUrl, cred));

  console.log(`授权完成。scopes: ${scopes.join(" ")}`);
  console.log(loginKeepText(cred.refreshExpiresIn || 0));
  console.log(
    `凭证详情：当前 access token 约 24 小时轮换一次（${formatUnix(cred.expiresAt)} 前自动续期），无需任何手动操作。`
  );
  console.log("");
  console.log(mcpConfigHint(baseUrl));
  return 0;
}

/**
 * `--login` 成功后的「最后一公里」引导：MCP 宿主（Cursor/Claude/WorkBuddy 等）
 * 的配置里**不需要也不应该**再填 token——凭证文件优先（auto 模式），宿主 spawn
 * 的 server 进程会读取同一份 `~/.config/mastergo-mcp/`。
 * 若宿主配置里残留 MG_MCP_TOKEN，不会覆盖已登录凭证，但建议删除以免混淆。
 */
export function mcpConfigHint(baseUrl: string): string {
  const urlArg = baseUrl === DEFAULT_BASE_URL ? "" : ` --url=${baseUrl}`;
  return [
    "下一步：在 MCP 客户端配置中使用本服务（无需任何 token）：",
    "",
    '  "mcpServers": {',
    '    "mastergo-magic-mcp": {',
    '      "command": "npx",',
    '      "args": ["-y", "@mastergo/magic-mcp"' + (urlArg ? `, "${urlArg.trim()}"` : "") + "],",
    '      "env": {}',
    "    }",
    "  }",
    "",
    "说明：授权凭证保存在 ~/.config/mastergo-mcp/（0600），所有客户端共享；",
    "token 自动续期，配置里不要再填 MG_MCP_TOKEN（填了也不会生效，凭证优先）。",
    "重新登录（--login）后无需重启 MCP 客户端，下一次请求自动使用新凭证。",
  ].join("\n");
}

/**
 * 撤销授权（--logout）。锁内「读凭证 → revoke → 删本地凭证」整段。
 * 失败语义（CR P2）：服务端删除未确认时返回非 0 且**保留本地凭证**——客户端可重试。
 */
export async function runLogout(): Promise<number> {
  const baseUrl = resolveBaseUrl();
  const mode = resolveAuthMode();
  if (mode === "pat") {
    console.log("当前指定只用你配置的 token（MASTERGO_MCP_AUTH=token），没有可撤销的 OAuth 授权。");
    console.log("如需吊销静态令牌，请在 MasterGo 个人设置 → 安全设置中删除该令牌。");
    return 0;
  }

  // 锁外轻检查：无凭证直接返回，不做无谓的发现网络调用。
  if (!loadCredential(baseUrl)) {
    console.log("当前没有已保存的授权。");
    return 0;
  }
  // discovery 放锁外——8s 网络超时若发生在持锁期间，可能顶到别的进程 10s 锁超时。
  const endpoints = await resolveCliEndpoints(baseUrl);

  return withCredentialLock(baseUrl, async () => {
    const cred = loadCredential(baseUrl);
    if (!cred) {
      console.log("当前没有已保存的授权。");
      return 0;
    }
    try {
      await revokeGrant(baseUrl, cred.clientId, cred.refreshToken, defaultPoster, endpoints);
    } catch (err) {
      console.error("撤销失败（服务端删除未确认），本地凭证已保留，可稍后重试 --logout。");
      if (err instanceof OAuthError) console.error(`原因：${err.message}`);
      return 1;
    }
    deleteCredential(baseUrl);
    console.log(LOGOUT_SUCCESS_TEXT);
    return 0;
  });
}

/**
 * 查看授权状态（--status / --status --online）。
 *
 * 契约：--status 要给出 scopes / 过期时间 / authSource /
 * **实际生效来源**；--status --online 校验的是「真实有效性」——即**当前
 * 实际会被发出去的那张票**，不是本地文件里躺着的票。
 *
 * 通过 resolveAccessToken 与请求层保持一致。在线校验仅检查当前令牌，不执行续期。
 */
export async function runStatus(online: boolean): Promise<number> {
  const baseUrl = resolveBaseUrl();
  const mode = resolveAuthMode();
  const cred = loadCredential(baseUrl);
  const clientName = parseClientName();

  console.log(`环境：${baseUrl}`);
  if (clientName) console.log(`客户端标识（--client-name，仅展示用）：${clientName}`);
  // 旧配置同样显示公开的模式名称。
  console.log(`MASTERGO_MCP_AUTH：${mode === "pat" ? "token" : authModeInput() || "auto"}`);
  const patConfigured = Boolean(patToken());
  const patNote = mode === "auto" && patConfigured ? "（仅在没有本地 OAuth 凭证时使用）" : "";
  console.log(`静态令牌（MG_MCP_TOKEN/MASTERGO_API_TOKEN）：${patConfigured ? "已配置" : "未配置"}${patNote}`);

  if (!cred) {
    console.log("本地凭证：无（OAuth 未登录）");
  } else {
    console.log(`本地凭证：oauth_device（clientId: ${cred.clientId}）`);
    console.log(`scopes：${cred.scopes.join(" ")}`);
    console.log(
      `凭证详情：access token 约 24h 轮换（${isExpired(cred) ? "当前已过期" : `${formatUnix(cred.expiresAt)} 前自动续期`}）`
    );
    if (mode === "pat") {
      console.log("授权状态：当前模式只使用静态令牌");
    } else {
      console.log(isExpired(cred)
        ? "授权状态：已登录（access token 已到期，下次请求将尝试自动续期）"
        : "授权状态：已登录（持续使用自动保持有效）");
    }
    console.log(`updatedAt：${cred.updatedAt}`);
  }

  // 实际生效来源：必须显式打印，不能让用户从上面几行自己推。
  const resolved = resolveAccessToken(baseUrl);
  if (!resolved) {
    console.log("实际生效来源：无（没有可用凭证）");
    console.log("如需使用授权登录：npx @mastergo/magic-mcp --login");
    return 0;
  }
  const sourceLabel = resolved.source === "pat" ? "token" : "oauth_device";
  const expiredNote = resolved.expired ? "（本地凭证已过期，正在等待自动续期。续期失败时不会改用静态令牌）" : "";
  console.log(`实际生效来源：${sourceLabel}${expiredNote}`);

  if (!online) return 0;

  // 本地文件可能已被撤销/被其它设备踢掉——真调一次验活，用生效中的票。
  try {
    const resp = await axios.get(`${baseUrl}/api/v1/user`, {
      headers: { Authorization: `Bearer ${resolved.token}` },
      timeout: 15_000,
      validateStatus: () => true,
    });
    if (resp.status === 200) {
      console.log(`在线校验：有效（${sourceLabel}）`);
    } else if (resp.status === 401 || resp.status === 403) {
      const hint = resolved.expired
        ? `当前访问令牌已过期，在线校验不执行续期。下次工具请求将尝试续期，若失败请重新登录`
        : resolved.source === "pat"
          ? "请在 MasterGo 个人设置 → 安全设置中更新令牌"
          : `${RELOGIN_HINT_TEXT}（重新登录后无需重启 MCP 客户端）`;
      console.log(`在线校验：已失效（${sourceLabel}）——${hint}`);
      return 1;
    } else {
      console.log(`在线校验：状态未知（HTTP ${resp.status}）`);
    }
  } catch {
    console.log("在线校验：网络错误，无法确认（本地凭证仍在，稍后可重试）");
  }
  return 0;
}
