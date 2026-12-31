import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type JobSnapshot, type PoolSummary, registerPoolRpc, startTaskRpc } from "../../shared/rpc";
import { createHarness, type GitCall, type Harness } from "../../test/support/harness";
import { BOARD_FILE, SLOT_FILE } from "../legacy-files";
import type { DeskRecord } from "../types";

const BRANCH = "feat/a";
const REPOS = ["backend", "frontend", "middleware"]; // 与 pool.repos 的顺序相同
const T1 = "2026-12-24T01:00:00.000Z";
const T2 = "2026-12-24T02:00:00.000Z";

let harness: Harness;
let pool: PoolSummary;
beforeEach(async () => {
  harness = await createHarness();
  pool = await harness.registerPool();
  await harness.seedDesk("work2");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await harness.cleanup();
});

// ---- 操作 ----

const start = (input: Partial<RpcInput<typeof startTaskRpc>> = {}): Promise<RpcOutput<typeof startTaskRpc>> =>
  harness.call(startTaskRpc, { workspaceDir: harness.deskPath("work2"), mode: "new", branchName: BRANCH, repos: ["backend", "frontend"], ...input });

const wait = ({ jobId, ...rest }: RpcOutput<typeof startTaskRpc>): Promise<JobSnapshot> => {
  if (jobId === undefined) throw new Error(`job 没有启动：${JSON.stringify(rest)}`);
  return harness.waitJob(jobId);
};
const run = async (input?: Partial<RpcInput<typeof startTaskRpc>>): Promise<JobSnapshot> => wait(await start(input));

/** 只让第一次在该仓中执行的命令失败。 */
function failOnce(command: string, repo: string): void {
  let failed = false;
  harness.onGit(isCommand(command), async ({ cwd }) => {
    if (failed || cwd !== repoPath(repo)) return undefined;
    failed = true;
    return "fail";
  });
}

/** backend 已建好分支，frontend 切换失败。 */
async function startHalfway(): Promise<string> {
  failOnce("switch", "frontend");
  expect(await run()).toMatchObject({ status: "failed" });
  expect(await currentBranch("backend")).toBe(BRANCH);
  return head("backend");
}

/** 远端不可达。 */
const goOffline = (repo: string): Promise<void> => rename(harness.fixture.bare(repo), `${harness.fixture.bare(repo)}.offline`);

// ---- 查询 ----

const git = (cwd: string, ...args: string[]): Promise<string> => harness.fixture.git(cwd, ...args);
const repoPath = (repo: string, desk = "work2"): string => path.join(harness.deskPath(desk), repo);
const head = (repo: string): Promise<string> => git(repoPath(repo), "rev-parse", "HEAD");
const currentBranch = (repo: string): Promise<string> => git(repoPath(repo), "branch", "--show-current");
const trunk = (repo: string): Promise<string> =>
  git(repoPath(repo), "rev-parse", pool.repos.find(({ name }) => name === repo)?.defaultRef ?? "");
const rescued = async (repo: string): Promise<string[]> =>
  (await git(repoPath(repo), "for-each-ref", "--format=%(objectname)", "refs/polydesk/rescue/work2/")).split("\n").filter(Boolean);
/** 各仓的 HEAD、当前分支与全部本地分支。 */
const repoStates = (): Promise<string[][]> => Promise.all(REPOS.map(async (repo) => [
  repo, await head(repo), await currentBranch(repo), await git(repoPath(repo), "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"),
]));
const savedDesk = (): DeskRecord | undefined => harness.deps.registry.read().pools[0].desks.find(({ name }) => name === "work2");
const isCommand = (command: string) => (args: readonly string[]): boolean => args[0] === command;
const callsOf = (command: string, calls: GitCall[] = harness.gitCalls()): GitCall[] => calls.filter(({ args }) => isCommand(command)(args));
const step = (repo: string, fields: object) => expect.objectContaining({ desk: "work2", repo, ...fields });

// ---- 用例 ----

