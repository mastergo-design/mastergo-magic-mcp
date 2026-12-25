/**
 * OAuth 凭证文件存储（原子写 + 权限收紧 + 宿主级锁）。
 *
 * 路径：`~/.config/mastergo-mcp/cred-<hostHash>.json`
 *   - hostHash = SHA-256(baseUrl host) 前 8 位 —— prod/dev/私有化多环境凭证隔离；
 *   - 内容 schema 见 `CredentialFile`；
 *   - **禁止落盘**：user_code 完整值、approval_nonce、任何服务端 audit 字段。
 *
 * 原子写：同目录临时文件 → fsync → rename 覆盖；保留上一版 .bak；
 * 启动解析失败先尝试 .bak 恢复。权限 POSIX chmod 0600；Windows 下 P1 至少
 * 打印一次警告——chmod 在 Windows 上不提供同等的用户隔离保护。
 *
 * 宿主级锁：原子发布带持有者标记的非空目录 `lock-<hostHash>`，仅在进程退出后回收
 * 自实现（零依赖，不引 lockfile 库）。`--login` / `--logout` / refresh / `--status`
 * 共用同一把锁；临界区覆盖「读凭证 → 网络调用 → 写凭证」整段，网络调用必须在
 * 锁内——否则双进程同时刷新、后写覆盖前写，另一进程的新 RT 丢失。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";

export const CLIENT_ID = "mastergo-mcp-cli";
export const CRED_SCHEMA_VERSION = 1;

/** 凭证文件内容。多行字段与「我的授权」列表语义对齐，不加服务端 audit 字段。 */
export interface CredentialFile {
  version: number;
  /** 每次登录生成，续期时沿用。兼容旧版凭证。 */
  sessionId?: string;
  baseUrl: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  scopes: string[];
  /** access token 过期时间（unix 秒） */
  expiresAt: number;
  /**
   * 授权关系（refresh token）的有效期秒数，来自服务端扩展字段
   * refresh_token_expires_in。用于「授权保持约 N 天」文案；0/缺省 = 旧版本
   * 服务端未透出，展示时隐藏具体天数。
   */
  refreshExpiresIn?: number;
  authSource: "oauth_device";
  updatedAt: string;
}

/** hostHash：SHA-256(host) 前 8 位，多环境（prod/dev/私有化）凭证隔离的依据。 */
export function hostHash(baseUrl: string): string {
  const host = new URL(baseUrl).host;
  return crypto.createHash("sha256").update(host).digest("hex").slice(0, 8);
}

/** 凭证目录：`~/.config/mastergo-mcp`（HOME 可被测试覆写）。 */
export function credDir(): string {
  return path.join(os.homedir(), ".config", "mastergo-mcp");
}

function filesFor(baseUrl: string): { cred: string; bak: string; lock: string } {
  const dir = credDir();
  const hash = hostHash(baseUrl);
  return {
    cred: path.join(dir, `cred-${hash}.json`),
    bak: path.join(dir, `cred-${hash}.json.bak`),
    lock: path.join(dir, `lock-${hash}`),
  };
}

const IS_WINDOWS = process.platform === "win32";

function parseCred(raw: string): CredentialFile | null {
  try {
    const obj = JSON.parse(raw) as CredentialFile;
    if (!obj || typeof obj.accessToken !== "string" || typeof obj.refreshToken !== "string") {
      return null;
    }
    return obj;
  } catch {
    return null;
  }
}

/**
 * 读取凭证。主文件解析失败时尝试 .bak 恢复（原子写的回滚路径）。
 * 文件不存在返回 null——这不是错误，`auto` 模式会回落 PAT。
 */
export function loadCredential(baseUrl: string): CredentialFile | null {
  const { cred, bak } = filesFor(baseUrl);
  for (const file of [cred, bak]) {
    try {
      const raw = fs.readFileSync(file, "utf8");
      const cred0 = parseCred(raw);
      if (cred0) return cred0;
    } catch {
      // 文件不存在或不可读 → 尝试下一个来源
    }
  }
  return null;
}

/**
 * 原子写凭证（同目录 tmp → fsync → rename；旧文件先转 .bak）。
 * ⚠ 必须在宿主锁内调用。
 */
