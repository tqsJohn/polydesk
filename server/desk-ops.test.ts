import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobSnapshot, JobStep, RepoConfig } from "../shared/rpc";
import { createGitFixture, type GitFixture } from "../test/support/git-fixture";
import { createCodeIndex } from "./code-index";
import { busyResponse, deskContext, fetchBeforeJob, findDeskByDir, findDeskByName, guardWrite, runForEach } from "./desk-ops";
import { localTimeText } from "./data-dir";
import { createGitFetcher } from "./git/fetch";
import { createGitRepo } from "./git/repo";
import { createGitRunner, createMaestroRunner } from "./git/run";
import { createJobs } from "./jobs";
import { createDeskLocks, createKeyedQueue } from "./locks";
import { createOwner } from "./owner";
import { createRegistry } from "./registry";
import type { PoolConfig, ServerDeps } from "./types";

const REGISTRY_ID = "registry-a";
const T1 = "2026-12-24T01:00:00.000Z";
const T2 = "2026-12-24T02:00:00.000Z";
const REPOS: RepoConfig[] = [
  { name: "frontend", defaultRef: "refs/remotes/origin/main" },
  { name: "backend", defaultRef: "refs/remotes/origin/master" },
  { name: "middleware", defaultRef: "refs/remotes/origin/main" },
];

let fixture: GitFixture;
let clock: string;
let pool: PoolConfig;
let ownerFile: string;
let registryFile: string;
let deps: ServerDeps;

async function assemble(options: { gitPath?: string } = {}): Promise<ServerDeps> {
  const now = (): Date => new Date(clock);
  const runner = createGitRunner({ env: fixture.env, ...options });
  const repoLocks = createKeyedQueue();
  const repo = createGitRepo({ runner, repoLocks });
  const jobs = createJobs();
  const maestro = createMaestroRunner({ maestroPath: path.join(fixture.root, "no-maestro") });
  const registry = createRegistry({ filePath: registryFile, now, newRegistryId: () => REGISTRY_ID });
  await registry.load();
  return {
    dataDir: path.dirname(registryFile), now, registry, runner, repo,
    fetcher: createGitFetcher({ runner, repo, repoLocks, now }),
    deskLocks: createDeskLocks(), poolQueue: createKeyedQueue(), jobs, maestro,
    codeIndex: createCodeIndex({ maestro, jobs, registry }),
  };
}

function poolAt(rootDir: string, desks = ["work1", "work2", "work3"]): PoolConfig {
  return {
    id: "pool-00000001", name: "测试系统", rootDir, mainDeskName: "work1", deskPrefix: "work", repos: REPOS,
    syncFiles: [], copyIgnoredFiles: [], cacheDirNames: [],
    desks: desks.map((name, index) => ({ index: index + 1, name, state: "ready" })),
    createdAt: T1, updatedAt: T1,
  };
}

beforeEach(async () => {
  fixture = await createGitFixture();
  clock = T1;
  pool = poolAt(fixture.rootDir);
  ownerFile = path.join(fixture.rootDir, ".polydesk-owner.json");
  registryFile = path.join(fixture.root, "data", "registry.json");
  deps = await assemble();
  await deps.registry.mutate((draft) => void draft.pools.push(pool));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fixture.cleanup();
});

/** 只会报告版本的 git。 */
async function fakeVersion(version: string): Promise<string> {
  const file = path.join(fixture.root, "fake-git");
  await writeFile(file, `#!/bin/sh\necho "git version ${version}"\n`, { mode: 0o755 });
  return file;
}