describe("入参与书桌状态", () => {
  it("T458 branchName 以 - 开头时拒绝，registry 与各仓不变", async () => {
    const before = [await repoStates(), harness.deps.registry.read()];
    for (const branchName of ["-x", "--detach", "a b", "a..b", "@{-1}", "HEAD"]) {
      await expect(start({ branchName })).rejects.toThrow(`分支名「${branchName}」不合法`);
    }
    await expect(start({ repos: ["backend", "docs"] })).rejects.toThrow("没有名为 docs 的仓库");
    const inside = repoPath("backend");
    await expect(start({ workspaceDir: inside })).rejects.toThrow(`PolyDesk 中没有这个工作区，可能已在别处删除，请刷新页面：${inside}`);
    expect([await repoStates(), harness.deps.registry.read()]).toEqual(before);
    expect(harness.deps.deskLocks.holder(`${pool.id}/work2`)).toBeNull();
  });

  it("state 为 creating 与 removing 时返回 desk_not_ready", async () => {
    await harness.seedDesk("work3", "creating");
    await harness.seedDesk("work4", "removing");
    for (const desk of ["work3", "work4"]) {
      await expect(start({ workspaceDir: harness.deskPath(desk) })).resolves.toEqual({ ok: false, blockedReason: "desk_not_ready" });
    }
    expect(callsOf("fetch")).toEqual([]);
  });

  it("预检期间 state 变为 removing 时返回 desk_not_ready，不取锁", async () => {
    harness.onGit((args) => args[0] === "for-each-ref", async () => {
      await harness.deps.registry.mutate((draft) => {
        draft.pools[0].desks[1].state = "removing";
      });
    });
    await expect(start()).resolves.toEqual({ ok: false, blockedReason: "desk_not_ready" });
    expect(harness.deps.deskLocks.holder(`${pool.id}/work2`)).toBeNull();
  });

  it("归属标记缺失时返回 not_owner，不重建标记", async () => {
    const marker = path.join(harness.fixture.rootDir, ".polydesk-owner.json");
    await rm(marker);
    await expect(start()).resolves.toEqual({ ok: false, blockedReason: "not_owner" });
    expect(existsSync(marker)).toBe(false);
  });

  it("主书桌可以新建分支，重复勾选的子仓只处理一次", async () => {
    const snapshot = await run({ workspaceDir: harness.fixture.mainDesk, repos: ["frontend", "frontend"] });
    expect(snapshot).toMatchObject({ status: "succeeded", steps: [{ desk: "work1", repo: "frontend", status: "done" }] });
    await expect(git(harness.fixture.mainRepo("frontend"), "branch", "--show-current")).resolves.toBe(BRANCH);
  });

  it("查询在时间预算内没有返回时按 check_failed 处理，不再等待", async () => {
    let finish = (): void => undefined;
    harness.onGit(isCommand("for-each-ref"), () => {
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 18_000);
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const output = await start({ repos: ["backend"] });
    expect(output).toMatchObject({ ok: false, blockedReason: "check_failed", blockedRepos: [{ repo: "backend", message: "查询超时，请稍后重试" }] });
    finish();
  });
});

describe("预检与切换", () => {
  it("T484 工作区不干净（含未跟踪文件）返回 dirty，全部仓不变", async () => {
    await writeFile(path.join(repoPath("frontend"), "new.txt"), "x");
    const before = await repoStates();
    const output = await start();
    expect(output).toEqual({
      ok: false, blockedReason: "dirty", blockedRepos: [{ repo: "frontend", reason: "dirty", message: "1 个文件有未提交的改动" }],
    });
    expect(await repoStates()).toEqual(before);
    expect([...callsOf("fetch"), ...callsOf("update-ref"), ...callsOf("switch")]).toEqual([]);
  });

  it("T484 第 2 个仓已有同名分支时返回 branch_exists 且第 1 个仓不变", async () => {
    await git(harness.fixture.mainRepo("frontend"), "branch", BRANCH);
    const before = await repoStates();
    const output = await start();
    expect(output).toEqual({
      ok: false,
      blockedReason: "branch_exists",
      blockedRepos: [{ repo: "frontend", reason: "branch_exists", message: `已有本地分支 ${BRANCH}，与 ${BRANCH} 同名或互为上下级` }],
    });
    expect(await repoStates()).toEqual(before);
  });

  it("T484 已有 feat 时新建 feat/a 返回 branch_exists", async () => {
    await git(harness.fixture.mainRepo("backend"), "branch", "feat");
    await expect(start()).resolves.toMatchObject({
      ok: false, blockedReason: "branch_exists", blockedRepos: [{ repo: "backend", message: expect.stringContaining("已有本地分支 feat，") }],
    });
  });

  it("T484 P5a push.default=upstream 下新分支没有 upstream，起点为 fetch 后的主干，未勾选的仓不变", async () => {
    const mainRepo = harness.fixture.mainRepo("backend");
    await git(mainRepo, "config", "push.default", "upstream");
    await git(mainRepo, "config", "branch.autoSetupMerge", "always");
    const remote = await harness.fixture.commitRemote("backend");
    const middleware = await head("middleware");
    const snapshot = await run();
    expect(snapshot).toEqual({
      jobId: snapshot.jobId,
      kind: "start-task",
      status: "succeeded",
      steps: [
        { desk: "work2", repo: "backend", status: "done", message: `已新建分支 ${BRANCH}，起点 ${remote.slice(0, 8)}` },
        { desk: "work2", repo: "frontend", status: "done", message: `已新建分支 ${BRANCH}，起点 ${(await trunk("frontend")).slice(0, 8)}` },
      ],
    });
    expect([await head("backend"), await currentBranch("backend"), await currentBranch("frontend")]).toEqual([remote, BRANCH, BRANCH]);
    expect([await head("middleware"), await currentBranch("middleware")]).toEqual([middleware, ""]);
    // 起点是已落盘的 sha，不是主干的名称
    expect(callsOf("switch")[0]).toEqual({ args: ["switch", "--no-overwrite-ignore", "--no-track", "-c", BRANCH, remote], cwd: repoPath("backend") });
    await expect(git(mainRepo, "config", "--get", `branch.${BRANCH}.merge`)).rejects.toThrow("失败（1）");
  });

  it("T484 第 2 个仓切换失败后重跑全部成功，第 1 个仓 HEAD 不变", async () => {
    failOnce("switch", "frontend");
    const failed = await run({ repos: REPOS });
    expect(failed).toMatchObject({ status: "failed", steps: [step("backend", { status: "done" }), step("frontend", { status: "failed" }), step("middleware", { status: "skipped" })] });
    expect(failed.blockedReason).toBeUndefined();
    const backend = await head("backend");
    const frontend = await head("frontend");
    expect(savedDesk()?.startTask).toEqual({ branch: BRANCH, starts: [{ repo: "backend", sha: backend }, { repo: "frontend", sha: frontend }] });

    const mark = harness.gitCalls().length;
    const retried = await run({ repos: REPOS });
    expect(retried).toMatchObject({
      status: "succeeded",
      steps: [step("backend", { status: "done", message: `已在分支 ${BRANCH} 上，未改动` }), step("frontend", { status: "done" }), step("middleware", { status: "done" })],
    });
    expect(await head("backend")).toBe(backend);
    expect(await Promise.all(REPOS.map(currentBranch))).toEqual([BRANCH, BRANCH, BRANCH]);
    const calls = harness.gitCalls().slice(mark);
    const expected = [repoPath("frontend"), repoPath("middleware")];
    expect(callsOf("switch", calls).map(({ cwd }) => cwd)).toEqual(expected);
    expect(callsOf("update-ref", calls).map(({ cwd }) => cwd)).toEqual(expected);
  });

  it("T484 预检之后出现的改动由 job 内的复查拦截，全部仓不变", async () => {
    harness.onGit(isCommand("fetch"), () => writeFile(path.join(repoPath("frontend"), "new.txt"), "x"));
    const before = await repoStates();
    const snapshot = await run();
    expect(snapshot).toMatchObject({
      status: "failed", blockedReason: "dirty", steps: [step("backend", { status: "skipped" }), step("frontend", { status: "failed", blockedReason: "dirty" })],
    });
    expect(await repoStates()).toEqual(before);
    expect([...callsOf("update-ref"), ...callsOf("switch")]).toEqual([]);
    expect(savedDesk()?.startTask).toBeUndefined();
  });

  it("T479 submodule.recurse=true 时 submodule 的 HEAD 不变", async () => {
    const mainRepo = harness.fixture.mainRepo("frontend");
    const source = path.join(harness.fixture.root, "sub-source");
    await mkdir(source);
    await git(source, "init", "--quiet");
    await harness.fixture.commit(source, "s.txt", "1");
    await git(mainRepo, "submodule", "--quiet", "add", source, "libs/sub");
    await git(mainRepo, "commit", "--quiet", "-m", "add submodule");
    await git(mainRepo, "push", "--quiet", "origin", "main");
    await harness.seedDesk("work3");
    const deskRepo = repoPath("frontend", "work3");
    const submodule = path.join(deskRepo, "libs/sub");
    await git(deskRepo, "submodule", "--quiet", "update", "--init");
    const own = await harness.fixture.commit(submodule, "own.txt", "own");
    await git(deskRepo, "commit", "--quiet", "-am", "bump");
    const bumped = await git(deskRepo, "rev-parse", "HEAD");
    await git(mainRepo, "config", "submodule.recurse", "true");

    expect(await run({ workspaceDir: harness.deskPath("work3"), repos: ["frontend"] })).toMatchObject({ status: "succeeded" });
    await expect(git(deskRepo, "rev-parse", "HEAD")).resolves.not.toBe(bumped);
    await expect(git(submodule, "rev-parse", "HEAD")).resolves.toBe(own);
    // 对照：不经插件的 git switch 会移动它
    await git(deskRepo, "-c", "submodule.recurse=false", "switch", "--quiet", "--detach", bumped);
    await git(deskRepo, "switch", "--quiet", BRANCH);
    await expect(git(submodule, "rev-parse", "HEAD")).resolves.not.toBe(own);
  });
});

describe("重跑", () => {
  it("T485 主干前进后重跑仍成功", async () => {
    const backend = await startHalfway();
    await harness.fixture.commitRemote("backend");
    const advanced = await harness.fixture.commitRemote("frontend");
    expect(await run()).toMatchObject({ status: "succeeded" });
    expect([await head("backend"), await head("frontend")]).toEqual([backend, advanced]);
    expect(await trunk("backend")).not.toBe(backend);
  });

  it("T485 主干被强制改写后重跑仍成功", async () => {
    const backend = await startHalfway();
    const rewritten = await Promise.all([["backend", "master"], ["frontend", "main"]].map(async ([repo, name]) => {
      const bare = harness.fixture.bare(repo);
      const sha = await git(bare, "commit-tree", `${name}^{tree}`, "-m", "rewritten");
      await git(bare, "update-ref", `refs/heads/${name}`, sha);
      return sha;
    }));
    expect(await run()).toMatchObject({ status: "succeeded" });
    expect([await head("backend"), await head("frontend")]).toEqual([backend, rewritten[1]]);
    expect(await trunk("backend")).toBe(rewritten[0]);
  });

  it("T485 用户在第 1 个仓的新分支上提交后重跑仍成功且提交保留；有未提交的改动时返回 dirty", async () => {
    await startHalfway();
    await writeFile(path.join(repoPath("backend"), "own.txt"), "own");
    await expect(start()).resolves.toMatchObject({ ok: false, blockedReason: "dirty", blockedRepos: [{ repo: "backend" }] });
    const own = await harness.fixture.commit(repoPath("backend"), "own.txt", "own");
    expect(await run()).toMatchObject({ status: "succeeded" });
    expect([await head("backend"), await currentBranch("backend"), await currentBranch("frontend")]).toEqual([own, BRANCH, BRANCH]);
  });

  it("T485 起点已不是 HEAD 的祖先时不算已完成，返回 branch_exists", async () => {
    await harness.fixture.commitRemote("backend");
    await startHalfway();
    await git(repoPath("backend"), "reset", "--quiet", "--hard", "HEAD~1");
    await expect(start()).resolves.toMatchObject({ ok: false, blockedReason: "branch_exists", blockedRepos: [{ repo: "backend" }] });
  });

  it("T485 同名分支由其他书桌检出返回 branch_exists", async () => {
    await harness.seedDesk("work3");
    await git(repoPath("backend", "work3"), "switch", "--quiet", "-c", BRANCH);
    const before = await repoStates();
    await expect(start()).resolves.toMatchObject({ ok: false, blockedReason: "branch_exists", blockedRepos: [{ repo: "backend" }] });
    expect(await repoStates()).toEqual(before);
  });

  it("T485 用户自建同名分支且没有起点记录返回 branch_exists", async () => {
    await git(repoPath("backend"), "switch", "--quiet", "-c", BRANCH);
    await expect(start()).resolves.toMatchObject({ ok: false, blockedReason: "branch_exists", blockedRepos: [{ repo: "backend" }] });
  });

  it("T485 起点记录属于其他分支名时，用户自建的同名分支仍返回 branch_exists", async () => {
    await startHalfway();
    await git(repoPath("backend"), "switch", "--quiet", "-c", "feat/b");
    await expect(start({ branchName: "feat/b" })).resolves.toMatchObject({ ok: false, blockedReason: "branch_exists", blockedRepos: [{ repo: "backend" }] });
  });

  it("T485 全部成功后 registry 中没有 startTask", async () => {
    await startHalfway();
    expect(savedDesk()?.startTask).toBeDefined();
    expect(await run()).toMatchObject({ status: "succeeded" });
    expect(savedDesk()).toEqual({ index: 2, name: "work2", state: "ready" });
  });

  it("T485 改用其他分支名重跑成功后旧分支仍在，再用旧名返回 branch_exists", async () => {
    const backend = await startHalfway();
    const records: unknown[] = [];
    harness.onGit(isCommand("switch"), async () => void records.push(savedDesk()?.startTask));
    expect(await run({ branchName: "feat/b" })).toMatchObject({ status: "succeeded" });
    // 写入第一个新起点时，旧分支名的起点即失效
    const starts = [{ repo: "backend", sha: await trunk("backend") }, { repo: "frontend", sha: await trunk("frontend") }];
    expect(records).toEqual([{ branch: "feat/b", starts: starts.slice(0, 1) }, { branch: "feat/b", starts }]);
    await expect(git(repoPath("backend"), "rev-parse", `refs/heads/${BRANCH}`)).resolves.toBe(backend);
    expect(await currentBranch("backend")).toBe("feat/b");
    await expect(start()).resolves.toMatchObject({ ok: false, blockedReason: "branch_exists", blockedRepos: [{ repo: "backend" }] });
  });

  it("post-checkout hook 失败时分支已建好，重跑视为已完成", async () => {
    const hook = path.join(harness.fixture.mainRepo("backend"), ".git/hooks/post-checkout");
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(await run()).toMatchObject({ status: "failed", steps: [step("backend", { status: "failed" }), step("frontend", { status: "skipped" })] });
    expect(await currentBranch("backend")).toBe(BRANCH);
    expect(await run()).toMatchObject({ status: "succeeded", steps: [step("backend", { message: `已在分支 ${BRANCH} 上，未改动` }), step("frontend", { status: "done" })] });
  });
});

describe("保管提交与记录起点", () => {
  it("T468 P2a detached 提交在新建分支后可由 rescue ref 找到", async () => {
    const own = await harness.fixture.commit(repoPath("backend"), "own.txt", "own");
    const frontend = await head("frontend");
    expect(await run()).toMatchObject({ status: "succeeded" });
    expect(await head("backend")).not.toBe(own);
    expect(await rescued("backend")).toEqual([own]);
    expect(await rescued("frontend")).toEqual([frontend]);
    expect(await rescued("middleware")).toEqual([]);
  });

  it("T468 rescue ref 写入失败时中止，全部仓 HEAD 与分支不变", async () => {
    failOnce("update-ref", "frontend");
    const before = await repoStates();
    expect(await run()).toMatchObject({
      status: "failed", blockedReason: "check_failed", steps: [step("backend", { status: "skipped" }), step("frontend", { status: "failed", blockedReason: "check_failed" })],
    });
    expect(await repoStates()).toEqual(before);
    expect(callsOf("switch")).toEqual([]);
    expect(savedDesk()?.startTask).toBeUndefined();
  });

  it("写 startTask 失败时不切换", async () => {
    harness.failRegistryWrite(1);
    const before = await repoStates();
    const snapshot = await run();
    expect(snapshot).toMatchObject({
      status: "failed",
      steps: [step("backend", { status: "failed", message: "记录起点失败，未切换：模拟 registry 写入失败" }), step("frontend", { status: "skipped" })],
    });
    expect(snapshot.blockedReason).toBeUndefined();
    expect(callsOf("switch")).toEqual([]);
    expect(await repoStates()).toEqual(before);
  });

  it("清除起点记录失败时写明原因，用同一分支名重跑即可清除", async () => {
    harness.failRegistryWrite(3); // 前 2 次是两个仓的起点
    const snapshot = await run();
    expect(snapshot).toMatchObject({ status: "failed", steps: [step("backend", { status: "done" }), step("frontend", { status: "done" }), { desk: "work2", status: "failed" }] });
    expect(snapshot.steps[2].message).toContain("分支已全部建好，但清除起点记录失败；用同一分支名再执行一次即可");
    expect(savedDesk()?.startTask?.starts).toHaveLength(2);
    expect(await run()).toMatchObject({ status: "succeeded" });
    expect(savedDesk()?.startTask).toBeUndefined();
  });

  /** 第 2 个仓的 rescue ref 即将写入时执行，此时第 1 个仓的已写好。 */
  function onLastRescue(hook: () => void | Promise<void>): void {
    harness.onGit(isCommand("update-ref"), async ({ cwd }) => {
      if (cwd === repoPath("frontend")) await hook();
    });
  }

  it("P9a 写完 rescue ref 后出现新提交时停止并返回 head_changed", async () => {
    let own = "";
    onLastRescue(async () => {
      own ||= await harness.fixture.commit(repoPath("backend"), "own.txt", "own");
    });
    expect(await run()).toMatchObject({
      status: "failed",
      blockedReason: "head_changed",
      steps: [step("backend", { status: "failed", blockedReason: "head_changed", message: "切换前出现了新提交，已停止" }), step("frontend", { status: "skipped" })],
    });
    expect(await head("backend")).toBe(own);
    expect(callsOf("switch")).toEqual([]);
    expect(savedDesk()?.startTask).toBeUndefined();
  });

  it("P9a 等名额期间出现新提交：没有执行 switch，返回 head_changed，新提交仍是该仓的 HEAD", async () => {
    let holding = false;
    const held = new Promise<() => Promise<void>>((resolve, reject) => {
      onLastRescue(() => {
        if (holding) return;
        holding = true;
        harness.holdGit({ slots: 3 }).then(resolve, reject); // 不在这里等：本命令占着其中一个名额
      });
    });
    const output = await start();
    const release = await held;
    while (savedDesk()?.startTask === undefined) await sleep(10); // 写起点之前的那次核对已经通过
    await harness.waitGitIdle();
    const own = await harness.fixture.commit(repoPath("backend"), "own.txt", "own");
    await release();
    expect(await wait(output)).toMatchObject({
      status: "failed", blockedReason: "head_changed", steps: [step("backend", { status: "failed", blockedReason: "head_changed" }), step("frontend", { status: "skipped" })],
    });
    expect(callsOf("switch")).toEqual([]);
    expect([await head("backend"), await currentBranch("backend")]).toEqual([own, ""]);

    expect(await run()).toMatchObject({ status: "succeeded" });
    expect(await rescued("backend")).toContain(own);
  });
});

describe("书桌忙", () => {
  /** 占住全部长命令名额，使 job 停在 fetch。 */
  const holdJob = (): Promise<() => Promise<void>> => harness.holdGit({ slots: 3 });

  it("T487 相同分支名与组件再次调用返回同一 jobId", async () => {
    const release = await holdJob();
    const first = await start();
    expect(first).toEqual({ ok: true, jobId: expect.any(String) });
    await expect(start({ repos: ["frontend", "backend", "frontend"] })).resolves.toEqual(first);
    await release();
    expect(await wait(first)).toMatchObject({ status: "succeeded" });
    expect(callsOf("switch")).toHaveLength(2);
    expect(harness.deps.deskLocks.holder(`${pool.id}/work2`)).toBeNull();
  });

  it("T487 分支名或组件不同时返回 desk_busy 与 activeJobId", async () => {
    const release = await holdJob();
    const first = await start();
    const busy = { ok: false, blockedReason: "desk_busy", activeJobId: first.jobId };
    await expect(start({ branchName: "feat/b" })).resolves.toEqual(busy);
    await expect(start({ repos: ["backend"] })).resolves.toEqual(busy);
    await release();
    expect(await wait(first)).toMatchObject({ status: "succeeded" });
  });

  it("T487 fetch-all 占用时返回 desk_busy，先于其他检查", async () => {
    await writeFile(path.join(repoPath("backend"), "new.txt"), "x");
    const lease = harness.deps.deskLocks.tryAcquire(`${pool.id}/work2`, { operation: "fetch-all", signature: "fetch-all" });
    await expect(start()).resolves.toEqual({ ok: false, blockedReason: "desk_busy" });
    lease?.setJobId("fetch-job");
    await expect(start()).resolves.toEqual({ ok: false, blockedReason: "desk_busy", activeJobId: "fetch-job" });
    lease?.release();
    await expect(start()).resolves.toMatchObject({ blockedReason: "dirty" });
  });

  it("T487 预检期间书桌被占用时返回 desk_busy", async () => {
    harness.onGit(isCommand("for-each-ref"), async () => {
      harness.deps.deskLocks.tryAcquire(`${pool.id}/work2`, { operation: "reset", signature: "reset" })?.setJobId("reset-job");
    });
    await expect(start()).resolves.toEqual({ ok: false, blockedReason: "desk_busy", activeJobId: "reset-job" });
    expect(callsOf("fetch")).toEqual([]);
  });
});

describe("fetch 与主干", () => {
  it("T475 远端主干改名后返回 check_failed，全部仓不变，重新注册新主干后成功", async () => {
    await git(harness.fixture.bare("frontend"), "branch", "-m", "main", "trunk");
    const before = await repoStates();
    const snapshot = await run();
    expect(snapshot).toMatchObject({
      status: "failed",
      blockedReason: "check_failed",
      steps: [step("backend", { status: "skipped" }), step("frontend", { status: "failed", message: expect.stringContaining("基准分支 refs/remotes/origin/main 已不存在") })],
    });
    expect(await repoStates()).toEqual(before);
    expect(callsOf("update-ref")).toEqual([]);

    const repos = [{ name: "frontend", defaultRef: "refs/remotes/origin/trunk" }];
    await expect(harness.call(registerPoolRpc, { name: pool.name, rootDir: pool.rootDir, repos })).resolves.toMatchObject({ ok: true });
    expect(await run()).toMatchObject({ status: "succeeded" });
    expect(await currentBranch("frontend")).toBe(BRANCH);
  });

  it("T488 离线时返回 stale_base 与上次成功 fetch 的时间，全部仓不变", async () => {
    harness.deps.now = () => new Date(T1);
    for (const { name, defaultRef } of pool.repos) await harness.deps.fetcher.fetch({ mainRepo: harness.fixture.mainRepo(name), defaultRef });
    harness.deps.now = () => new Date(T2);
    await goOffline("frontend");
    const before = await repoStates();
    const snapshot = await run();
    expect(snapshot).toMatchObject({
      status: "failed",
      needsConfirm: ["stale_base"],
      lastFetchAt: T1,
      steps: [step("backend", { status: "skipped" }), step("frontend", { status: "failed", message: expect.stringContaining("fetch 失败") })],
    });
    expect(await repoStates()).toEqual(before);
    expect([...callsOf("update-ref"), ...callsOf("switch")]).toEqual([]);
    expect(savedDesk()?.startTask).toBeUndefined();
  });

  it("T488 带 confirmStaleBase 重试以本地主干为起点，书桌级 step 含「可能过时」", async () => {
    const remote = await harness.fixture.commitRemote("frontend");
    await goOffline("frontend");
    expect(await run()).toMatchObject({ status: "failed", needsConfirm: ["stale_base"] });
    const snapshot = await run({ confirmStaleBase: true });
    expect(snapshot).toMatchObject({
      status: "succeeded",
      steps: [step("backend", { status: "done" }), step("frontend", { status: "done" }), { desk: "work2", status: "done", message: expect.stringContaining("可能不是最新") }],
    });
    expect(await head("frontend")).toBe(await trunk("frontend"));
    expect(await head("frontend")).not.toBe(remote);
  });
});

describe("远端同名分支", () => {
  /** 别人推送的分支，本机还没有它的记录。 */
  const push = (repo: string, branch: string): Promise<string> => git(harness.fixture.bare(repo), "branch", branch, "HEAD");
  const taken = (branch: string, name = BRANCH): string => `远端已有分支 origin/${branch}，与 ${name} 同名或互为上下级，请换一个分支名`;

  it.each([["同名", BRANCH], ["上级", "feat"], ["下级", "feat/a/b"]])("%s时在 fetch 之后拦下，写明仓库与分支，全部仓不变", async (_title, branch) => {
    await push("frontend", branch);
    const before = await repoStates();
    expect(await run()).toMatchObject({
      status: "failed",
      blockedReason: "branch_exists",
      steps: [step("backend", { status: "skipped" }), step("frontend", { status: "failed", blockedReason: "branch_exists", message: taken(branch) })],
    });
    expect(await repoStates()).toEqual(before);
    expect([...callsOf("update-ref"), ...callsOf("switch")]).toEqual([]);
    expect(savedDesk()?.startTask).toBeUndefined();
    expect(await run({ branchName: "fix/b" })).toMatchObject({ status: "succeeded" });
  });

  it("几个仓都有时逐仓写明；没有勾选的仓不查", async () => {
    for (const repo of REPOS) await push(repo, BRANCH);
    expect((await run()).steps).toEqual(["backend", "frontend"].map((repo) => step(repo, { status: "failed", message: taken(BRANCH) })));
    await push("middleware", "fix/b");
    expect(await run({ branchName: "fix/b" })).toMatchObject({ status: "succeeded" });
  });

  it("本机记录中有、远端已删除的分支不拦", async () => {
    await push("frontend", BRANCH);
    expect(await run()).toMatchObject({ status: "failed", blockedReason: "branch_exists" });
    await git(harness.fixture.bare("frontend"), "branch", "-D", BRANCH);
    expect(await run()).toMatchObject({ status: "succeeded" });
  });

  it("没有远端的仓不查", async () => {
    const repos = [{ name: "frontend", defaultRef: "refs/heads/main" }];
    await expect(harness.call(registerPoolRpc, { name: pool.name, rootDir: pool.rootDir, repos })).resolves.toMatchObject({ ok: true });
    await git(harness.fixture.mainRepo("frontend"), "update-ref", `refs/remotes/origin/${BRANCH}`, "HEAD");
    expect(await run()).toMatchObject({ status: "succeeded" });
  });

  it("已经在这个分支上的仓推送之后，重跑照旧跳过；其余的仓仍要查", async () => {
    await startHalfway();
    await git(repoPath("backend"), "push", "--quiet", "origin", BRANCH);
    await push("frontend", BRANCH);
    expect(await run()).toMatchObject({ status: "failed", steps: [step("backend", { status: "skipped" }), step("frontend", { status: "failed", message: taken(BRANCH) })] });
    await git(harness.fixture.bare("frontend"), "branch", "-D", BRANCH);
    expect(await run()).toMatchObject({ status: "succeeded", steps: [step("backend", { message: expect.stringContaining("未改动") }), step("frontend", { status: "done" })] });
  });

  it("离线时用本机的基准分支重试，按本机已有的记录检查", async () => {
    const tracked = harness.fixture.mainRepo("frontend");
    await git(tracked, "update-ref", `refs/remotes/origin/${BRANCH}`, "HEAD");
    await goOffline("frontend");
    expect(await run()).toMatchObject({ status: "failed", needsConfirm: ["stale_base"] });
    const blocked = await run({ confirmStaleBase: true });
    expect(blocked).toMatchObject({ status: "failed", blockedReason: "branch_exists" });
    expect(blocked.steps).toContainEqual(step("frontend", { status: "failed", message: taken(BRANCH) }));
    await git(tracked, "update-ref", "-d", `refs/remotes/origin/${BRANCH}`);
    expect(await run({ confirmStaleBase: true })).toMatchObject({ status: "succeeded" });
  });
});

describe("旧版的任务、重复请求与先后新建", () => {
  it("建好分支之后 registry 中没有 tasks 字段，也不生成旧版的任务文件", async () => {
    expect(await run()).toMatchObject({ status: "succeeded", steps: [{ repo: "backend" }, { repo: "frontend" }] });
    expect(JSON.parse(await readFile(path.join(harness.dataDir, "registry.json"), "utf8")).pools[0]).not.toHaveProperty("tasks");
    for (const name of [BOARD_FILE, SLOT_FILE]) expect(existsSync(path.join(harness.deskPath("work2"), name))).toBe(false);
  });

  it("预检期间相同的请求已经启动时，返回它的 jobId", async () => {
    const release = await harness.holdGit({ slots: 3 }); // job 停在 fetch
    let first: ReturnType<typeof start> | undefined;
    harness.onGit(isCommand("for-each-ref"), async () => {
      if (first !== undefined) return;
      first = start();
      await first;
    });
    const second = await start();
    expect(second).toEqual({ ok: true, jobId: expect.any(String) });
    expect(second).toEqual(await first);
    await release();
    expect(await wait(second)).toMatchObject({ status: "succeeded" });
  });

  it("同一分支先后给不同的子仓新建，之后换一个分支名，都成功", async () => {
    expect(await run({ repos: ["backend"] })).toMatchObject({ status: "succeeded" });
    expect(await run({ repos: ["frontend"] })).toMatchObject({ status: "succeeded" });
    expect(await run({ branchName: "feat/b", repos: ["middleware"] })).toMatchObject({ status: "succeeded" });
    expect(await Promise.all(REPOS.map(currentBranch))).toEqual([BRANCH, BRANCH, "feat/b"]);
  });
});

describe("原来是只看不改的工作区", () => {
  const setViewing = (): Promise<void> => harness.deps.registry.mutate((draft) => {
    draft.pools[0].desks[1].viewing = "feat/old";
  });

  it("第 2 个仓切换失败：已有仓库在新分支上，不再记为正在查看", async () => {
    await setViewing();
    await startHalfway();
    expect(savedDesk()).not.toHaveProperty("viewing");
    expect(await run()).toMatchObject({ status: "succeeded" });
  });

  it("第 1 个仓就失败：全部仓仍停在查看的提交上，仍记为正在查看", async () => {
    await setViewing();
    failOnce("switch", "backend");
    expect(await run()).toMatchObject({ status: "failed" });
    expect(savedDesk()?.viewing).toBe("feat/old");
  });

  it("清除记录写入失败时写明，切换失败的原因不变", async () => {
    await setViewing();
    harness.failRegistryWrite(3); // 前两次是记录两个仓的起点
    failOnce("switch", "frontend");
    const job = await run();
    expect(job.steps).toContainEqual(expect.objectContaining({ status: "failed", message: expect.stringContaining("工作区仍记为正在查看 feat/old") }));
    expect(job.steps).toContainEqual(step("frontend", { status: "failed", message: expect.stringContaining("模拟失败") }));
    expect(savedDesk()?.viewing).toBe("feat/old");
  });
});

describe("代码索引", () => {
  it("切换之后在后台建立；没有切换任何仓时不建立；索引失败不影响新建分支", async () => {
    await harness.deps.registry.mutate((draft) => void (draft.pools[0].knowledgeEngine = "maestro"));
    await mkdir(path.join(harness.deskPath("work2"), ".workflow"));
    const synced = (): number => harness.maestroCalls().filter(({ args }) => args[0] === "kg").length;
    expect(await run()).toMatchObject({ kind: "start-task", status: "succeeded" });
    await harness.waitIndex();
    expect(synced()).toBe(1);
    const failed = harness.deps.codeIndex.failedJob(harness.deps.registry.read().pools[0]) ?? "";
    expect(harness.deps.jobs.get(failed)).toMatchObject({ kind: "index", status: "failed", steps: [{ desk: "work2", message: expect.stringContaining("找不到 maestro") }] });

    // 清除起点记录失败后用同一分支名重跑：分支都已建好
    harness.failRegistryWrite(3);
    expect(await run({ branchName: "feat/b" })).toMatchObject({ status: "failed" });
    await harness.waitIndex();
    expect(synced()).toBe(2);
    expect(await run({ branchName: "feat/b" })).toMatchObject({ status: "succeeded" });
    await harness.waitIndex();
    expect(synced()).toBe(2);
  });
});
