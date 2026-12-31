import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobSnapshot } from "../shared/rpc";
import { createCodeIndex } from "./code-index";
import { createJobs } from "./jobs";
import type { CodeIndex, EvolveResult, EvolveRunner, Jobs, PoolConfig, Registry } from "./types";

const OK: EvolveResult = { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, message: "" };
const REMOVING = "工作区正在删除，已停止";
const FAILED: EvolveResult = { ...OK, ok: false, code: 1, message: "evolve code sync 失败（退出码 1）：磁盘已满" };

const rootDir = "/srv/pool";
let pool: PoolConfig;
/** registry 中当时的项目。 */
let saved: PoolConfig[];
let jobs: Jobs;
let index: CodeIndex;
let jobIds: string[];
/** 正在执行的命令，按开始的顺序；测试决定何时结束。 */
let calls: Array<{ desk: string; cwd: string; args: readonly string[]; finish(result?: EvolveResult): void }>;
let evolve: EvolveRunner;

const at = (...names: string[]): string => path.join(rootDir, ...names);
const key = (desk: string): string => `${pool.id}/${desk}`;
const deskNames = (): string[] => calls.map(({ desk }) => desk);

function use(runner: EvolveRunner): void {
  evolve = runner;
  const registry = { read: () => ({ schemaVersion: 1, registryId: "", pools: saved }) } as unknown as Registry;
  index = createCodeIndex({ get evolve() { return evolve; }, jobs, registry });
}

/** 不启动进程，被取消时像真的那样以失败结束。 */
const manual: EvolveRunner = {
  run: (args, { cwd, signal }) => new Promise((resolve) => {
    calls.push({ desk: path.basename(cwd), cwd, args, finish: (result = OK) => resolve(result) });
    signal?.addEventListener("abort", () => resolve({ ...FAILED, code: null }));
  }),
};

const settled = (jobId: string): Promise<JobSnapshot> => vi.waitFor(() => {
  const snapshot = jobs.get(jobId);
  if (snapshot === null || snapshot.status === "running") throw new Error("还没有结束");
  return snapshot;
}, 20_000);
const started = (count: number): Promise<void> => vi.waitFor(() => expect(calls).toHaveLength(count), 5_000);

beforeEach(() => {
  pool = {
    id: "pool-1", name: "测试系统", rootDir, mainDeskName: "work1", deskPrefix: "work", repos: [], syncFiles: [], copyIgnoredFiles: [], cacheDirNames: [],
    desks: [2, 3, 4].map((number) => ({ index: number, name: `work${number}`, state: "ready" })), knowledgeEngine: "evolve", createdAt: "", updatedAt: "",
  };
  saved = [pool, { ...pool, id: "pool-2" }];
  calls = [];
  jobIds = [];
  const created = createJobs();
  jobs = {
    ...created,
    start(spec) {
      const jobId = created.start(spec);
      jobIds.push(jobId);
      return jobId;
    },
  };
  use(manual);
});
afterEach(() => index.stop());