describe("guardWrite", () => {
  it("归属标记是本插件的，且 registry 与 Git 都可用时放行", async () => {
    await createOwner(fixture.rootDir, REGISTRY_ID);
    expect(await guardWrite(deps, pool)).toBeNull();
  });

  it("T489 归属标记属于其他 registryId 时返回 not_owner", async () => {
    await createOwner(fixture.rootDir, "registry-b");
    const before = await readFile(ownerFile, "utf8");
    expect(await guardWrite(deps, pool)).toBe("not_owner");
    expect(await readFile(ownerFile, "utf8")).toBe(before);
  });

  it("T489 Git 2.37.0 返回 git_too_old，先于归属标记", async () => {
    const old = await assemble({ gitPath: await fakeVersion("2.37.0") });
    expect(await guardWrite(old, pool)).toBe("git_too_old");
    await createOwner(fixture.rootDir, REGISTRY_ID);
    expect(await guardWrite(old, pool)).toBe("git_too_old");
  });

  it("T489 查不到 Git 版本时同样拒绝", async () => {
    await createOwner(fixture.rootDir, REGISTRY_ID);
    expect(await guardWrite(await assemble({ gitPath: path.join(fixture.root, "missing") }), pool)).toBe("git_too_old");
  });

  it("T490 标记缺失返回 not_owner 且没有重建文件", async () => {
    expect(await guardWrite(deps, pool)).toBe("not_owner");
    expect(existsSync(ownerFile)).toBe(false);
  });

  it("T490 标记内容损坏返回 not_owner", async () => {
    await writeFile(ownerFile, "{");
    expect(await guardWrite(deps, pool)).toBe("not_owner");
    expect(await readFile(ownerFile, "utf8")).toBe("{");
  });

  it("T491 registry 不可读时先返回 registry_error", async () => {
    await writeFile(registryFile, "{");
    const broken = await assemble({ gitPath: await fakeVersion("2.37.0") });
    expect(existsSync(ownerFile)).toBe(false);
    expect(await guardWrite(broken, pool)).toBe("registry_error");
    expect(await readFile(registryFile, "utf8")).toBe("{");
  });
});

describe("定位书桌", () => {
  it("deskContext 给出路径、是否主书桌与锁的 key", () => {
    const main = deskContext(pool, pool.desks[0]);
    expect(main).toMatchObject({ isMain: true, deskKey: "pool-00000001/work1" });
    const desk = deskContext(pool, pool.desks[1]);
    expect(desk).toMatchObject({ pool, desk: pool.desks[1], isMain: false, deskKey: "pool-00000001/work2" });
    expect(desk.paths).toMatchObject({ root: fixture.rootDir, desk: path.join(fixture.rootDir, "work2") });
    expect(desk.paths.repo("frontend")).toBe(path.join(fixture.rootDir, "work2", "frontend"));
  });

  it("findDeskByName 只认完全相同的池与名称", () => {
    expect(findDeskByName(deps, pool.id, "work2")?.deskKey).toBe("pool-00000001/work2");
    expect(findDeskByName(deps, pool.id, "work")).toBeNull();
    expect(findDeskByName(deps, "pool-00000002", "work2")).toBeNull();
  });

  const find = async (dir: string): Promise<string | undefined> => (await findDeskByDir(deps, dir))?.desk.name;

  it("findDeskByDir 按原文匹配时不要求目录存在", async () => {
    expect(await find(`${path.join(fixture.rootDir, "work2")}${path.sep}`)).toBe("work2");
    expect(existsSync(path.join(fixture.rootDir, "work2"))).toBe(false);
    expect(await find(path.join(fixture.rootDir, "work22"))).toBeUndefined();
    expect(await find(fixture.rootDir)).toBeUndefined();
  });

  it("T483 总目录经 symlink 时按真实路径能找到书桌，子目录不算", async () => {
    const link = path.join(fixture.root, "link");
    await symlink(fixture.rootDir, link);
    await mkdir(path.join(fixture.rootDir, "work2", "frontend"), { recursive: true });
    await deps.registry.mutate((draft) => {
      draft.pools[0].rootDir = link;
    });
    expect(await find(path.join(fixture.rootDir, "work2"))).toBe("work2");
    expect(await find(path.join(link, "work2"))).toBe("work2");
    expect(await find(path.join(fixture.rootDir, "work2", "frontend"))).toBeUndefined();
    expect(await find(path.join(link, "work2", "frontend"))).toBeUndefined();
  });

  it("T483 传入的目录经 symlink 时同样能找到；其他书桌解析失败不影响", async () => {
    const link = path.join(fixture.root, "link");
    await symlink(fixture.rootDir, link);
    await symlink(path.join(fixture.root, "gone"), path.join(fixture.rootDir, "work2"));
    await mkdir(path.join(fixture.rootDir, "work3"));
    expect(await find(path.join(link, "work3"))).toBe("work3");
  });

  it("按原文相同的书桌优先于经 symlink 指向同一目录的书桌", async () => {
    await mkdir(path.join(fixture.rootDir, "work3"));
    await symlink(path.join(fixture.rootDir, "work3"), path.join(fixture.rootDir, "work2"));
    expect(await find(path.join(fixture.rootDir, "work3"))).toBe("work3");
  });
});

