import { sessionValue } from "../auth/tool-session";

// 服务端按用户限流。给其他文件保留一个位置，避免单文件占满整个会话。
const PER_FILE = 2;
const PER_SESSION = 3;
const MAX_PENDING = 256;
const TIMEOUT_MS = 120_000;

interface Waiter {
  fileId: string;
  admit: () => void;
}

class SectionQueue {
  private readonly active = new Map<string, number>();
  private readonly pending: Waiter[] = [];
  private running = 0;

  private drain() {
    while (this.running < PER_SESSION) {
      // 跳过已满的文件；同文件内仍按到达顺序执行。
      const i = this.pending.findIndex(w => (this.active.get(w.fileId) ?? 0) < PER_FILE);
      if (i < 0) return;
      const [next] = this.pending.splice(i, 1);
      this.running++;
      this.active.set(next.fileId, (this.active.get(next.fileId) ?? 0) + 1);
      next.admit();
    }
  }

  async run<T>(fileId: string, task: () => Promise<T>): Promise<T> {
    if (this.pending.length >= MAX_PENDING) throw new Error("等待中的分区过多，请分批请求。");
    await new Promise<void>((resolve, reject) => {
      const entry = { fileId, admit: () => { clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => {
        const i = this.pending.indexOf(entry);
        if (i >= 0) this.pending.splice(i, 1);
        reject(new Error("分区请求等待超时，请减小并发后重试。"));
      }, TIMEOUT_MS);
      this.pending.push(entry);
      this.drain();
    });
    try {
      return await task();
    } finally {
      this.running--;
      const remaining = this.active.get(fileId)! - 1;
      if (remaining) this.active.set(fileId, remaining);
      else this.active.delete(fileId);
      this.drain();
    }
  }
}

const queue = sessionValue(() => new SectionQueue());

function retryDelay(error: unknown): number | undefined {
  const response = (error as { response?: {
    status: number; data?: { code?: string; reason?: string }; headers?: Record<string, string>;
  } } | null)?.response;
  if (response?.status !== 503 || String(response.data?.code) !== "10015") return;
  if (!/^(?:Per-user Section|Section|Section file|DSL file) concurrency queue full\b/i.test(response.data?.reason ?? "")) return;
  const header = response.headers?.["retry-after"];
  if (header != null && !/^\d+$/.test(header)) return;
  return (header == null ? 500 : Number(header) * 1000) + Math.floor(Math.random() * 250);
}

/** 调用方已完成缓存和同请求去重。排队、退避和网络请求共用原有的总时限。 */
export function scheduleSection<T>(fileId: string, request: (timeout: number) => Promise<T>): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  return queue().run(fileId, async () => {
    const send = () => {
      const timeout = deadline - Date.now();
      if (timeout <= 0) throw new Error("分区请求等待超时，请减小并发后重试。");
      return request(timeout);
    };
    try {
      return await send();
    } catch (error) {
      const delay = retryDelay(error);
      if (delay === undefined || delay >= deadline - Date.now()) throw error;
      // 退避期间保留位置，避免队列继续向繁忙的服务端发起新请求。
      await new Promise(resolve => setTimeout(resolve, delay));
      return send();
    }
  });
}
