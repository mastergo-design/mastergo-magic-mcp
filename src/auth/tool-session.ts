import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { ResolvedToken } from "./token-source";

function digest(baseUrl: string, kind: string, value: string): string {
  return createHash("sha256").update(JSON.stringify([new URL(baseUrl).host, kind, value])).digest("hex");
}

export function loginKey(baseUrl: string, sessionId: string): string {
  return digest(baseUrl, "login", sessionId);
}

// 每次登录有独立标识。旧凭证没有标识时，宁可在令牌轮换时丢弃缓存。
export function sessionKey(baseUrl: string, resolved: ResolvedToken): string {
  const id = resolved.cred?.sessionId;
  return id ? loginKey(baseUrl, id) : digest(baseUrl, resolved.source, resolved.token);
}

const context = new AsyncLocalStorage<{ key: string }>();
let active = { key: "" };

export function currentSessionKey(): string | undefined {
  return context.getStore()?.key;
}

// 进程只保留当前会话。切换后，旧调用仍持有原上下文，迟到的响应只能写入旧缓存。
export function runInSession<T>(key: string, run: () => T): T {
  if (active.key !== key) active = { key };
  return context.run(active, run);
}

// 每个缓存独立创建，保留既有的键格式、失效规则和容量限制。
// 定时清理任务在工具上下文外执行，默认操作当前会话。
export function sessionValue<T extends object>(create: () => T): () => T {
  const values = new WeakMap<object, T>();
  return () => {
    const owner = context.getStore() ?? active;
    let value = values.get(owner);
    if (!value) {
      value = create();
      values.set(owner, value);
    }
    return value;
  };
}