export function saveCredential(baseUrl: string, cred: CredentialFile): void {
  const { cred: credPath, bak: bakPath } = filesFor(baseUrl);
  const dir = credDir();
  fs.mkdirSync(dir, { recursive: true });
  try {
    if (fs.existsSync(credPath)) fs.copyFileSync(credPath, bakPath);
  } catch {
    // .bak 失败不阻断主写入（.bak 只是回滚兜底）
  }
  const tmp = `${credPath}.tmp-${process.pid}`;
  const payload = JSON.stringify(cred, null, 2);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, credPath);
  if (!IS_WINDOWS) {
    try {
      fs.chmodSync(credPath, 0o600);
    } catch {
      // chmod 失败不阻断（个别挂载点不支持）
    }
  }
}

/** 删除凭证（主文件 + .bak）。⚠ 必须在宿主锁内调用。文件不存在不报错。 */
export function deleteCredential(baseUrl: string): void {
  const { cred, bak } = filesFor(baseUrl);
  for (const file of [cred, bak]) {
    try {
      fs.unlinkSync(file);
    } catch {
      // 不存在即目标状态
    }
  }
}

/**
 * 宿主级锁（零依赖）：同一主机的多个进程串行更新凭证。
 * @param fn 临界区——「读凭证 → 网络调用 → 写凭证」整段。
 * @throws LockTimeoutError 超时未获得锁（默认 10s）。
 */
export class LockTimeoutError extends Error {
  constructor(lockPath: string, timeoutMs: number) {
    super(`credential lock timeout after ${timeoutMs}ms: ${lockPath}`);
    this.name = "LockTimeoutError";
  }
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "";
}

// 释放和回收都只删除指定那一代的标记。即使另一进程已接管，rmdir 也删不掉非空的新锁。
function removeOwner(lock: string, owner: string): void {
  try {
    fs.unlinkSync(path.join(lock, owner));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  removeEmptyLock(lock);
}

function removeEmptyLock(lock: string): void {
  try {
    fs.rmdirSync(lock);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errorCode(error))) throw error;
  }
}

function recoverAbandonedLock(lock: string): boolean {
  let entries: string[];
  try {
    entries = fs.readdirSync(lock);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    if (errorCode(error) === "ENOTDIR") return false; // 旧客户端的锁文件无法证明持有者已退出。
    throw error;
  }
  if (entries.length === 0) {
    // 持有者可能在删除标记和移除目录之间退出。
    removeEmptyLock(lock);
    return true;
  }
  const match = /^(\d+)-[a-f0-9-]{36}$/.exec(entries[0]);
  if (entries.length !== 1 || !match || Number(match[1]) < 1) return false;
  try {
    process.kill(Number(match[1]), 0);
    return false;
  } catch (error) {
    if (errorCode(error) !== "ESRCH") return false; // 无权限探测时不能抢占。
  }
  removeOwner(lock, entries[0]);
  return true;
}

export async function withCredentialLock<T>(
  baseUrl: string,
  fn: () => Promise<T> | T,
  options: { timeoutMs?: number } = {}
): Promise<T> {
  const { lock } = filesFor(baseUrl);
  fs.mkdirSync(credDir(), { recursive: true });
  const timeoutMs = options.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  const owner = `${process.pid}-${crypto.randomUUID()}`;
  // 先在同一文件系统备好非空目录，再原子改名，避免创建和写入标记之间出现空锁。
  const pending = fs.mkdtempSync(lock + ".pending-");
  try {
    fs.writeFileSync(path.join(pending, owner), "", { flag: "wx", mode: 0o600 });
    for (;;) {
      try {
        fs.renameSync(pending, lock);
        break;
      } catch (error) {
        const code = errorCode(error);
        if (!["EEXIST", "ENOTEMPTY", "ENOTDIR", "EPERM", "EACCES"].includes(code)) throw error;
        if (["EPERM", "EACCES"].includes(code) && !fs.existsSync(lock)) throw error;
        if (Date.now() >= deadline) throw new LockTimeoutError(lock, timeoutMs);
        if (!recoverAbandonedLock(lock)) await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  } catch (error) {
    removeOwner(pending, owner);
    throw error;
  }
  try {
    return await fn();
  } finally {
    removeOwner(lock, owner);
  }
}

/** Windows 权限警告（P1 至少做「启动打印一次警告」这一档）。 */
export function warnCredentialPermissionsIfWindows(): void {
  if (IS_WINDOWS) {
    console.warn(
      "[mastergo-mcp] Windows 下凭证文件权限不受 chmod 0600 保护，请勿在多用户机器上使用授权登录。"
    );
  }
}
