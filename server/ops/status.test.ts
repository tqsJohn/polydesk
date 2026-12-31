import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DeskState, deskStatusRpc, poolGitStatusRpc, registerPoolRpc, type RepoGitStatus } from "../../shared/rpc";
import { createFakeMaestro, type FakeMaestro } from "../../test/support/fake-maestro";
import { createHarness, type Harness } from "../../test/support/harness";
import { adapterFor } from "../knowledge-adapter";
import type { PoolConfig } from "../types";

const MAIN = "refs/remotes/origin/main";

let harness: Harness;
beforeEach(async () => {
  harness = await createHarness();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await harness.cleanup();
});

const git = (cwd: string, ...args: string[]): Promise<string> => harness.fixture.git(cwd, ...args);
const deskRepo = (desk: string, repo: string): string => path.join(harness.deskPath(desk), repo);
const readStatus = (workspaceDir = harness.deskPath("work2")) => harness.call(deskStatusRpc, { workspaceDir });
const readRepo = async (repo: string, desk = "work2"): Promise<RepoGitStatus | undefined> =>
  (await readStatus(harness.deskPath(desk))).repos.find((item) => item.repo === repo);
const registryPath = (): string => path.join(harness.dataDir, "registry.json");

async function setup(state?: DeskState) {
  const pool = await harness.registerPool();
  await harness.seedDesk("work2", state);
  return pool;
}

/** 失败的仓只有这三个字段：带上 dirtyFiles 会被显示为干净。 */
function expectFailed(status: RepoGitStatus | undefined, reason: string): void {
  expect(Object.keys(status ?? {}).sort()).toEqual(["check", "checkMessage", "repo"]);
  expect(status).not.toHaveProperty("dirtyFiles");
  expect(status).toMatchObject({ check: "failed", checkMessage: expect.stringContaining(reason) });
}

describe("书桌识别", () => {
  it("没有登记的目录返回 isManaged: false", async () => {
    await setup();
    await expect(readStatus(harness.fixture.rootDir)).resolves.toEqual({ isManaged: false, isMain: false, repos: [], warnings: [] });
  });

  it("经 symlink 打开的 workspaceDir 也能识别，子目录不算", async () => {
    await setup();
    const link = path.join(harness.fixture.root, "link");
    await symlink(harness.fixture.rootDir, link);
    await expect(readStatus(path.join(link, "work2"))).resolves.toMatchObject({ isManaged: true, deskName: "work2" });
    await expect(readStatus(path.join(link, "work2", "frontend"))).resolves.toMatchObject({ isManaged: false });
    await expect(readStatus(deskRepo("work2", "frontend"))).resolves.toMatchObject({ isManaged: false });
  });

  it("T491 registry.json 内容损坏时返回 registryError 含文件路径", async () => {
    await setup();
    await writeFile(registryPath(), "{ broken");
    await harness.restart();
    await expect(readStatus()).resolves.toEqual({
      isManaged: false, isMain: false, repos: [], warnings: [],
      registryError: { path: registryPath(), message: expect.stringContaining("不是合法 JSON") },
    });
    await expect(readFile(registryPath(), "utf8")).resolves.toBe("{ broken");
  });

  it("T491 registry.json 不存在时返回 isManaged: false 且没有 registryError", async () => {
    const status = await readStatus();
    expect(status).toEqual({ isManaged: false, isMain: false, repos: [], warnings: [] });
    expect(status).not.toHaveProperty("registryError");
  });
});