describe("排队", () => {
  it("只排队，不等索引完成；一次请求合成一个 job，每个工作区一条", async () => {
    await index.request(pool.id, ["work2", "work3"]);
    expect(jobIds).toHaveLength(1);
    await started(1);
    expect(jobs.get(jobIds[0])).toMatchObject({ kind: "index", status: "running", steps: [{ desk: "work2", status: "running" }, { desk: "work3", status: "pending" }] });
    calls[0].finish();
    await started(2);
    calls[1].finish();
    expect(await settled(jobIds[0])).toMatchObject({ status: "succeeded", steps: [{ desk: "work2", status: "done" }, { desk: "work3", status: "done" }] });
  });

  it("几个项目同时也只运行 1 个，按请求的顺序", async () => {
    await index.request(pool.id, ["work2"]);
    await index.request("pool-2", ["work3"]);
    await index.request(pool.id, ["work4"]);
    for (const [position, desk] of ["work2", "work3", "work4"].entries()) {
      await started(position + 1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(deskNames()).toHaveLength(position + 1);
      expect(deskNames().at(-1)).toBe(desk);
      calls[position].finish();
    }
    for (const jobId of jobIds) await settled(jobId);
  });

  it("同一工作区连续请求 3 次：运行中的不受影响，之后只再执行 1 次", async () => {
    await index.request(pool.id, ["work2"]);
    await started(1);
    await index.request(pool.id, ["work2"]);
    await index.request(pool.id, ["work2"]);
    expect(jobIds).toHaveLength(2);
    calls[0].finish();
    await started(2);
    calls[1].finish();
    for (const jobId of jobIds) await settled(jobId);
    expect(calls).toHaveLength(2);
  });

  it("没有启用 Evolve、项目不存在时不建 job，不启动进程", async () => {
    for (const knowledgeEngine of [undefined, "none", "maestro"] as const) {
      saved = [{ ...pool, knowledgeEngine }];
      await index.request(pool.id, ["work4"]);
    }
    saved = [];
    await index.request(pool.id, ["work4"]);
    expect([jobIds, calls]).toEqual([[], []]);
  });

  it("命令写明工作区的绝对路径，在该工作区中执行", async () => {
    await index.request(pool.id, ["work2"]);
    await started(1);
    expect(calls[0]).toMatchObject({ cwd: at("work2"), args: ["code", "sync", "--root", at("work2")] });
    calls[0].finish();
    await settled(jobIds[0]);
  });
});

describe("结果", () => {
  it("失败时写明原因与重试的办法，不影响后面的工作区；failedJob 指向最近一次失败的", async () => {
    await index.request(pool.id, ["work2", "work3"]);
    await started(1);
    expect(index.failedJob(pool)).toBeUndefined();
    calls[0].finish(FAILED);
    await started(2);
    calls[1].finish();
    expect(await settled(jobIds[0])).toMatchObject({
      status: "failed",
      steps: [{ status: "failed", message: "evolve code sync 失败（退出码 1）：磁盘已满。不影响使用，可以在该工作区执行 evolve code sync 重试" }, { status: "done" }],
    });
    expect(index.failedJob(pool)).toBe(jobIds[0]);
    expect(index.failedJob({ ...pool, id: "pool-2" })).toBeUndefined();

    await index.request(pool.id, ["work2"]);
    await started(3);
    calls[2].finish(FAILED);
    await settled(jobIds[1]);
    expect(index.failedJob(pool)).toBe(jobIds[1]);

    await index.request(pool.id, ["work2"]);
    await started(4);
    calls[3].finish();
    await settled(jobIds[2]);
    expect(index.failedJob(pool)).toBeUndefined();
  });

  it("几个工作区都失败时指向最近失败的，它更新成功后指向另一个；停止使用 Evolve、停止该工作区之后都没有", async () => {
    for (const [position, desk] of ["work2", "work3"].entries()) {
      await index.request(pool.id, [desk]);
      await started(position + 1);
      calls[position].finish(FAILED);
      await settled(jobIds[position]);
    }
    expect(index.failedJob(pool)).toBe(jobIds[1]);
    expect(index.failedJob({ ...pool, knowledgeEngine: "none" })).toBeUndefined();
    await index.request(pool.id, ["work3"]);
    await started(3);
    calls[2].finish();
    await settled(jobIds[2]);
    expect(index.failedJob(pool)).toBe(jobIds[0]);
    await index.cancel(key("work2"), REMOVING);
    expect(index.failedJob(pool)).toBeUndefined();
  });

  it("用户看过的失败不再给出，其他工作区的与之后新的失败仍然给出", async () => {
    for (const [position, desk] of ["work2", "work3", "work3"].entries()) {
      await index.request(pool.id, [desk]);
      await started(position + 1);
      calls[position].finish(FAILED);
      await settled(jobIds[position]);
      if (position === 1) {
        index.forget([jobIds[1], "没有这个 job"]);
        expect(index.failedJob(pool)).toBe(jobIds[0]);
      }
    }
    expect(index.failedJob(pool)).toBe(jobIds[2]);
    index.forget([jobIds[0], jobIds[2]]);
    expect(index.failedJob(pool)).toBeUndefined();
  });
});

describe("取消", () => {
  it("运行中的被终止，返回时已经结束；不算失败，后面的照常执行", async () => {
    await index.request(pool.id, ["work2", "work3"]);
    await started(1);
    await index.cancel(key("work2"), REMOVING);
    await started(2);
    calls[1].finish();
    expect(await settled(jobIds[0])).toMatchObject({ status: "succeeded", steps: [{ status: "done", message: REMOVING }, { status: "done" }] });
    expect(index.failedJob(pool)).toBeUndefined();
  });

  it("只在排队的不启动，也不等别的工作区", async () => {
    await index.request(pool.id, ["work2", "work3"]);
    await started(1);
    await index.cancel(key("work3"), REMOVING);
    expect(jobs.get(jobIds[0])?.steps).toMatchObject([{ status: "running" }, { status: "done", message: REMOVING }]);
    calls[0].finish();
    expect(await settled(jobIds[0])).toMatchObject({ status: "succeeded" });
    expect(deskNames()).toEqual(["work2"]);
  });

  it("运行中又排了 1 个时两个都取消，之后可以重新请求；没有任务时什么都不做", async () => {
    await index.cancel(key("work2"), REMOVING);
    await index.request(pool.id, ["work2"]);
    await started(1);
    await index.request(pool.id, ["work2"]);
    await index.cancel(key("work2"), REMOVING);
    for (const jobId of jobIds) expect((await settled(jobId)).steps).toMatchObject([{ status: "done", message: REMOVING }]);
    expect(calls).toHaveLength(1);
    await index.request(pool.id, ["work2"]);
    await started(2);
    calls[1].finish();
    await settled(jobIds[2]);
  });

  it("排队之后、job 开始之前就取消的，不算失败", async () => {
    const { start } = jobs;
    jobs.start = (spec) => {
      queueMicrotask(() => void index.cancel(key("work2"), REMOVING)); // 先于 job 的 run
      return start(spec);
    };
    await index.request(pool.id, ["work2"]);
    expect(await settled(jobIds[0])).toMatchObject({ status: "succeeded", steps: [{ status: "done", message: REMOVING }] });
    expect(calls).toEqual([]);
  });

  it("插件停用时全部终止，之后不再接受请求", async () => {
    await index.request(pool.id, ["work2", "work3"]);
    await started(1);
    await index.stop();
    expect(await settled(jobIds[0])).toMatchObject({ steps: [{ message: "插件已停用，已停止" }, { message: "插件已停用，已停止" }] });
    await index.request(pool.id, ["work4"]);
    expect(jobIds).toHaveLength(1);
  });
});

