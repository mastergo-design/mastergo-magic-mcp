/**
 * CLI 子命令实现：--login / --logout / --status（E8-C5 文案全表）。
 *
 * 硬约束（防成环检查清单 C1/C3）：
 *   - 任何 401 后**禁止**自动重新发起设备流——只提示，由人决定是否重新 --login；
 *   - --logout 文案是 client_wide 语义，**禁止写「仅本设备」**；
 *   - 5xx 撤销失败 → 本地凭证保留、提示可重试（不做「假撤销」）。
 */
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
import { startDeviceFlow, pollForToken, revokeGrant, OAuthError } from "./device-flow";
import { resolveBaseUrl, resolveAuthMode, patToken, isExpired } from "./token-source";
import { parseClientName } from "../utils/args";

/** E8-C5 定稿：--logout 成功文案（client_wide 语义）。 */
export const LOGOUT_SUCCESS_TEXT = "已撤销该客户端的授权；同一账号的其它设备需重新 --login";
/** R1 定稿：一期只读，写相关参数直接拒绝。 */
export const WRITE_NOT_AVAILABLE_TEXT = "写权限将在后续版本开放，当前仅支持只读授权。";
/** E8-C5 定稿：401 终态提示（禁止自动重授权——多设备互踢成环防护）。 */
export const RELOGIN_HINT_TEXT = "可能已在其他设备重新授权，请重新 --login";

const DEFAULT_SCOPES = ["profile", "mcp:connect"];

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

function formatUnix(ts: number): string {
  return new Date(ts * 1000).toLocaleString();
}

/**
 * 发起设备授权（只读）。
 *
 * N5 scope 粘性：无参 `--login` 沿用上次 scopes（多机间不静默降级）；
 * 首次登录签 `profile mcp:connect`。
 */
export async function runLogin(): Promise<number> {
  const baseUrl = resolveBaseUrl();
  warnCredentialPermissionsIfWindows();

  const existing = loadCredential(baseUrl);
  const scopes = existing?.scopes?.length ? existing.scopes : DEFAULT_SCOPES;

  console.log("正在发起 MasterGo 设备授权…");
  let grant;
  try {
    grant = await startDeviceFlow(baseUrl, CLIENT_ID, scopes.join(" "));
  } catch (err) {
    if (err instanceof OAuthError) {
      console.error(`发起授权失败：${err.message}`);
      return 1;
    }
    throw err;
  }

  // E8-C5：read 登录打印 verification_uri_complete（一键直达）。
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
    baseUrl,
    clientId: CLIENT_ID,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    scopes,
    expiresAt: nowUnix() + token.expires_in,
    authSource: "oauth_device",
    updatedAt: new Date().toISOString(),
  };
  await withCredentialLock(baseUrl, () => saveCredential(baseUrl, cred));

  console.log(`授权完成。scopes: ${scopes.join(" ")}`);
  console.log(`access token 有效期至：${formatUnix(cred.expiresAt)}（到期前自动续期）`);
  console.log("凭证已保存，可直接启动 MCP server（无需再配置 token）。");
  return 0;
}

/**
 * 撤销授权（--logout）。锁内「读凭证 → revoke → 删本地凭证」整段。
 * 失败语义（CR P2）：服务端删除未确认时返回非 0 且**保留本地凭证**——客户端可重试。
 */
export async function runLogout(): Promise<number> {
  const baseUrl = resolveBaseUrl();
  const mode = resolveAuthMode();
  if (mode === "pat") {
    console.log("当前使用 PAT（MASTERGO_MCP_AUTH=pat），没有可撤销的 OAuth 授权。");
    console.log("如需吊销 PAT，请在 MasterGo 个人设置 → 安全设置中删除令牌。");
    return 0;
  }

  return withCredentialLock(baseUrl, async () => {
    const cred = loadCredential(baseUrl);
    if (!cred) {
      console.log("当前没有已保存的授权。");
      return 0;
    }
    try {
      await revokeGrant(baseUrl, cred.clientId, cred.refreshToken);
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
 * --online 三态：有效 / 已失效（被踢或被撤销）/ 状态未知（网络/服务端故障）。
 */
export async function runStatus(online: boolean): Promise<number> {
  const baseUrl = resolveBaseUrl();
  const mode = resolveAuthMode();
  const cred = loadCredential(baseUrl);
  const clientName = parseClientName();

  console.log(`环境：${baseUrl}`);
  if (clientName) console.log(`客户端标识（--client-name，仅展示用）：${clientName}`);
  console.log(`MASTERGO_MCP_AUTH：${mode}`);
  console.log(`PAT（MG_MCP_TOKEN/MASTERGO_API_TOKEN）：${patToken() ? "已配置" : "未配置"}`);

  if (!cred) {
    console.log("本地凭证：无（OAuth 未登录）");
    console.log("如需使用授权登录：npx @mastergo/magic-mcp --login");
    return 0;
  }

  const remaining = cred.expiresAt - nowUnix();
  console.log(`本地凭证：oauth_device（clientId: ${cred.clientId}）`);
  console.log(`scopes：${cred.scopes.join(" ")}`);
  console.log(
    `access token 有效期至：${formatUnix(cred.expiresAt)}${isExpired(cred) ? "（已过期）" : `（剩余 ${Math.max(Math.floor(remaining / 60), 0)} 分钟）`}`
  );
  console.log(`updatedAt：${cred.updatedAt}`);

  if (!online) return 0;

  // 本地文件可能已被撤销/被其它设备踢掉——真调一次验活（E8-C5）。
  try {
    const resp = await axios.get(`${baseUrl}/api/v1/user`, {
      headers: { Authorization: `Bearer ${cred.accessToken}` },
      timeout: 15_000,
      validateStatus: () => true,
    });
    if (resp.status === 200) {
      console.log("在线校验：有效");
    } else if (resp.status === 401 || resp.status === 403) {
      console.log(`在线校验：已失效（${RELOGIN_HINT_TEXT}）`);
      return 1;
    } else {
      console.log(`在线校验：状态未知（HTTP ${resp.status}）`);
    }
  } catch {
    console.log("在线校验：网络错误，无法确认（本地凭证仍在，稍后可重试）");
  }
  return 0;
}
