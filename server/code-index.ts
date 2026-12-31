// 在后台更新工作区的代码索引（maestro kg sync）。首次约 30 秒，没有改动时也约 40 秒，内存最多约 900 MB，
// 所以全部项目同时只运行 1 个，也不占工作区锁：期间可以照常使用、重置与删除。
// 索引可以重建，任何失败都只写在自己的 job 中，不影响发起它的操作。
import { lstat, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { createKeyedQueue, deskKey } from "./locks";
import type { CodeIndex, JobControl, MaestroResult, PoolConfig, ServerDeps } from "./types";

/** Maestro 0.5.91 的默认内容，取自 dist/src/graph/kg/extraction/code/scan-scope.js 的 DEFAULT_MAESTROIGNORE。 */
export const DEFAULT_MAESTROIGNORE = `# MaestroGraph code index ignore rules.
# Uses gitignore syntax and is merged after .gitignore.

.workflow/
.codegraph/
node_modules/
dist/
build/
coverage/
.cache/
`;

const ALL_DESKS = "index";
const STOPPED = "插件已停用，已停止";
const LOCKED = "其他程序正在更新这个工作区的代码索引，或上次更新被中断。请过 10 分钟后在该工作区执行 maestro kg sync";
const RETRY = "不影响使用，可以在该工作区执行 maestro kg sync 重试";
/** Maestro 先列出全部文件再逐个读取，其间有一个被删除或改名就整个失败（0.5.91 实测）。 */
const FILE_GONE = /\bENOENT\b/;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 不存在时为 null，其他错误照常抛出。 */
async function orNull<T>(reading: Promise<T>): Promise<T | null> {
  try {
    return await reading;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** 没有链接知识的工作区没有这个目录，kg sync 会替它建一个，所以不执行。 */
const hasWorkflow = async (deskPath: string): Promise<boolean> => (await orNull(lstat(path.join(deskPath, ".workflow"))))?.isDirectory() === true;

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const lockSchema = z.object({ pid: z.number(), createdAt: z.number() });

/** 内容不完整时为 null。 */
function parseLock(text: string): z.infer<typeof lockSchema> | null {
  try {
    return lockSchema.parse(JSON.parse(text));
  } catch {
    return null; // 分不清是谁的，不删除
  }
}

/**
 * 被终止的 kg sync 会留下锁文件，Maestro 自己要满 10 分钟才清除，期间都不能再更新。
 * 只删除本次留下的：在开始之后建立，而且其中的进程已经不在。它是 maestro 再启动的 Node 进程，与子进程的 pid 不同。
 */
async function removeOwnLock(deskPath: string, startedAt: number): Promise<void> {
  const file = path.join(deskPath, ".workflow", "kg", "maestro.db.lock");
  const text = await orNull(readFile(file, "utf8"));
  if (text === null) return;
  const lock = parseLock(text);
  if (lock !== null && lock.createdAt >= startedAt && !isAlive(lock.pid)) await orNull(unlink(file));
}

/** Maestro 生成的默认文件留在工作区根目录，会使删除之后同一编号不能再用。内容不同的可能是用户写的，保留并返回说明。 */
export async function removeDefaultIgnoreFile(file: string): Promise<string | null> {
  if ((await orNull(lstat(file)))?.isFile() !== true) return null;
  if ((await readFile(file, "utf8")) !== DEFAULT_MAESTROIGNORE) return "保留了 .maestroignore：内容与 Maestro 的默认内容不同";
  await orNull(unlink(file));
  return null;
}

const outputOf = ({ stdout, stderr }: MaestroResult): string => `${stdout}${stderr}`;

function describeFailure(result: MaestroResult): string {
  if (outputOf(result).includes("Timed out acquiring MaestroGraph lock")) return LOCKED;
  return FILE_GONE.test(outputOf(result)) ? `期间有文件被删除或改名，重试一次后仍然失败。${RETRY}。${result.message}` : `${result.message}。${RETRY}`;
}

/** 返回要留意的说明，没有时为 null；失败时抛错。被 signal 终止的不算失败。 */
async function syncDesk(maestro: ServerDeps["maestro"], deskPath: string, signal: AbortSignal): Promise<string | null> {
  const ignoreFile = path.join(deskPath, ".maestroignore");
  const hadIgnoreFile = (await orNull(lstat(ignoreFile))) !== null;
  const sync = async (): Promise<MaestroResult> => {
    const startedAt = Date.now();
    const result = await maestro.run(["kg", "sync"], { cwd: deskPath, signal });
    if (!result.ok) await removeOwnLock(deskPath, startedAt);
    return result;
  };
  let result = await sync();
  if (!result.ok && !result.timedOut && !signal.aborted && FILE_GONE.test(outputOf(result))) result = await sync(); // 建立期间可以照常改动文件
  const kept = hadIgnoreFile ? null : await removeDefaultIgnoreFile(ignoreFile);
  if (!result.ok && !signal.aborted) throw new Error(describeFailure(result));
  return kept;
}

/** 每次使用时才读取 deps.maestro。 */
export function createCodeIndex(deps: Pick<ServerDeps, "maestro" | "jobs" | "registry">): CodeIndex {
  const queue = createKeyedQueue();
  /** 以 deskKey 为键。signal 的 reason 是停止的原因。 */
  const waiting = new Map<string, AbortController>();
  const running = new Map<string, { control: AbortController; finished: Promise<unknown> }>();
  /** 以 deskKey 为键，值是最近一次失败的 jobId，按失败的先后排列。 */
  const failures = new Map<string, string>();
  let isStopped = false;

  /** 用到时才读取：调用方在 fetch 之前读到的设置可能已经过时。 */
  const maestroPool = (poolId: string): PoolConfig | undefined =>
    deps.registry.read().pools.find(({ id, knowledgeEngine }) => id === poolId && knowledgeEngine === "maestro");

  async function indexDesk(job: JobControl, desk: string, deskPath: string, key: string, control: AbortController): Promise<"done" | "failed" | "skipped"> {
    const { signal } = control;
    if (waiting.get(key) === control) waiting.delete(key);
    if (signal.aborted) {
      job.step({ desk }, { status: "done", message: String(signal.reason) }); // job 开始之前就取消的，还没有写过
      return "skipped";
    }
    try {
      if (!(await hasWorkflow(deskPath))) {
        job.step({ desk }, { status: "skipped", message: "没有 .workflow 目录，未建立代码索引" });
        return "skipped";
      }
      job.step({ desk }, { status: "running" });
      const note = await syncDesk(deps.maestro, deskPath, signal);
      job.step({ desk }, { status: "done", message: signal.aborted ? String(signal.reason) : (note ?? undefined) });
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
      const rootDir = maestroPool(poolId)?.rootDir;
      if (isStopped || rootDir === undefined) return;
      const found = await Promise.all(deskNames.map(async (desk) =>
        // 检查不了的仍然排队，由执行时给出原因
        ((await hasWorkflow(path.join(rootDir, desk)).catch(() => true)) ? [desk] : [])));
      const desks = [...new Set(found.flat())].filter((desk) => !waiting.has(deskKey(poolId, desk)));
      // 检查期间改为不使用 Maestro 或移除项目时，还没有排队，cancel 停不了它
      const pool = maestroPool(poolId);
      if (pool !== undefined && desks.length > 0 && !isStopped) start(pool, desks);
    },
    cancel,
    async stop() {
      isStopped = true;
      await Promise.all([...new Set([...waiting.keys(), ...running.keys()])].map((key) => cancel(key, STOPPED)));
    },
    failedJob({ id, desks, knowledgeEngine }) {
      if (knowledgeEngine !== "maestro") return undefined;
      const keys = new Set(desks.map(({ name }) => deskKey(id, name)));
      return [...failures].filter(([key]) => keys.has(key)).at(-1)?.[1];
    },
    forget(jobIds) {
      for (const [key, jobId] of failures) if (jobIds.includes(jobId)) failures.delete(key);
    },
  };
}
