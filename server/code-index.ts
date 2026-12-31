// 在后台更新工作区的代码索引（evolve code sync）。1160 个文件首次约 20 秒，没有改动时约 1 秒。
// 检索时 evolve 自己也会更新，但索引超过 100 MB 或 5000 个文件之后不再自动更新，所以代码改变之后都在这里更新一次。
// 全部项目同时只运行 1 个，也不占工作区锁：期间可以照常使用、重置与删除。
// 索引可以重建，被终止的下次会自己恢复，任何失败都只写在自己的 job 中，不影响发起它的操作。
import path from "node:path";
import { createKeyedQueue, deskKey } from "./locks";
import type { CodeIndex, JobControl, PoolConfig, ServerDeps } from "./types";

const ALL_DESKS = "index";
const STOPPED = "插件已停用，已停止";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 每次使用时才读取 deps.evolve。 */
export function createCodeIndex(deps: Pick<ServerDeps, "evolve" | "jobs" | "registry">): CodeIndex {
  const queue = createKeyedQueue();
  /** 以 deskKey 为键。signal 的 reason 是停止的原因。 */
  const waiting = new Map<string, AbortController>();
  const running = new Map<string, { control: AbortController; finished: Promise<unknown> }>();
  /** 以 deskKey 为键，值是最近一次失败的 jobId，按失败的先后排列。 */
  const failures = new Map<string, string>();
  let isStopped = false;

  /** 用到时才读取：调用方在 fetch 之前读到的设置可能已经过时。 */
  const evolvePool = (poolId: string): PoolConfig | undefined =>
    deps.registry.read().pools.find(({ id, knowledgeEngine }) => id === poolId && knowledgeEngine === "evolve");

  async function indexDesk(job: JobControl, desk: string, deskPath: string, key: string, control: AbortController): Promise<"done" | "failed" | "skipped"> {
    const { signal } = control;
    if (waiting.get(key) === control) waiting.delete(key);
    if (signal.aborted) {
      job.step({ desk }, { status: "done", message: String(signal.reason) }); // job 开始之前就取消的，还没有写过
      return "skipped";
    }
    try {
      job.step({ desk }, { status: "running" });
      const { ok, message } = await deps.evolve.run(["code", "sync", "--root", deskPath], { cwd: deskPath, signal });
      if (!ok && !signal.aborted) throw new Error(`${message}。不影响使用，可以在该工作区执行 evolve code sync 重试`);
      job.step({ desk }, { status: "done", ...(signal.aborted ? { message: String(signal.reason) } : {}) });
      return signal.aborted ? "skipped" : "done";
    } catch (error) {
      job.step({ desk }, { status: "failed", message: errorText(error) });
      return "failed";
    }
  }

  function start(pool: PoolConfig, desks: readonly string[]): void {
    const controls = desks.map((desk) => {
      const control = new AbortController();
      waiting.set(deskKey(pool.id, desk), control);
      return { desk, control };
    });
    const jobId = deps.jobs.start({
      kind: "index",
      poolId: pool.id,
      steps: desks.map((desk) => ({ desk, status: "pending" })),
      leases: [],
      async run(job) {
        await Promise.all(controls.map(({ desk, control }) => {
          const key = deskKey(pool.id, desk);
          // 排队期间就取消的立即写明，不等前面的结束
          control.signal.addEventListener("abort", () => {
            if (running.get(key)?.control !== control) job.step({ desk }, { status: "done", message: String(control.signal.reason) });
          });
          return queue.run(ALL_DESKS, async () => {
            const finished = indexDesk(job, desk, path.join(pool.rootDir, desk), key, control);
            running.set(key, { control, finished });
            try {
              const result = await finished;
              if (result !== "skipped") failures.delete(key); // 又失败的重新加入，才会排在最后
              if (result === "failed") failures.set(key, jobId);
            } finally {
              running.delete(key);
            }
          });
        }));
      },
    });
  }

  async function cancel(key: string, reason: string): Promise<void> {
    waiting.get(key)?.abort(reason);
    waiting.delete(key);
    const current = running.get(key);
    current?.control.abort(reason);
    await current?.finished;
    failures.delete(key);
  }

  return {
    async request(poolId, deskNames) {
      const pool = evolvePool(poolId);
      const desks = [...new Set(deskNames)].filter((desk) => !waiting.has(deskKey(poolId, desk)));
      if (pool !== undefined && desks.length > 0 && !isStopped) start(pool, desks);
    },
    cancel,
    async stop() {
      isStopped = true;
      await Promise.all([...new Set([...waiting.keys(), ...running.keys()])].map((key) => cancel(key, STOPPED)));
    },
    failedJob({ id, desks, knowledgeEngine }) {
      if (knowledgeEngine !== "evolve") return undefined;
      const keys = new Set(desks.map(({ name }) => deskKey(id, name)));
      return [...failures].filter(([key]) => keys.has(key)).at(-1)?.[1];
    },
    forget(jobIds) {
      for (const [key, jobId] of failures) if (jobIds.includes(jobId)) failures.delete(key);
    },
  };
}
