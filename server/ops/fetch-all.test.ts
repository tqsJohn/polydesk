import { existsSync } from "node:fs";
import { rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deskStatusRpc, fetchAllRpc, type JobSnapshot, registerPoolRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../../test/support/harness";

const REPOS = ["backend", "frontend", "middleware"];

let harness: Harness;
beforeEach(async () => {
  harness = await createHarness();
});
afterEach(() => harness.cleanup());

const fetchAll = (desk = "work2") => harness.call(fetchAllRpc, { workspaceDir: harness.deskPath(desk) });
const fetchedRepos = (): string[] =>
  harness.gitCalls().filter(({ args }) => args[0] === "fetch").map(({ cwd }) => path.basename(cwd)).sort();
const done = (desk: string, repo: string) => ({ desk, repo, status: "done", message: "已更新" });

async function start(desk?: string): Promise<string> {
  const { jobId, ...rest } = await fetchAll(desk);
  if (jobId === undefined) throw new Error(`fetch 没有启动：${JSON.stringify(rest)}`);
  return jobId;
}

/** 让 fetch 停在启动之前，直到放行。 */
function holdFetch(): () => void {
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.onGit((args) => args[0] === "fetch", () => released);
  return () => release();
}

async function setup() {
  const pool = await harness.registerPool();
  await harness.seedDesk("work2");
  return pool;
}

describe("T486 去重与进度", () => {
  it("T486 10 张书桌同时 fetch，每个主仓只执行 1 次 fetch 且没有 ref lock 错误", async () => {
    await harness.registerPool();
    const desks = Array.from({ length: 10 }, (_, index) => `work${index + 2}`);
    for (const desk of desks) await harness.seedDesk(desk);
    const tip = await harness.fixture.commitRemote("frontend");
    const release = holdFetch();
    const jobIds = await Promise.all(desks.map(start));
    expect(new Set(jobIds).size).toBe(10);
    await harness.waitGitIdle();
    expect(fetchedRepos()).toEqual(REPOS); // 全部子仓同时发起，没有等前一个仓结束
    release();
    const snapshots = await Promise.all(jobIds.map(harness.waitJob));
    expect(fetchedRepos()).toEqual(REPOS);
    expect(snapshots.map(({ status }) => status)).toEqual(desks.map(() => "succeeded"));
    expect(snapshots.map(({ steps }) => steps)).toEqual(desks.map((desk) => REPOS.map((repo) => done(desk, repo))));
    // 所有书桌共用主仓的远端 ref
    const seen = await Promise.all(desks.map((desk) =>
      harness.fixture.git(path.join(harness.deskPath(desk), "frontend"), "rev-parse", "refs/remotes/origin/main")));
    expect(new Set(seen)).toEqual(new Set([tip]));
  });

  it("T486 首个事件是完整快照，结束后再订阅得到最终快照", async () => {
    await setup();
    const release = holdFetch();
    const jobId = await start();
    const events: JobSnapshot[] = [];
    const stop = harness.deps.jobs.watch(jobId, (snapshot) => void events.push(snapshot));
    expect(events).toEqual([{
      jobId, kind: "fetch-all", status: "running", steps: REPOS.map((repo) => ({ desk: "work2", repo, status: "pending" })),
    }]);
    release();
    const final = await harness.waitJob(jobId);
    stop();
    expect(final).toEqual({ jobId, kind: "fetch-all", status: "succeeded", steps: REPOS.map((repo) => done("work2", repo)) });
    expect(events.at(-1)).toEqual(final);
    const late: JobSnapshot[] = [];
    harness.deps.jobs.watch(jobId, (snapshot) => void late.push(snapshot))();
    expect(late).toEqual([final]);
  });

  it("成功后 desk.status 的上次成功时间更新为本次的时刻", async () => {
    await setup();
    const time = new Date("2026-12-24T01:02:03.000Z");
    harness.deps.now = () => time;
    await harness.waitJob(await start());
    await expect(harness.call(deskStatusRpc, { workspaceDir: harness.deskPath("work2") })).resolves.toMatchObject({ lastFetchAt: time.toISOString() });
  });
});

describe("T487 书桌忙", () => {
  it("T487 fetch-all 运行时再次调用返回同一 jobId，结束后释放书桌锁", async () => {
    await setup();
    const release = holdFetch();
    const jobId = await start();
    await expect(fetchAll()).resolves.toEqual({ jobId });
    release();
    await harness.waitJob(jobId);
    expect(fetchedRepos()).toEqual(REPOS);
    const next = await start();
    expect(next).not.toBe(jobId);
    await expect(harness.waitJob(next)).resolves.toMatchObject({ status: "succeeded" });
  });

  it("T487 同时发起两次，只启动一个 job", async () => {
    await setup();
    const release = holdFetch();
    const [first, second] = await Promise.all([start(), start()]);
    expect(second).toBe(first);
    release();
    await harness.waitJob(first);
    expect(fetchedRepos()).toEqual(REPOS);
  });

  it("T487 其他操作占用书桌时返回 desk_busy 与 activeJobId", async () => {
    const pool = await setup();
    const lease = harness.deps.deskLocks.tryAcquire(`${pool.id}/work2`, { operation: "reset", signature: "reset" });
    lease?.setJobId("job-1");
    await expect(fetchAll()).resolves.toEqual({ blockedReason: "desk_busy", activeJobId: "job-1" });
    expect(fetchedRepos()).toEqual([]);
    // 只锁这一张书桌
    await expect(harness.waitJob(await start("work1"))).resolves.toMatchObject({ status: "succeeded" });
  });

  it("T487 先判断书桌忙，再核对归属标记", async () => {
    await setup();
    const release = holdFetch();
    const jobId = await start();
    await unlink(path.join(harness.fixture.rootDir, ".polydesk-owner.json"));
    await expect(fetchAll()).resolves.toEqual({ jobId });
    release();
    await harness.waitJob(jobId);
    await expect(fetchAll()).resolves.toEqual({ blockedReason: "not_owner" });
  });

  it("T487 占用者没有 jobId 时省略 activeJobId", async () => {
    const pool = await setup();
    harness.deps.deskLocks.tryAcquire(`${pool.id}/work2`, { operation: "remove", signature: "remove" });
    const output = await fetchAll();
    expect(output).toEqual({ blockedReason: "desk_busy" });
    expect(output).not.toHaveProperty("activeJobId");
  });

  it("T487 检查归属标记期间被其他操作占用时返回 desk_busy", async () => {
    const pool = await setup();
    const { version } = harness.deps.runner;
    harness.deps.runner = {
      ...harness.deps.runner,
      version: () => {
        harness.deps.deskLocks.tryAcquire(`${pool.id}/work2`, { operation: "reset", signature: "reset" })?.setJobId("job-2");
        return version();
      },
    };
    await expect(fetchAll()).resolves.toEqual({ blockedReason: "desk_busy", activeJobId: "job-2" });
  });
});

describe("逐仓结果", () => {
  it("逐仓报告失败：一个裸仓不可用时该仓 failed、其余 done，job 为 failed", async () => {
    await setup();
    await rename(harness.fixture.bare("frontend"), `${harness.fixture.bare("frontend")}.away`);
    const snapshot = await harness.waitJob(await start());
    expect(snapshot.status).toBe("failed");
    expect(snapshot.steps).toEqual([
      done("work2", "backend"),
      { desk: "work2", repo: "frontend", status: "failed", message: expect.stringContaining("git fetch 失败") },
      done("work2", "middleware"),
    ]);
  });

  it("主干是本地分支的仓 step 为 skipped，job 仍为 succeeded", async () => {
    await harness.cleanup();
    harness = await createHarness({ repos: [{ name: "frontend" }, { name: "local", remote: false }] });
    const registered = await harness.call(registerPoolRpc, {
      name: "含本地仓", rootDir: harness.fixture.rootDir, repos: [{ name: "local", defaultRef: "refs/heads/main" }],
    });
    expect(registered.ok).toBe(true);
    const snapshot = await harness.waitJob(await start("work1"));
    expect(snapshot.status).toBe("succeeded");
    expect(snapshot.steps).toEqual([
      done("work1", "frontend"),
      { desk: "work1", repo: "local", status: "skipped", message: "基准分支是本地分支，无需获取" },
    ]);
    expect(fetchedRepos()).toEqual(["frontend"]);
  });

  it.each(["creating", "removing"] as const)("state 为 %s 的书桌也能 fetch", async (state) => {
    await harness.registerPool();
    await harness.seedDesk("work2", state);
    await expect(harness.waitJob(await start())).resolves.toMatchObject({ status: "succeeded" });
  });

  it("目录已丢失的书桌也能 fetch", async () => {
    await setup();
    await rm(harness.deskPath("work2"), { recursive: true });
    await expect(harness.waitJob(await start())).resolves.toMatchObject({ status: "succeeded" });
  });
});

describe("守卫", () => {
  it("不是书桌根目录时报错", async () => {
    await setup();
    await expect(fetchAll("work2/frontend")).rejects.toThrow("PolyDesk 中没有这个工作区，可能已在别处删除");
    await expect(fetchAll("work9")).rejects.toThrow("PolyDesk 中没有这个工作区，可能已在别处删除");
  });

  it("T490 归属标记缺失时返回 not_owner，不重建标记，不执行 fetch，也不占用书桌锁", async () => {
    const pool = await setup();
    const owner = path.join(harness.fixture.rootDir, ".polydesk-owner.json");
    await unlink(owner);
    await expect(fetchAll()).resolves.toEqual({ blockedReason: "not_owner" });
    expect(existsSync(owner)).toBe(false);
    expect(fetchedRepos()).toEqual([]);
    expect(harness.deps.deskLocks.holder(`${pool.id}/work2`)).toBeNull();
  });

  it("T491 registry.json 不可读时返回 registry_error", async () => {
    await setup();
    await writeFile(path.join(harness.dataDir, "registry.json"), "{ broken");
    await harness.restart();
    await expect(fetchAll()).resolves.toEqual({ blockedReason: "registry_error" });
    expect(fetchedRepos()).toEqual([]);
  });
});