describe("busyResponse", () => {
  const signature = JSON.stringify(["feat/a", ["backend", "frontend"]]);

  it("T487 相同签名返回 jobId，不同签名返回 desk_busy 与 activeJobId", () => {
    const holder = { operation: "start-task", signature, jobId: "job-1" } as const;
    const busy = { blockedReason: "desk_busy", activeJobId: "job-1" };
    expect(busyResponse(holder, { operation: "start-task", signature })).toEqual({ jobId: "job-1" });
    expect(busyResponse(holder, { operation: "start-task", signature: JSON.stringify(["feat/b", ["backend", "frontend"]]) })).toEqual(busy);
    expect(busyResponse(holder, { operation: "reset", signature })).toEqual(busy);
    expect(busyResponse({ operation: "reset", signature: "reset", jobId: "job-1" }, { operation: "reset", signature: "preview" })).toEqual(busy);
  });

  it("T487 占用者没有 jobId 时省略 activeJobId", () => {
    const response = busyResponse({ operation: "remove", signature: "remove" }, { operation: "remove", signature: "remove" });
    expect(response).toStrictEqual({ blockedReason: "desk_busy" });
  });
});

describe("runForEach", () => {
  /** 每个任务停在自己的 Promise 上，由测试决定何时结束。 */
  function gated(count: number) {
    const started: number[] = [];
    const gates: Array<{ resolve(value: string): void; reject(error: Error): void }> = [];
    const task = (index: number): Promise<string> =>
      new Promise((resolve, reject) => {
        started.push(index);
        gates[index] = { resolve, reject };
      });
    return { items: Array.from({ length: count }, (_, index) => index), started, gates, task };
  }

  it("并发不超过 limit，结果与输入的顺序相同", async () => {
    const { items, started, gates, task } = gated(4);
    const result = runForEach(items, 2, task);
    expect(started).toEqual([0, 1]);
    gates[1].resolve("b");
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2]));
    gates[2].resolve("c");
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3]));
    gates[3].resolve("d");
    gates[0].resolve("a");
    expect(await result).toEqual(["a", "b", "c", "d"]);
  });

  it("某项抛错时不再启动新的项，等已启动的结束后抛出第一个错误", async () => {
    const { items, started, gates, task } = gated(4);
    const settled = vi.fn();
    const result = runForEach(items, 2, task).finally(settled);
    const outcome = expect(result).rejects.toThrow("第一个");
    gates[1].reject(new Error("第一个"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    gates[0].reject(new Error("第二个"));
    await outcome;
    expect(started).toEqual([0, 1]);
  });

  it("没有任何项时返回空数组；有项而并发数小于 1 时抛错，不当作全部完成", async () => {
    const task = vi.fn(async () => true);
    expect(await runForEach([], 0, task)).toEqual([]);
    await expect(runForEach([1], 0, task)).rejects.toThrow("并发数必须不小于 1：0");
    await expect(runForEach([1], Number.NaN, task)).rejects.toThrow("并发数必须不小于 1");
    expect(task).not.toHaveBeenCalled();
  });
});

