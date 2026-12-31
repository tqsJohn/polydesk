// 加锁顺序固定为：书桌锁 → 主仓锁 → 长命令名额（server/git/run.ts 的长命令槽）→ 查询名额。
// 反过来取，或在占着后者时再取前者，会死锁。
import type { DeskLockHolder, DeskLocks, KeyedQueue } from "./types";

export const deskKey = (poolId: string, deskName: string): string => `${poolId}/${deskName}`;

const ignore = (): void => undefined;

export function createKeyedQueue(): KeyedQueue {
  const tails = new Map<string, Promise<void>>();
  return {
    run(key, task) {
      const result = (tails.get(key) ?? Promise.resolve()).then(task);
      // 错误由 result 交给调用方；排在后面的任务照常执行
      const tail = result.then(ignore, ignore);
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return result;
    },
  };
}

export function createDeskLocks(): DeskLocks {
  // 条目对象本身就是凭证：释放之后同名的锁是另一个条目，旧的 lease 动不了它
  const entries = new Map<string, { holder: DeskLockHolder }>();
  return {
    tryAcquire(key, holder) {
      if (entries.has(key)) return null;
      const entry: { holder: DeskLockHolder } = { holder: { ...holder } };
      entries.set(key, entry);
      return {
        setJobId(jobId) {
          entry.holder.jobId = jobId;
        },
        release() {
          if (entries.get(key) === entry) entries.delete(key);
        },
      };
    },
    holder: (key) => entries.get(key)?.holder ?? null,
  };
}
