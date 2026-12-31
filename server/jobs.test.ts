import { afterEach, describe, expect, it, vi } from "vitest";
import { type JobSnapshot, type JobStep, jobSnapshotSchema } from "../shared/rpc";
import { createJobs } from "./jobs";
import { createDeskLocks } from "./locks";
import type { DeskLease, JobControl, Jobs, JobSpec } from "./types";

const pending = (repo?: string): JobStep => ({ desk: "work2", ...(repo ? { repo } : {}), status: "pending" });

function start(jobs: Jobs, run: (job: JobControl) => Promise<void>, spec: Partial<JobSpec> = {}): string {
  return jobs.start({ poolId: "pool", kind: "reset", steps: [pending("frontend"), pending("backend")], leases: [], run, ...spec });
}

/** 收集推送的快照，结束后返回最终快照。 */
function follow(jobs: Jobs, jobId: string) {
  const events: JobSnapshot[] = [];
  const ended = new Promise<JobSnapshot>((resolve) => {
    jobs.watch(jobId, (snapshot) => {
      events.push(snapshot);
      if (snapshot.status !== "running") resolve(snapshot);
    });
  });
  return { events, ended };
}

const finish = async (job: JobControl): Promise<void> => {
  job.step({ desk: "work2", repo: "frontend" }, { status: "done" });
  job.step({ desk: "work2", repo: "backend" }, { status: "done" });
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("启动与订阅", () => {
  it("start 立即返回 jobId 并登记到书桌锁，run 随后才开始", async () => {
    const locks = createDeskLocks();
    const lease = locks.tryAcquire("pool/work2", { operation: "reset", signature: "" });
    const jobs = createJobs({ newId: () => "job-1" });
    const run = vi.fn(finish);
    expect(start(jobs, run, { leases: [lease as DeskLease] })).toBe("job-1");
    expect(run).not.toHaveBeenCalled();
    expect(locks.holder("pool/work2")?.jobId).toBe("job-1");
    expect((await follow(jobs, "job-1").ended).status).toBe("succeeded");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("T486 首个事件是完整快照，此后每次变化都推送完整快照", async () => {
    const jobs = createJobs({ newId: () => "job-1" });
    start(jobs, async (job) => {
      job.step({ desk: "work2", repo: "frontend" }, { status: "running", message: "切换中" });
      await finish(job);
      job.addDeskStep({ desk: "work2", status: "done", message: "已重置" });
    });
    const { events, ended } = follow(jobs, "job-1");
    // 订阅时 run 还没有开始，首个事件在 watch 返回之前已经收到
    expect(events).toEqual([{ jobId: "job-1", kind: "reset", status: "running", steps: [pending("frontend"), pending("backend")] }]);
    await ended;
    expect(events.map(({ status, steps }) => [status, ...steps.map((step) => step.status)])).toEqual([
      ["running", "pending", "pending"],
      ["running", "running", "pending"],
      ["running", "done", "pending"],
      ["running", "done", "done"],
      ["running", "done", "done", "done"],
      ["succeeded", "done", "done", "done"],
    ]);
    for (const event of events) expect(jobSnapshotSchema.parse(event)).toEqual(event);
  });

  it("T486 不存在的 jobId 推送 lost 且不带 kind", () => {
    const push = vi.fn();
    const cancel = createJobs().watch("job-x", push);
    expect(push.mock.calls).toEqual([[{ jobId: "job-x", status: "lost", steps: [] }]]);
    expect(push.mock.calls[0][0]).not.toHaveProperty("kind");
    expect(jobSnapshotSchema.safeParse(push.mock.calls[0][0]).success).toBe(true);
    cancel();
    cancel();
    expect(createJobs().get("job-x")).toBeNull();
  });

  it("T486 已结束的 job 推送最终快照", async () => {
    const jobs = createJobs();
    const jobId = start(jobs, finish);
    const final = await follow(jobs, jobId).ended;
    const push = vi.fn();
    jobs.watch(jobId, push);
    expect(push.mock.calls).toEqual([[final]]);
    expect(final.status).toBe("succeeded");
    expect(jobs.get(jobId)).toEqual(final);
  });

  it("推送与 get 得到的都是拷贝，改动它们不影响 job", async () => {
    const jobs = createJobs();
    const steps = [pending("frontend")];
    const jobId = start(jobs, async (job) => job.step({ desk: "work2", repo: "frontend" }, { status: "done" }), { steps });
    steps[0].message = "调用方改动";
    jobs.watch(jobId, (snapshot) => {
      snapshot.steps.length = 0;
    });
    const copy = jobs.get(jobId) as JobSnapshot;
    copy.steps[0].status = "failed";
    expect((await follow(jobs, jobId).ended).steps).toEqual([{ desk: "work2", repo: "frontend", status: "done" }]);
  });

  it("取消订阅后不再推送，可重复取消，不影响用同一函数的另一个订阅", async () => {
    const jobs = createJobs();
    const jobId = start(jobs, finish);
    const push = vi.fn();
    const cancel = jobs.watch(jobId, push);
    jobs.watch(jobId, push);
    cancel();
    cancel();
    await follow(jobs, jobId).ended;
    // 两次首个事件，加上剩下那个订阅的 2 次更新与 1 次结束
    expect(push).toHaveBeenCalledTimes(5);
  });

  it("一个订阅者抛错不影响其他订阅者与 job", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const jobs = createJobs();
    const jobId = start(jobs, finish);
    jobs.watch(jobId, () => {
      throw new Error("订阅者出错");
    });
    const { events, ended } = follow(jobs, jobId);
    expect((await ended).status).toBe("succeeded");
    expect(events).toHaveLength(4);
    expect(error).toHaveBeenCalledTimes(4);
  });
});

describe("进度更新", () => {
  it("step 按 desk 与 repo 查找，找不到时以 pending 追加；addDeskStep 总是追加", async () => {
    const jobs = createJobs();
    const jobId = start(
      jobs,
      async (job) => {
        job.step({ desk: "work2", repo: "frontend" }, { status: "done" });
        job.step({ desk: "work3", repo: "frontend" }, { message: "排队中" });
        expect(jobs.get(jobId)?.steps.at(-1)).toEqual({ desk: "work3", repo: "frontend", status: "pending", message: "排队中" });
        job.step({ desk: "work3", repo: "frontend" }, { status: "done" });
        job.addDeskStep({ desk: "work2", status: "done", message: "根目录文件已同步" });
        job.addDeskStep({ desk: "work2", status: "skipped", message: "根目录文件有差异" });
      },
      { steps: [pending("frontend")] },
    );
    expect((await follow(jobs, jobId).ended).steps).toEqual([
      { desk: "work2", repo: "frontend", status: "done" },
      { desk: "work3", repo: "frontend", status: "done", message: "排队中" },
      { desk: "work2", status: "done", message: "根目录文件已同步" },
      { desk: "work2", status: "skipped", message: "根目录文件有差异" },
    ]);
  });

  it("trackDeskStep 追加一条，之后只更新这一条，每次都推送", async () => {
    const jobs = createJobs();
    const jobId = start(jobs, async (job) => {
      job.addDeskStep({ desk: "work2", status: "done", message: "已收集知识" });
      const update = job.trackDeskStep({ desk: "work2", status: "running", message: "0 / 2" });
      update({ status: "running", message: "1 / 2" });
      update({ status: "done", message: "已备份" });
    }, { steps: [] });
    const { events, ended } = follow(jobs, jobId);
    expect((await ended).steps).toEqual([{ desk: "work2", status: "done", message: "已收集知识" }, { desk: "work2", status: "done", message: "已备份" }]);
    expect(events.map(({ steps }) => steps[1]?.message)).toEqual([undefined, undefined, "0 / 2", "1 / 2", "已备份", "已备份"]);
  });

  it("running 只列出该系统中还没有结束的", async () => {
    let release = (): void => undefined;
    const jobs = createJobs();
    const wait = (): Promise<void> => new Promise((resolve) => {
      release = resolve;
    });
    const jobId = start(jobs, wait, { steps: [] });
    const other = start(jobs, finish, { poolId: "other" });
    expect([jobs.running("pool"), jobs.running("other"), jobs.running("none")]).toEqual([[jobId], [other], []]);
    await follow(jobs, other).ended;
    release();
    await follow(jobs, jobId).ended;
    expect([jobs.running("pool"), jobs.running("other")]).toEqual([[], []]);
  });

  it("run 返回之后的更新不改动最终快照", async () => {
    const jobs = createJobs();
    let control!: JobControl;
    const jobId = start(jobs, async (job) => {
      control = job;
      await finish(job);
    });
    const { events, ended } = follow(jobs, jobId);
    const final = await ended;
    const count = events.length;
    control.step({ desk: "work2", repo: "frontend" }, { status: "failed" });
    control.addDeskStep({ desk: "work2", status: "failed" });
    control.abort({ blockedReason: "dirty" });
    expect(jobs.get(jobId)).toEqual(final);
    expect(events).toHaveLength(count);
  });
});

describe("结束", () => {
  it("T486 结束快照推送时书桌锁已释放", async () => {
    const locks = createDeskLocks();
    const keys = ["pool/work2", "pool/work3"];
    const acquire = (key: string) => locks.tryAcquire(key, { operation: "expand", signature: "" });
    const jobs = createJobs();
    const jobId = start(jobs, finish, { leases: keys.map((key) => acquire(key) as DeskLease) });
    const acquired: Array<[string, boolean[]]> = [];
    const ended = new Promise<void>((resolve) => {
      jobs.watch(jobId, ({ status }) => {
        acquired.push([status, keys.map((key) => acquire(key) !== null)]);
        if (status !== "running") resolve();
      });
    });
    await ended;
    expect(acquired).toEqual([
      ["running", [false, false]],
      ["running", [false, false]],
      ["running", [false, false]],
      ["succeeded", [true, true]],
    ]);
  });

  it("一个锁释放时抛错，其余的仍会释放，结束快照照常推送", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const locks = createDeskLocks();
    const good = locks.tryAcquire("pool/work3", { operation: "expand", signature: "" }) as DeskLease;
    const bad: DeskLease = {
      setJobId: () => undefined,
      release: () => {
        throw new Error("释放失败");
      },
    };
    const jobs = createJobs();
    const jobId = start(jobs, finish, { leases: [bad, good] });
    expect((await follow(jobs, jobId).ended).status).toBe("succeeded");
    expect(locks.holder("pool/work3")).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("T486 run 抛错时 step 为 failed 且锁已释放", async () => {
    const locks = createDeskLocks();
    const lease = locks.tryAcquire("pool/work2", { operation: "reset", signature: "" }) as DeskLease;
    const jobs = createJobs();
    const jobId = start(
      jobs,
      async (job) => {
        job.step({ desk: "work2", repo: "frontend" }, { status: "done" });
        job.step({ desk: "work2", repo: "backend" }, { status: "running" });
        throw new Error("磁盘已满");
      },
      { steps: [pending("frontend"), pending("backend"), pending("middleware")], leases: [lease] },
    );
    const final = await follow(jobs, jobId).ended;
    expect(final).toMatchObject({
      status: "failed",
      steps: [
        { repo: "frontend", status: "done" },
        { repo: "backend", status: "failed", message: "磁盘已满" },
        { repo: "middleware", status: "failed", message: "磁盘已满" },
      ],
    });
    expect(final.steps[0]).not.toHaveProperty("message");
    expect(locks.holder("pool/work2")).toBeNull();
  });

  it("run 同步抛错，且没有未完成的 step 时，另加一条 failed", async () => {
    const jobs = createJobs();
    const jobId = start(
      jobs,
      () => {
        throw new Error("启动失败");
      },
      { steps: [{ desk: "work2", repo: "frontend", status: "done" }] },
    );
    expect(await follow(jobs, jobId).ended).toMatchObject({
      status: "failed",
      steps: [
        { desk: "work2", repo: "frontend", status: "done" },
        { desk: "work2", status: "failed", message: "启动失败" },
      ],
    });
  });

  it("run 正常返回却留下未完成的 step 时记为 failed", async () => {
    const jobs = createJobs();
    const jobId = start(jobs, async (job) => job.step({ desk: "work2", repo: "frontend" }, { status: "running" }));
    expect(await follow(jobs, jobId).ended).toMatchObject({
      status: "failed",
      steps: [
        { repo: "frontend", status: "failed", message: "操作结束时该步骤没有结果" },
        { repo: "backend", status: "failed", message: "操作结束时该步骤没有结果" },
      ],
    });
  });

  it("abort 后剩余 step 为 skipped 且 status 为 failed", async () => {
    const jobs = createJobs({ newId: () => "job-1" });
    start(jobs, async (job) => {
      job.step({ desk: "work2", repo: "frontend" }, { status: "running" });
      job.abort({ blockedReason: "check_failed", needsConfirm: ["stale_base"], lastFetchAt: "2026-12-24T00:00:00.000Z" });
      // 只记第一次的原因；之后的 step 更新照常接受
      job.abort({ blockedReason: "dirty", needsConfirm: ["unpushed"] });
      job.addDeskStep({ desk: "work2", status: "done", message: "已恢复" });
    });
    expect(await follow(jobs, "job-1").ended).toEqual({
      jobId: "job-1",
      kind: "reset",
      status: "failed",
      blockedReason: "check_failed",
      needsConfirm: ["stale_base"],
      lastFetchAt: "2026-12-24T00:00:00.000Z",
      steps: [
        { desk: "work2", repo: "frontend", status: "skipped" },
        { desk: "work2", repo: "backend", status: "skipped" },
        { desk: "work2", status: "done", message: "已恢复" },
      ],
    });
  });

  it("abort 没有给出原因、全部 step 都已完成时，status 仍为 failed", async () => {
    const jobs = createJobs();
    const jobId = start(jobs, async (job) => {
      await finish(job);
      job.abort({});
    });
    const final = await follow(jobs, jobId).ended;
    expect(final.status).toBe("failed");
    expect(final).not.toHaveProperty("blockedReason");
    expect(final).not.toHaveProperty("needsConfirm");
  });

  it("abort 之后又抛错时，错误另加一条 failed，不会丢失", async () => {
    const jobs = createJobs();
    const jobId = start(jobs, async (job) => {
      job.abort({ blockedReason: "head_changed" });
      throw new Error("恢复状态失败");
    });
    expect(await follow(jobs, jobId).ended).toMatchObject({
      status: "failed",
      blockedReason: "head_changed",
      steps: [
        { repo: "frontend", status: "skipped" },
        { repo: "backend", status: "skipped" },
        { desk: "work2", status: "failed", message: "恢复状态失败" },
      ],
    });
  });

  it("skipped 不影响 succeeded", async () => {
    const jobs = createJobs();
    const jobId = start(jobs, async (job) => {
      job.step({ desk: "work2", repo: "frontend" }, { status: "done" });
      job.step({ desk: "work2", repo: "backend" }, { status: "skipped", message: "工作区正在执行其他操作" });
    });
    expect((await follow(jobs, jobId).ended).status).toBe("succeeded");
  });
});