describe("fetchBeforeJob", () => {
  /** 在 job 中执行，返回它的返回值与最终快照。 */
  async function runFetch(options: { repos?: RepoConfig[]; desks?: string[]; confirmStaleBase?: boolean } = {}) {
    const { repos = REPOS, desks = ["work2"], confirmStaleBase = false } = options;
    let returned: boolean | undefined;
    const steps = desks.flatMap((desk) => repos.map(({ name }): JobStep => ({ desk, repo: name, status: "pending" })));
    const jobId = deps.jobs.start({
      poolId: "pool", kind: "reset",
      steps,
      leases: [],
      run: async (job) => {
        returned = await fetchBeforeJob(deps, job, { pool, repos, desks, confirmStaleBase });
        if (returned) for (const { desk, repo } of steps) job.step({ desk, repo }, { status: "done" });
      },
    });
    const snapshot = await new Promise<JobSnapshot>((resolve) => {
      deps.jobs.watch(jobId, (event) => {
        if (event.status !== "running") resolve(event);
      });
    });
    return { returned, snapshot };
  }

  const breakRemote = (name: string): Promise<void> => rename(fixture.bare(name), `${fixture.bare(name)}.away`);
  const git = (cwd: string, ...args: string[]): Promise<string> => fixture.git(cwd, ...args);

  /** 主书桌与 work2 的全部 HEAD，加上 registry.json 的内容。 */
  async function readState() {
    const directories = REPOS.flatMap(({ name }) => [fixture.mainRepo(name), path.join(fixture.rootDir, "work2", name)]);
    return {
      heads: await Promise.all(directories.map((cwd) => git(cwd, "rev-parse", "HEAD"))),
      registry: await readFile(registryFile, "utf8"),
    };
  }
  const mountDesk = (): Promise<unknown> =>
    Promise.all(REPOS.map(({ name, defaultRef }) =>
      git(fixture.mainRepo(name), "worktree", "add", "--quiet", "--detach", path.join(fixture.rootDir, "work2", name), defaultRef)));

  it("全部成功时返回 true，每个主仓只 fetch 一次，不增加 step", async () => {
    const tip = await fixture.commitRemote("frontend");
    const fetch = vi.spyOn(deps.fetcher, "fetch");
    const { returned, snapshot } = await runFetch({ desks: ["work2", "work3"] });
    expect(returned).toBe(true);
    expect(fetch.mock.calls.map(([{ mainRepo, defaultRef }]) => [mainRepo, defaultRef])).toEqual(
      REPOS.map(({ name, defaultRef }) => [fixture.mainRepo(name), defaultRef]),
    );
    expect(await git(fixture.mainRepo("frontend"), "rev-parse", "refs/remotes/origin/main")).toBe(tip);
    expect(snapshot).toMatchObject({ status: "succeeded" });
    expect(snapshot.steps).toHaveLength(6);
  });

  it("T475 远端主干改名后返回 false，快照为 check_failed 且逐仓 step 有说明，HEAD 与 registry 不变", async () => {
    await mountDesk();
    const before = await readState();
    await git(fixture.bare("frontend"), "branch", "-m", "main", "trunk");
    await git(fixture.bare("backend"), "branch", "-m", "master", "trunk");

    const { returned, snapshot } = await runFetch({ desks: ["work2", "work3"] });
    expect(returned).toBe(false);
    expect(snapshot).toMatchObject({ status: "failed", blockedReason: "check_failed" });
    expect(snapshot.needsConfirm).toBeUndefined();
    const failed = (desk: string, repo: string, ref: string): JobStep => ({
      desk, repo, status: "failed", blockedReason: "check_failed",
      message: `基准分支 ${ref} 已不存在（远端可能已改名或删除该分支），请在 PolyDesk 页面打开该项目的设置，点「重新扫描仓库」，为 ${repo} 选择新的基准分支`,
    });
    expect(snapshot.steps).toEqual(["work2", "work3"].flatMap((desk) => [
      failed(desk, "frontend", "refs/remotes/origin/main"),
      failed(desk, "backend", "refs/remotes/origin/master"),
      { desk, repo: "middleware", status: "skipped" },
    ]));
    expect(await readState()).toEqual(before);

    const renewed = REPOS.map((repo) => (repo.name === "middleware" ? repo : { ...repo, defaultRef: "refs/remotes/origin/trunk" }));
    expect((await runFetch({ repos: renewed })).returned).toBe(true);
  });

  it("T475 确认使用本地主干不放行主干失效；查询主干失败时取其原因", async () => {
    await breakRemote("backend");
    await git(fixture.mainRepo("backend"), "update-ref", "-d", "refs/remotes/origin/master");
    const invalid = await runFetch({ confirmStaleBase: true });
    expect(invalid.returned).toBe(false);
    expect(invalid.snapshot).toMatchObject({ status: "failed", blockedReason: "check_failed" });

    vi.spyOn(deps.repo, "resolveCommit").mockResolvedValue({ ok: false, message: "git rev-parse 超时" });
    const { returned, snapshot } = await runFetch({ repos: [REPOS[0]] });
    expect(returned).toBe(false);
    expect(snapshot).toMatchObject({ status: "failed", blockedReason: "check_failed" });
    expect(snapshot.steps).toEqual([
      { desk: "work2", repo: "frontend", status: "failed", blockedReason: "check_failed", message: "git rev-parse 超时" },
    ]);
  });

  it("T488 fetch 失败且未确认时为 stale_base，已确认时返回 true 并追加书桌级 step", async () => {
    await mountDesk();
    expect((await runFetch()).returned).toBe(true);
    const before = await readState();
    clock = T2;
    await breakRemote("frontend");
    await breakRemote("backend");

    const refused = await runFetch();
    expect(refused.returned).toBe(false);
    expect(refused.snapshot).toMatchObject({ status: "failed", needsConfirm: ["stale_base"], lastFetchAt: T1 });
    expect(refused.snapshot.blockedReason).toBeUndefined();
    expect(refused.snapshot.lastFetchAt).not.toBe(T2);
    expect(refused.snapshot.steps).toEqual([
      { desk: "work2", repo: "frontend", status: "failed", message: expect.stringMatching(/^获取远端更新失败：git fetch 失败/) },
      { desk: "work2", repo: "backend", status: "failed", message: expect.stringMatching(/^获取远端更新失败：git fetch 失败/) },
      { desk: "work2", repo: "middleware", status: "skipped" },
    ]);
    expect(await readState()).toEqual(before);

    const accepted = await runFetch({ desks: ["work2", "work3"], confirmStaleBase: true });
    expect(accepted.returned).toBe(true);
    expect(accepted.snapshot).toMatchObject({ status: "succeeded" });
    const message = `frontend、backend 获取远端更新失败，已按确认使用本地的基准分支，可能不是最新（上次获取：${localTimeText(T1)}）`;
    expect(accepted.snapshot.steps.filter(({ repo }) => repo === undefined)).toEqual([
      { desk: "work2", status: "done", message },
      { desk: "work3", status: "done", message },
    ]);
  });

  it("T488 没有成功记录时省略 lastFetchAt，说明中写未知；读取时间出错也不盖过 stale_base", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await breakRemote("frontend");
    const unknown = await runFetch();
    expect(unknown.snapshot.needsConfirm).toEqual(["stale_base"]);
    expect(unknown.snapshot).not.toHaveProperty("lastFetchAt");
    const accepted = await runFetch({ confirmStaleBase: true });
    expect(accepted.snapshot.steps.at(-1)?.message).toContain("（上次获取：未知）");
    expect(warn).not.toHaveBeenCalled();

    vi.spyOn(deps.fetcher, "lastFetchAt").mockRejectedValue(new Error("意外错误"));
    const failing = await runFetch();
    expect(failing.returned).toBe(false);
    expect(failing.snapshot.needsConfirm).toEqual(["stale_base"]);
    expect(failing.snapshot).not.toHaveProperty("lastFetchAt");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("T471 主干是本地分支时跳过 fetch，不产生 stale_base 与 step；分支不存在时仍为 check_failed", async () => {
    await rm(fixture.bare("frontend"), { recursive: true });
    const local = [{ name: "frontend", defaultRef: "refs/heads/main" }];
    const { returned, snapshot } = await runFetch({ repos: local });
    expect(returned).toBe(true);
    expect(snapshot.steps).toEqual([{ desk: "work2", repo: "frontend", status: "done" }]);

    const missing = await runFetch({ repos: [{ name: "frontend", defaultRef: "refs/heads/gone" }] });
    expect(missing.returned).toBe(false);
    expect(missing.snapshot).toMatchObject({ status: "failed", blockedReason: "check_failed" });
  });
});