describe("逐仓状态", () => {
  it("主书桌与分身书桌返回身份、健康状态与全部字段", async () => {
    const pool = await setup();
    const main = await git(harness.fixture.mainRepo("frontend"), "rev-parse", "HEAD");
    const clean = { check: "ok", dirtyFiles: 0, behind: 0, behindBase: 0, detachedCommits: 0, unpushedCommits: 0, operations: [] };

    const mainStatus = await readStatus(harness.deskPath("work1"));
    expect(mainStatus).toMatchObject({
      isManaged: true, isMain: true, poolId: pool.id, deskName: "work1", deskState: "ready", health: "ok", warnings: [],
    });
    expect(mainStatus.repos.map(({ repo }) => repo)).toEqual(["backend", "frontend", "middleware"]);
    expect(mainStatus.repos.find(({ repo }) => repo === "frontend")).toEqual({
      ...clean, repo: "frontend", headSha: main, branch: "main", upstream: "tracking", ahead: 0,
    });

    const deskStatus = await readStatus();
    expect(deskStatus).toMatchObject({ isManaged: true, isMain: false, deskName: "work2", health: "ok" });
    expect(deskStatus.healthDetail).toBeUndefined();
    expect(deskStatus.activeJobId).toBeUndefined();
    expect(deskStatus.repos.find(({ repo }) => repo === "frontend")).toEqual({ ...clean, repo: "frontend", headSha: main });
  });

  it("返回未提交文件数、领先与落后数、进行中操作", async () => {
    await setup();
    const work1 = harness.fixture.mainRepo("frontend");
    await harness.fixture.commit(work1, "a.txt", "a");
    await harness.fixture.commit(work1, "b.txt", "b");
    await harness.fixture.commitRemote("frontend");
    await git(work1, "fetch", "--quiet", "origin");
    await writeFile(path.join(work1, "new.txt"), "x");
    await writeFile(path.join(await git(work1, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD"), "x");
    await expect(readRepo("frontend", "work1")).resolves.toMatchObject({
      check: "ok", upstream: "tracking", ahead: 2, behind: 1, dirtyFiles: 1, operations: ["merge"],
    });
  });

  it("detached 且有未保管提交时返回 detachedCommits，省略 branch、upstream 与 ahead", async () => {
    await setup();
    const sha = await harness.fixture.commit(deskRepo("work2", "frontend"), "a.txt", "a");
    await harness.fixture.commitRemote("frontend");
    await git(harness.fixture.mainRepo("frontend"), "fetch", "--quiet", "origin");
    await expect(readRepo("frontend")).resolves.toEqual({
      repo: "frontend", check: "ok", headSha: sha, dirtyFiles: 0, behind: 1, behindBase: 1, detachedCommits: 1, unpushedCommits: 1, operations: [],
    });
  });

  it("已推送、与远端一致的分支落后基准分支时，behind 为 0，behindBase 为落后数", async () => {
    await setup();
    const repo = deskRepo("work2", "frontend");
    await git(repo, "switch", "--quiet", "-c", "feat");
    await harness.fixture.commit(repo, "a.txt", "a");
    await git(repo, "push", "--quiet", "-u", "origin", "feat");
    await harness.fixture.commitRemote("frontend");
    await harness.fixture.commitRemote("frontend");
    await git(repo, "fetch", "--quiet", "origin");
    await expect(readRepo("frontend")).resolves.toMatchObject({ upstream: "tracking", ahead: 0, behind: 0, behindBase: 2 });
  });

  it("T481 P7g upstream 已被删除时返回 upstream: gone 且没有 ahead", async () => {
    await setup();
    const repo = deskRepo("work2", "frontend");
    await harness.fixture.commitRemote("frontend", "feat");
    await git(repo, "fetch", "--quiet", "origin");
    await git(repo, "switch", "--quiet", "--track", "origin/feat");
    await expect(readRepo("frontend")).resolves.toMatchObject({ branch: "feat", upstream: "tracking", ahead: 0 });
    await git(harness.fixture.bare("frontend"), "branch", "-D", "feat");
    await git(repo, "fetch", "--quiet", "--prune", "origin");
    const status = await readRepo("frontend");
    expect(status).toMatchObject({ check: "ok", branch: "feat", upstream: "gone" });
    expect(status?.ahead).toBeUndefined();
  });

  it("主干是本地分支时 behind 相对 defaultRef", async () => {
    await harness.cleanup();
    harness = await createHarness({ repos: [{ name: "frontend", remote: false }] });
    const defaultRef = "refs/heads/main";
    const repo = harness.fixture.mainRepo("frontend");
    const registered = await harness.call(registerPoolRpc, {
      name: "本地", rootDir: harness.fixture.rootDir, repos: [{ name: "frontend", defaultRef }],
    });
    expect(registered.ok).toBe(true);
    await harness.seedDesk("work2");
    await git(deskRepo("work2", "frontend"), "switch", "--quiet", "-c", "feat");
    await harness.fixture.commit(repo, "a.txt", "a");
    await harness.fixture.commit(repo, "b.txt", "b");
    const status = await readRepo("frontend");
    expect(status).toMatchObject({ check: "ok", branch: "feat", upstream: "none", behind: 2 });
    expect(status?.ahead).toBeUndefined();
    await expect(readStatus()).resolves.toMatchObject({ lastFetchAt: undefined, warnings: [] });
  });
});

describe("全部书桌的逐仓状态", () => {
  const readAll = () => harness.call(poolGitStatusRpc, {});

  it("与单张书桌的逐仓状态相同，检查失败的仓不影响其他仓与其他书桌", async () => {
    const pool = await setup();
    await harness.seedDesk("work3");
    await writeFile(path.join(deskRepo("work2", "backend"), "new.txt"), "x");
    await harness.fixture.commit(deskRepo("work2", "frontend"), "a.txt", "a");
    await git(deskRepo("work3", "backend"), "update-index", "--skip-worktree", "README.md");
    const { pools } = await readAll();
    expect(pools.map(({ poolId }) => poolId)).toEqual([pool.id]);
    expect(pools[0].desks.map(({ name }) => name)).toEqual(["work1", "work2", "work3"]);
    for (const { name, repos } of pools[0].desks) expect(repos, name).toEqual((await readStatus(harness.deskPath(name))).repos);
    expect(pools[0].desks[1].repos).toMatchObject([{ repo: "backend", dirtyFiles: 1 }, { repo: "frontend", unpushedCommits: 1 }, { repo: "middleware", dirtyFiles: 0 }]);
    expect(pools[0].desks[2].repos.map(({ check }) => check)).toEqual(["failed", "ok", "ok"]);
  });

  it("忙的与不完整的书桌不返回，也不在其中执行 git status", async () => {
    const pool = await setup();
    await harness.seedDesk("work3", "creating");
    await harness.seedDesk("work4");
    await rm(deskRepo("work4", "backend"), { recursive: true });
    harness.deps.deskLocks.tryAcquire(`${pool.id}/work2`, { operation: "reset", signature: "reset" });
    const { pools } = await readAll();
    expect(pools[0].desks.map(({ name }) => name)).toEqual(["work1"]);
    const scanned = harness.gitCalls().filter(({ args }) => args[0] === "status").map(({ cwd }) => cwd);
    expect(scanned.filter((cwd) => !cwd.startsWith(harness.deskPath("work1")))).toEqual([]);
  });

  it("registry 不可读时返回空列表，原因由 pool.list 给出", async () => {
    await setup();
    await writeFile(registryPath(), "{ broken");
    await harness.restart();
    await expect(readAll()).resolves.toEqual({ pools: [] });
  });
});

describe("T477 检查失败", () => {
  it.each(["--skip-worktree", "--assume-unchanged"])("T477 P7d 存在 %s 条目时 check 为 failed，没有 dirtyFiles 字段", async (flag) => {
    await setup();
    const repo = deskRepo("work2", "frontend");
    await git(repo, "update-index", flag, "README.md");
    await appendFile(path.join(repo, "README.md"), "changed\n");
    expectFailed(await readRepo("frontend"), "本地改动可能不显示：README.md");
  });

  it("T477 隐藏条目只列出前 5 个", async () => {
    await setup();
    const repo = deskRepo("work2", "frontend");
    const files = ["a1", "a2", "a3", "a4", "a5", "a6"];
    for (const file of files) await writeFile(path.join(repo, file), file);
    await git(repo, "add", ".");
    await git(repo, "commit", "--quiet", "-m", "files");
    await git(repo, "update-index", "--skip-worktree", ...files);
    const status = await readRepo("frontend");
    expectFailed(status, "a1、a2、a3、a4、a5");
    expect(status?.checkMessage).not.toContain("a6");
  });

  it("T477 inspect 超时时 check 为 failed，只影响该仓", async () => {
    await setup();
    const { inspect } = harness.deps.repo;
    vi.spyOn(harness.deps.repo, "inspect").mockImplementation((repoPath, defaultRef, deadline) =>
      // 截止时刻已过，runner 不再启动命令，按超时返回
      inspect(repoPath, defaultRef, repoPath === deskRepo("work2", "frontend") ? Date.now() - 1 : deadline));
    const { repos } = await readStatus();
    expectFailed(repos.find(({ repo }) => repo === "frontend"), "查询超时");
    expect(repos.filter(({ check }) => check === "ok").map(({ repo }) => repo)).toEqual(["backend", "middleware"]);
  });

  it("T477 status 命令失败、inspect 抛错时 check 为 failed", async () => {
    await setup();
    harness.onGit((args) => args[0] === "status", async ({ cwd }) => (cwd === deskRepo("work2", "frontend") ? "fail" : undefined));
    expectFailed(await readRepo("frontend"), "模拟失败");
    vi.spyOn(harness.deps.repo, "inspect").mockRejectedValue(new Error("无法启动"));
    for (const status of (await readStatus()).repos) expectFailed(status, "无法启动");
  });

  it("T477 子仓目录缺失时只有该仓 failed，其他仓照常", async () => {
    await setup();
    await rm(deskRepo("work2", "backend"), { recursive: true });
    const { repos, health, healthDetail } = await readStatus();
    expectFailed(repos.find(({ repo }) => repo === "backend"), "仓库目录不存在");
    expect(repos.filter(({ check }) => check === "ok").map(({ repo }) => repo)).toEqual(["frontend", "middleware"]);
    expect({ health, healthDetail }).toEqual({ health: "dir_missing", healthDetail: "目录缺失：backend" });
  });

  it("T477 挂载被中断、没有登记、列不出登记时都是 failed，并写明原因", async () => {
    await setup("creating");
    const lock = path.join(await git(deskRepo("work2", "frontend"), "rev-parse", "--absolute-git-dir"), "locked");
    await writeFile(lock, "initializing");
    await git(harness.fixture.mainRepo("backend"), "worktree", "remove", deskRepo("work2", "backend"));
    await mkdir(deskRepo("work2", "backend"));
    const middleware = harness.fixture.mainRepo("middleware");
    harness.onGit((args) => args[0] === "worktree", async ({ cwd }) => (cwd === middleware ? "fail" : undefined));
    const { repos, health, deskState } = await readStatus();
    expect({ health, deskState }).toEqual({ health: "incomplete", deskState: "creating" });
    const [backend, frontend, last] = repos;
    expectFailed(frontend, "创建中断，需要补全");
    expectFailed(backend, "没有它的 worktree 记录");
    expectFailed(last, "模拟失败");
  });
});

describe("提示与时间", () => {
  it("T475 主干已不存在时 warnings 写明仓名与 ref，该仓 check 仍为 ok 且 behind 为 0", async () => {
    await setup();
    await git(harness.fixture.bare("frontend"), "branch", "-m", "main", "trunk");
    await git(harness.fixture.mainRepo("frontend"), "fetch", "--quiet", "--prune", "origin");
    const { warnings, repos } = await readStatus();
    expect(warnings).toEqual([expect.stringMatching(new RegExp(`^frontend 的基准分支 ${MAIN} 已不存在.*重新扫描仓库.*该仓库的落后数不可用$`))]);
    expect(repos.find(({ repo }) => repo === "frontend")).toMatchObject({ check: "ok", behind: 0 });
    expect(repos.find(({ repo }) => repo === "frontend")?.behindBase).toBeUndefined();
  });

  it("主干查询失败时不提示已不存在", async () => {
    await setup();
    vi.spyOn(harness.deps.repo, "resolveCommit").mockResolvedValueOnce({ ok: false, message: "超时" }).mockRejectedValueOnce(new Error("无法启动"));
    await expect(readStatus()).resolves.toMatchObject({ warnings: [], repos: [{ check: "ok" }, { check: "ok" }, { check: "ok" }] });
  });

  it("归属标记缺失与 Git 版本过低时照常返回状态，另在 warnings 中说明，不重建标记", async () => {
    await setup();
    const owner = path.join(harness.fixture.rootDir, ".polydesk-owner.json");
    await unlink(owner);
    harness.deps.runner = { ...harness.deps.runner, version: async () => ({ supported: false, text: "git version 2.37.0" }) };
    const { warnings, health, repos } = await readStatus();
    expect(warnings).toEqual([expect.stringContaining("归属文件"), expect.stringMatching(/2\.37\.0.*2\.38/)]);
    expect(health).toBe("ok");
    expect(repos.every(({ check }) => check === "ok")).toBe(true);
    await expect(readFile(owner)).rejects.toThrow("ENOENT");
  });

  it("书桌忙时返回 busy 与占用它的 jobId，仍给出逐仓状态", async () => {
    const pool = await setup();
    const lease = harness.deps.deskLocks.tryAcquire(`${pool.id}/work2`, { operation: "reset", signature: "reset" });
    lease?.setJobId("job-1");
    const { health, healthDetail, activeJobId, repos } = await readStatus();
    expect({ health, healthDetail, activeJobId }).toEqual({ health: "busy", healthDetail: "正在执行：重置", activeJobId: "job-1" });
    expect(repos.map(({ check }) => check)).toEqual(["ok", "ok", "ok"]);
  });

  it("打开状态不触发 fetch：gitCalls 中没有 fetch", async () => {
    await setup();
    await readStatus();
    await readStatus(harness.deskPath("work1"));
    await harness.waitGitIdle();
    const commands = harness.gitCalls().map(({ args }) => args[0]);
    expect(commands).toContain("status");
    expect(commands).not.toContain("fetch");
  });

  it("读不到上次成功 fetch 的时间时省略，不影响逐仓状态", async () => {
    await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(harness.deps.fetcher, "lastFetchAt").mockRejectedValue(new Error("无法读取"));
    const status = await readStatus();
    expect(status.lastFetchAt).toBeUndefined();
    expect(status.repos.map(({ check }) => check)).toEqual(["ok", "ok", "ok"]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("没有 deadline 参数的查询一直不返回时，到 18 秒仍给出结果", async () => {
    await setup();
    const never = new Promise<never>(() => undefined);
    vi.spyOn(harness.deps.fetcher, "lastFetchAt").mockReturnValue(never);
    vi.spyOn(harness.deps.repo, "resolveCommit").mockReturnValue(never);
    const { inspect } = harness.deps.repo;
    let remaining = 3;
    // 拨快时钟之前全部 git 查询必须已经结束，否则它们会在拨快时超时
    const inspected = new Promise<void>((resolve) => {
      vi.spyOn(harness.deps.repo, "inspect").mockImplementation((...args) =>
        inspect(...args).finally(() => {
          remaining -= 1;
          if (remaining === 0) resolve();
        }));
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const settled = vi.fn();
    const reading = readStatus().finally(settled);
    await inspected;
    expect(settled).not.toHaveBeenCalled();
    vi.advanceTimersByTime(18_000);
    const status = await reading;
    expect(status).toMatchObject({ health: "ok", warnings: [], repos: [{ check: "ok" }, { check: "ok" }, { check: "ok" }] });
    expect(status.lastFetchAt).toBeUndefined();
  });
});

const editPool = (edit: (pool: PoolConfig) => void) => harness.deps.registry.mutate(({ pools: [pool] }) => edit(pool));

it("registry 中有旧版的任务，字段残缺时照常返回逐仓状态，不返回任务", async () => {
  await setup();
  await editPool((pool) => void Object.assign(pool, { tasks: [{ id: "T-01", status: "in_progress", assignedDesk: "work2" }] }));
  const status = await readStatus();
  expect(status).not.toHaveProperty("currentTask");
  expect(status.repos.map(({ check }) => check)).toEqual(["ok", "ok", "ok"]);
});

describe("知识链接状态", () => {
  let tools: string;
  let fake: FakeMaestro;
  beforeEach(async () => {
    await harness.cleanup();
    tools = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-status-maestro-")));
    fake = await createFakeMaestro(tools);
    harness = await createHarness({ maestroPath: fake.path });
    await setup();
    await mkdir(path.join(harness.fixture.mainDesk, ".workflow"));
  });
  afterEach(() => rm(tools, { recursive: true, force: true }));

  const useEngine = (knowledgeEngine: PoolConfig["knowledgeEngine"]) => editPool((pool) => {
    pool.knowledgeEngine = knowledgeEngine;
  });

  it.each([undefined, "none"] as const)("引擎为 %s 时没有 knowledgeStatus，不启动 maestro", async (knowledgeEngine) => {
    await useEngine(knowledgeEngine);
    const status = await readStatus();
    expect(status).not.toHaveProperty("knowledgeStatus");
    expect(status.warnings).toEqual([]);
    expect(harness.maestroCalls()).toEqual([]);
  });

  it("缺少链接时 linked 为 false 并写明缺哪一个，只读取，不补链接；链接之后为 true", async () => {
    await useEngine("maestro");
    const missing = await readStatus();
    expect(missing.knowledgeStatus).toEqual({ linked: false, detail: "未链接 main。请对该编号执行一次「新建工作区」；仍未链接的，结果中会说明原因" });
    expect(missing.warnings).toEqual([]);
    expect(await fake.calls()).toEqual([{ cwd: harness.deskPath("work2"), args: ["workspace", "list", "--json"] }]);
    expect(existsSync(path.join(harness.deskPath("work2"), ".workflow"))).toBe(false);

    const adapter = adapterFor(harness.deps, harness.deps.registry.read().pools[0]);
    await adapter?.setupDesk({ mainDeskPath: harness.fixture.mainDesk, deskPath: harness.deskPath("work2"), sources: [] });
    expect((await readStatus()).knowledgeStatus).toEqual({ linked: true });
  });

  it("主书桌没有 knowledgeStatus，不启动 maestro", async () => {
    await useEngine("maestro");
    const status = await readStatus(harness.deskPath("work1"));
    expect(status).not.toHaveProperty("knowledgeStatus");
    expect(harness.maestroCalls()).toEqual([]);
  });

  it.each<[string, string, () => Promise<void>]>([
    ["退出码非 0", "模拟失败", () => fake.fail("workspace list", "exit1")],
    ["找不到", "找不到 maestro", () => rm(fake.path)],
    ["一直不结束", "Maestro 响应超时", () => fake.fail("workspace list", "hang")],
  ])("maestro %s时 6 秒内返回，只多一条提示，逐仓状态照常", async (_title, reason, breakMaestro) => {
    await useEngine("maestro");
    await breakMaestro();
    const { maestro } = harness.deps;
    const commands: Array<Promise<unknown>> = [];
    harness.deps.maestro = {
      ...maestro,
      run(args, options) {
        const command = maestro.run(args, options);
        commands.push(command);
        return command;
      },
    };
    const started = Date.now();
    const status = await readStatus();
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(status).not.toHaveProperty("knowledgeStatus");
    expect(status.warnings).toEqual([expect.stringMatching(new RegExp(`^知识状态读取失败：.*${reason}`))]);
    expect(status).toMatchObject({ isManaged: true, health: "ok", repos: [{ check: "ok" }, { check: "ok" }, { check: "ok" }] });
    expect(commands).toHaveLength(1);
    await Promise.all(commands); // 等挂起的进程被终止，否则测试退出后它还在
  });
});
