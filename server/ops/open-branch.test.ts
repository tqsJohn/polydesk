import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  deskStatusRpc, type JobSnapshot, listPoolsRpc, openBranchRpc, resetDeskRpc, startTaskRpc,
} from "../../shared/rpc";
import { createHarness, type Harness } from "../../test/support/harness";
import type { DeskRecord } from "../types";

type Input = RpcInput<typeof openBranchRpc>;
type Output = RpcOutput<typeof openBranchRpc>;

const BRANCH = "feat/a";
const REPOS = ["backend", "frontend", "middleware"]; // 与 pool.repos 的顺序相同
const HAVING = ["backend", "frontend"]; // 有 BRANCH 的仓
const TRUNK: Record<string, string> = {
  backend: "refs/remotes/origin/master", frontend: "refs/remotes/origin/main", middleware: "refs/remotes/origin/main",
};

let harness: Harness;
let poolId: string;
/** 远端 BRANCH 上的提交。 */
let theirs: Record<string, string>;
beforeEach(async () => {
  harness = await createHarness();
  poolId = (await harness.registerPool()).id;
  await harness.seedDesk("work2");
  await harness.seedDesk("work3");
  const shas = await Promise.all(HAVING.map((repo) => harness.fixture.commitRemote(repo, BRANCH)));
  theirs = Object.fromEntries(HAVING.map((repo, index) => [repo, shas[index]]));
  await fetchMains();
});
afterEach(() => harness.cleanup());

// ---- 操作 ----

const git = (cwd: string, ...args: string[]): Promise<string> => harness.fixture.git(cwd, ...args);
const main = (repo: string): string => harness.fixture.mainRepo(repo);
const at = (repo: string, desk = "work2"): string => path.join(harness.deskPath(desk), repo);
const fetchMains = async (): Promise<void> => void (await Promise.all(REPOS.map((repo) => git(main(repo), "fetch", "--quiet", "--prune"))));

const open = (input: Partial<Input> = {}, desk = "work2"): Promise<Output> =>
  harness.call(openBranchRpc, { workspaceDir: harness.deskPath(desk), branchName: BRANCH, purpose: "develop", expectedRepos: HAVING, ...input });
const check = (input: Partial<Input> = {}): Promise<Output> => open({ ...input, expectedRepos: undefined });
const wait = ({ jobId, ...rest }: { jobId?: string }): Promise<JobSnapshot> => {
  if (jobId === undefined) throw new Error(`job 没有启动：${JSON.stringify(rest)}`);
  return harness.waitJob(jobId);
};
const run = async (input?: Partial<Input>, desk?: string): Promise<JobSnapshot> => wait(await open(input, desk));
async function reset(): Promise<JobSnapshot> {
  const workspaceDir = harness.deskPath("work2");
  const { heads } = await harness.call(resetDeskRpc, { workspaceDir });
  return wait(await harness.call(resetDeskRpc, { workspaceDir, confirmedHeads: heads.map(({ repo, headSha }) => ({ repo, headSha })) }));
}

/** 本机建立与远端一致的 BRANCH，不检出。 */
const makeLocal = (repo: string, from = `refs/remotes/origin/${BRANCH}`): Promise<string> => git(main(repo), "branch", BRANCH, from);
/** 在本地分支上直接加一个提交，不经过任何工作区。 */
async function commitLocal(repo: string): Promise<string> {
  const ref = `refs/heads/${BRANCH}`;
  const sha = await git(main(repo), "commit-tree", `${ref}^{tree}`, "-p", ref, "-m", "local");
  await git(main(repo), "update-ref", ref, sha);
  return sha;
}
/** 目标提交跟踪了 .env.local，而工作区中已有同名的被忽略文件：git 拒绝切换，内容不变。 */
async function trackIgnored(repo: string): Promise<string> {
  const other = path.join(harness.fixture.root, `other-${repo}`);
  await git(harness.fixture.root, "clone", "--quiet", "--branch", BRANCH, harness.fixture.bare(repo), other);
  await writeFile(path.join(other, ".env.local"), "default");
  await git(other, "add", "-f", ".env.local");
  await git(other, "commit", "--quiet", "-m", "env");
  await git(other, "push", "--quiet", "origin", BRANCH);
  await writeFile(path.join(at(repo), ".env.local"), "MY-SECRET");
  return git(other, "rev-parse", "HEAD");
}
async function useHook(repo: string, body: string): Promise<void> {
  const hook = path.join(main(repo), ".git/hooks/post-checkout");
  await mkdir(path.dirname(hook), { recursive: true });
  await writeFile(hook, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

// ---- 查询 ----

const head = (repo: string, desk?: string): Promise<string> => git(at(repo, desk), "rev-parse", "HEAD");
const branchOf = (repo: string, desk?: string): Promise<string> => git(at(repo, desk), "branch", "--show-current");
const ref = (repo: string, name: string): Promise<string> => git(main(repo), "rev-parse", name);
const localRef = (repo: string): Promise<string> => ref(repo, `refs/heads/${BRANCH}`);
const states = (): Promise<string[][]> => Promise.all(REPOS.map(async (repo) => [
  await head(repo), await branchOf(repo), await git(at(repo), "status", "--porcelain"), await git(main(repo), "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"),
]));
const savedDesk = (name = "work2"): DeskRecord | undefined => harness.deps.registry.read().pools[0].desks.find((desk) => desk.name === name);
const step = (repo: string, fields: object) => expect.objectContaining({ desk: "work2", repo, ...fields });
const done = (repo: string, message: string) => step(repo, { status: "done", message });
const note = (message: string) => expect.objectContaining({ desk: "work2", message: expect.stringContaining(message) });
const changes = () => harness.gitCalls().filter(({ args }) => ["switch", "update-ref", "branch"].includes(args[0]));

// ---- 用例 ----

describe("只检查", () => {
  it("逐仓写出结果，不启动 job，不改动任何内容", async () => {
    await harness.fixture.commitRemote("frontend");
    await harness.fixture.commitRemote("middleware");
    await fetchMains();
    const before = await states();
    expect(await check()).toEqual({
      ok: true,
      repos: [
        { repo: "backend", action: "create", hasBranch: true, ref: `origin/${BRANCH}`, behindBase: 0 },
        { repo: "frontend", action: "create", hasBranch: true, ref: `origin/${BRANCH}`, behindBase: 1 },
        { repo: "middleware", action: "base", hasBranch: false, ref: "origin/main" },
      ],
    });
    expect((await check({ purpose: "view" })).repos?.map(({ action }) => action)).toEqual(["view", "view", "base"]);
    expect(await states()).toEqual(before);
    expect(changes()).toEqual([]);
    expect(harness.deps.jobs.running(poolId)).toEqual([]);
  });

  it("入参不合法、主工作区：都抛错", async () => {
    await expect(check({ branchName: "-x" })).rejects.toThrow("分支名「-x」不合法");
    await expect(check({ branchName: "@{-1}" })).rejects.toThrow("不合法");
    await expect(open({}, "work1")).rejects.toThrow("主工作区不能打开已有分支");
  });

  it("没有仓库有这个分支；它就是全部仓的基准分支时也一样", async () => {
    expect(await check({ branchName: "nope" })).toMatchObject({ ok: false, blockedReason: "branch_missing", repos: [{ hasBranch: false }, {}, {}] });
    expect(await check({ branchName: "nope", purpose: "view" })).toMatchObject({ ok: false, blockedReason: "branch_missing" });
    expect(await check({ branchName: "main" })).toMatchObject({ blockedReason: "branch_missing" });
  });

  it("与确认的仓库不同时返回 branch_changed 与新的结果，不启动", async () => {
    for (const expectedRepos of [["frontend"], REPOS, []]) {
      expect(await open({ expectedRepos })).toMatchObject({ ok: false, blockedReason: "branch_changed", repos: [{ hasBranch: true }, { hasBranch: true }, { hasBranch: false }] });
    }
    expect(changes()).toEqual([]);
  });
});

describe("继续开发", () => {
  it("create 与 base：从远端建立跟踪分支，没有该分支的仓切到基准最新，写入可恢复的提交", async () => {
    const latest = await harness.fixture.commitRemote("middleware"); // 还没有获取
    const own = await harness.fixture.commit(at("backend"), "own.txt", "own"); // 不属于任何分支的提交
    const job = await run();
    expect(job).toMatchObject({ kind: "open-branch", status: "succeeded" });
    expect(job.steps).toEqual([
      done("backend", `已从 origin/${BRANCH} 建立本地分支`), done("frontend", `已从 origin/${BRANCH} 建立本地分支`), done("middleware", "没有此分支，已切到基准分支最新"),
    ]);
    for (const repo of HAVING) {
      expect(await head(repo)).toBe(theirs[repo]);
      expect(await branchOf(repo)).toBe(BRANCH);
      expect(await git(at(repo), "rev-parse", "--abbrev-ref", "@{upstream}")).toBe(`origin/${BRANCH}`);
    }
    expect([await head("middleware"), await branchOf("middleware")]).toEqual([latest, ""]);
    expect(await git(main("backend"), "for-each-ref", "--format=%(objectname)", "refs/polydesk/rescue/work2/")).toBe(own);
    expect(savedDesk()).not.toHaveProperty("viewing");
  });

  it("forward、switch 与 stay：只落后的先快进，领先的不动，已在该分支上的不快进", async () => {
    await makeLocal("backend");
    await makeLocal("frontend");
    const ahead = await commitLocal("frontend");
    const latest = await harness.fixture.commitRemote("backend", BRANCH);
    await fetchMains();
    expect((await check()).repos).toMatchObject([
      { action: "forward", ref: BRANCH, ahead: 0, behind: 1 }, { action: "switch", ref: BRANCH, ahead: 1, behind: 0 }, { action: "stay", hasBranch: false },
    ]);
    const job = await run();
    expect(job.status).toBe("succeeded");
    expect(job.steps).toEqual(expect.arrayContaining([
      done("backend", `已快进 1 个提交并切换到 ${BRANCH}`), done("frontend", `已切换到 ${BRANCH}`), done("middleware", "没有此分支，已在基准分支最新，未改动"),
    ]));
    expect([await head("backend"), await localRef("backend"), await head("frontend")]).toEqual([latest, latest, ahead]);

    await harness.fixture.commitRemote("backend", BRANCH);
    const again = await run();
    expect(again.steps).toEqual(expect.arrayContaining([done("backend", `已在 ${BRANCH} 上，未改动；落后远端 1 个提交，没有合并`), done("frontend", `已在 ${BRANCH} 上，未改动`)]));
    expect(await head("backend")).toBe(latest);
    expect((await states())[0][2]).toBe("");
  });

  it("本地与远端分叉：切到本地分支，写明各多几个，两边的提交都在，没有合并", async () => {
    await makeLocal("frontend");
    const mine = await commitLocal("frontend");
    const latest = await harness.fixture.commitRemote("frontend", BRANCH);
    const job = await run();
    expect(job.steps).toContainEqual(done("frontend", `已切换到 ${BRANCH}；本地多 1 个、远端多 1 个提交，没有合并`));
    expect([await head("frontend"), await ref("frontend", `refs/remotes/origin/${BRANCH}`)]).toEqual([mine, latest]);
    expect((await git(at("frontend"), "rev-list", "--parents", "-1", "HEAD")).split(" ")).toHaveLength(2);
  });

  it("检查之后远端 ref 又前进：快进到检查时读到的提交；本地分支有新提交则不改动", async () => {
    await makeLocal("backend");
    await makeLocal("frontend");
    const checked = await harness.fixture.commitRemote("backend", BRANCH);
    await harness.fixture.commitRemote("frontend", BRANCH);
    let mine = "";
    let isRescued = false;
    harness.onGit((args) => args[0] === "update-ref" && args[1].startsWith("refs/polydesk/"), async () => {
      if (isRescued) return;
      isRescued = true;
      await harness.fixture.commitRemote("backend", BRANCH);
      await git(main("backend"), "fetch", "--quiet");
      mine = await commitLocal("frontend");
    });
    const job = await run();
    expect(job.status).toBe("failed");
    expect(await head("backend")).toBe(checked);
    expect(job.steps).toContainEqual(step("frontend", { status: "failed" }));
    expect(job.steps).toContainEqual(note("已切换：backend；未切换：frontend"));
    expect([await localRef("frontend"), await branchOf("frontend")]).toEqual([mine, ""]);
    // 处理后可以重试：frontend 已分叉，按本地分支打开
    expect(await run()).toMatchObject({ status: "succeeded" });
    expect(await head("frontend")).toBe(mine);
  });

  it("快进排队期间该分支在别处检出：不移动分支，不切换", async () => {
    const local = await makeLocal("backend").then(() => localRef("backend"));
    const newer = await harness.fixture.commitRemote("backend", BRANCH);
    await fetchMains();
    harness.onGit((args) => args[0] === "update-ref" && args.some((arg) => arg.startsWith("refs/polydesk/rescue/")), async () => {
      if ((await branchOf("backend", "work3")) === "") await git(at("backend", "work3"), "switch", "--quiet", BRANCH);
    });
    const job = await run();
    expect(job.status).toBe("failed");
    expect(job.steps).toContainEqual(step("backend", { status: "failed", message: expect.stringContaining("没有更新它") }));
    expect([await localRef("backend"), await head("backend", "work3")]).toEqual([local, local]);
    expect(local).not.toBe(newer);
  });

  it("post-checkout hook 报错而代码已切换：算完成并写明，其余仓继续", async () => {
    await useHook("backend", "echo 找不到 git-lfs >&2; exit 2");
    const job = await run();
    expect(job.status).toBe("succeeded");
    expect(job.steps).toContainEqual(step("backend", { status: "done" }));
    expect(job.steps).toContainEqual(expect.objectContaining({ status: "skipped", message: expect.stringMatching(/^backend 的代码已切换完成，但仓库自己的 post-checkout hook 报错.*找不到 git-lfs$/) }));
    expect(await branchOf("frontend")).toBe(BRANCH);
  });

  it("一个仓的基准叫 dev，另一个仓有名为 dev 的普通分支：前者切到基准，后者打开", async () => {
    await harness.cleanup();
    harness = await createHarness();
    await Promise.all(["backend", "frontend"].map((repo) => harness.fixture.commitRemote(repo, "dev")));
    await fetchMains();
    await harness.registerPool({ repos: [{ name: "frontend", defaultRef: "refs/remotes/origin/dev" }] });
    await harness.seedDesk("work2");
    expect((await check({ branchName: "dev" })).repos).toMatchObject([{ repo: "backend", action: "create" }, { repo: "frontend", action: "stay", hasBranch: false }, { hasBranch: false }]);
    expect(await run({ branchName: "dev", expectedRepos: ["backend"] })).toMatchObject({ status: "succeeded" });
    expect([await branchOf("backend"), await branchOf("frontend")]).toEqual(["dev", ""]);
  });

  it("基准是本地分支的仓：打开本地分支，不联网", async () => {
    await harness.cleanup();
    harness = await createHarness({ repos: [{ name: "frontend", remote: false }] });
    await harness.registerPool({ repos: [{ name: "frontend", defaultRef: "refs/heads/main" }] });
    await harness.seedDesk("work2");
    await git(main("frontend"), "branch", BRANCH);
    expect((await check()).repos).toEqual([{ repo: "frontend", action: "switch", hasBranch: true, ref: BRANCH, behindBase: 0 }]);
    expect((await check({ purpose: "view" })).repos).toMatchObject([{ action: "view", ref: BRANCH }]);
    expect(await run({ expectedRepos: ["frontend"] })).toMatchObject({ status: "succeeded" });
    expect(await branchOf("frontend")).toBe(BRANCH);
    expect(harness.gitCalls().some(({ args }) => args[0] === "fetch")).toBe(false);
  });
});

describe("拦截：全部仓都不改动", () => {
  async function expectBlocked(input: Partial<Input>, repo: string, reason: string, message: string): Promise<void> {
    const before = await states();
    const count = changes().length;
    expect(await open(input)).toMatchObject({
      ok: false, blockedReason: reason, blockedRepos: [{ repo, reason, message: expect.stringContaining(message) }],
    });
    expect(await states()).toEqual(before);
    expect(changes()).toHaveLength(count);
  }

  it("未提交的改动、未跟踪的文件", async () => {
    await writeFile(path.join(at("frontend"), "README.md"), "mine");
    await expectBlocked({}, "frontend", "dirty", "1 个文件");
    await git(at("frontend"), "restore", ".");
    await writeFile(path.join(at("middleware"), "new.txt"), "mine");
    await expectBlocked({}, "middleware", "dirty", "1 个文件");
    await expectBlocked({ purpose: "view" }, "middleware", "dirty", "1 个文件");
  });

  it("已在别的工作区打开；只看不改不受影响", async () => {
    await git(at("frontend", "work3"), "switch", "--quiet", "--track", `origin/${BRANCH}`);
    await expectBlocked({}, "frontend", "branch_occupied", "已在 work3 打开");
    expect(await run({ purpose: "view" })).toMatchObject({ status: "succeeded" });
    expect([await head("frontend"), await branchOf("frontend"), await branchOf("frontend", "work3")]).toEqual([theirs.frontend, "", BRANCH]);
  });

  it.each([["--merge", BRANCH], ["--update-refs", "lower"]])("别的工作区正在 rebase %s 时不能打开 %s，之后那边能正常完成", async (option, branchName) => {
    const other = at("frontend", "work3");
    await git(other, "switch", "--quiet", "--track", `origin/${BRANCH}`);
    await git(other, "branch", "lower");
    await harness.fixture.commit(other, "README.md", "mine\n");
    await git(main("frontend"), "switch", "--quiet", "-c", "tmp");
    await harness.fixture.commit(main("frontend"), "README.md", "theirs\n");
    await expect(git(other, "rebase", option, "tmp")).rejects.toThrow("失败（1）");
    const from = await ref("frontend", `refs/heads/${branchName}`);
    await expectBlocked({ branchName, expectedRepos: ["frontend"] }, "frontend", "branch_occupied", "work3");
    expect(await ref("frontend", `refs/heads/${branchName}`)).toBe(from);
    await writeFile(path.join(other, "README.md"), "merged\n");
    await git(other, "add", "README.md");
    await git(other, "-c", "core.editor=true", "rebase", "--continue");
    expect(await branchOf("frontend", "work3")).toBe(BRANCH);
  });

  it("只在远端有，而本地已有互为上下级的分支", async () => {
    await git(main("frontend"), "branch", "feat/a/b");
    await expectBlocked({}, "frontend", "branch_exists", "已有本地分支 feat/a/b");
  });

  it("单分支克隆：不能建立跟踪远端的分支，事先拦下并写明办法；只看不改仍可以", async () => {
    await git(main("backend"), "config", "remote.origin.fetch", "+refs/heads/master:refs/remotes/origin/master");
    const refused = await check();
    expect(refused).toMatchObject({ ok: false, blockedRepos: [{ repo: "backend", reason: "check_failed", message: expect.stringContaining(`git remote set-branches --add origin ${BRANCH}`) }] });
    expect((await check({ purpose: "view" })).ok).toBe(true);
    await git(main("backend"), "remote", "set-branches", "--add", "origin", BRANCH);
    expect(await run()).toMatchObject({ status: "succeeded" });
  });

  it("读不到占用情况时为 check_failed", async () => {
    await mkdir(path.join(main("backend"), ".git/BISECT_START"));
    await expectBlocked({}, "backend", "check_failed", "BISECT_START");
  });

  it("检查之后才出现的改动由 job 内的复查拦下", async () => {
    harness.onGit((args) => args[0] === "fetch", async () => writeFile(path.join(at("middleware"), "new.txt"), "mine"));
    const before = (await states()).map(([sha, branch]) => [sha, branch]);
    expect(await run()).toMatchObject({ status: "failed", blockedReason: "dirty" });
    expect((await states()).map(([sha, branch]) => [sha, branch])).toEqual(before);
    expect(changes()).toEqual([]);
  });

  it("获取更新后远端分支已删除：branch_changed 或 branch_missing，不会悄悄切到基准", async () => {
    await git(harness.fixture.bare("backend"), "branch", "-D", BRANCH);
    const changed = await run();
    expect(changed).toMatchObject({ status: "failed", blockedReason: "branch_changed" });
    expect(changed.steps).toContainEqual(note("现在是 frontend，确认时是 backend、frontend"));
    await git(harness.fixture.bare("frontend"), "branch", "-D", BRANCH);
    expect(await run({ expectedRepos: ["frontend"] })).toMatchObject({ status: "failed", blockedReason: "branch_missing" });
    expect(changes()).toEqual([]);
  });

  it("离线：stale_base，确认后用本机的记录", async () => {
    await rename(harness.fixture.bare("frontend"), `${harness.fixture.bare("frontend")}.offline`);
    expect(await run()).toMatchObject({ status: "failed", needsConfirm: ["stale_base"] });
    expect(changes()).toEqual([]);
    expect(await run({ confirmStaleBase: true })).toMatchObject({ status: "succeeded" });
    expect(await head("frontend")).toBe(theirs.frontend);
  });

  it("保存提交之后又有新提交：该仓不切换，写明 head_changed", async () => {
    let own = "";
    harness.onGit((args) => args[0] === "update-ref" && args[1].startsWith("refs/polydesk/"), async ({ cwd }) => {
      if (cwd === at("frontend")) own = await harness.fixture.commit(at("frontend"), "own.txt", "own");
    });
    expect(await run()).toMatchObject({ status: "failed", blockedReason: "head_changed" });
    expect(await head("frontend")).toBe(own);
    await expect(localRef("frontend")).rejects.toThrow();
  });
});

describe("只看不改", () => {
  const viewing = (): string | undefined => savedDesk()?.viewing;
  const view = (input: Partial<Input> = {}): Promise<JobSnapshot> => run({ purpose: "view", ...input });

  it("切到远端分支的提交，不建本地分支；页面与面板都能读到；重置后没有", async () => {
    await makeLocal("frontend");
    await commitLocal("frontend");
    const job = await view();
    expect(job.status).toBe("succeeded");
    expect(job.steps).toContainEqual(done("frontend", `正在查看 origin/${BRANCH}`));
    for (const repo of HAVING) expect([await head(repo), await branchOf(repo)]).toEqual([theirs[repo], ""]);
    await expect(localRef("backend")).rejects.toThrow();
    expect(viewing()).toBe(BRANCH);
    expect(await harness.call(deskStatusRpc, { workspaceDir: harness.deskPath("work2") })).toMatchObject({ viewing: BRANCH });
    const { pools } = await harness.call(listPoolsRpc, {});
    expect(pools[0].desks.map((desk) => desk.viewing)).toEqual([undefined, BRANCH, undefined]);
    expect(await reset()).toMatchObject({ status: "succeeded" });
    expect(savedDesk()).not.toHaveProperty("viewing");
  });

  it("再次查看而没有新提交时不切换；重新创建工作区后不再记为正在查看", async () => {
    await view();
    const before = changes().filter(({ args }) => args[0] === "switch").length;
    expect((await check({ purpose: "view" })).repos?.map(({ action }) => action)).toEqual(["view", "view", "stay"]);
    expect(await view()).toMatchObject({ status: "succeeded" });
    expect(changes().filter(({ args }) => args[0] === "switch")).toHaveLength(before);
    expect(viewing()).toBe(BRANCH);
    for (const repo of REPOS) await git(main(repo), "worktree", "remove", "--force", at(repo));
    expect(await harness.expand(2, 2)).toMatchObject({ status: "succeeded" });
    expect(savedDesk()).not.toHaveProperty("viewing");
  });

  it("之后继续开发或新建分支成功，都清除", async () => {
    await view();
    expect(await run()).toMatchObject({ status: "succeeded" });
    expect(savedDesk()).not.toHaveProperty("viewing");
    await view();
    const started = await harness.call(startTaskRpc, { workspaceDir: harness.deskPath("work2"), mode: "new", branchName: "feat/new", repos: ["middleware"] });
    expect(await wait(started)).toMatchObject({ status: "succeeded" });
    expect(savedDesk()).not.toHaveProperty("viewing");
  });

  it("第 1 个仓就被拒绝：viewing 恢复原值，全部仓不变，处理后可以重试", async () => {
    const latest = await trackIgnored("backend");
    const before = await states();
    const failed = await view();
    expect(failed).toMatchObject({ status: "failed" });
    expect(failed.steps).toContainEqual(note("已切换：无；未切换：backend、frontend"));
    expect(await states()).toEqual(before);
    expect(savedDesk()).not.toHaveProperty("viewing");
    expect(await readFile(path.join(at("backend"), ".env.local"), "utf8")).toBe("MY-SECRET");

    await harness.deps.registry.mutate((draft) => void (draft.pools[0].desks[1].viewing = "feat/old"));
    await view();
    expect(viewing()).toBe("feat/old");

    await rm(path.join(at("backend"), ".env.local"));
    expect(await view()).toMatchObject({ status: "succeeded" });
    expect([viewing(), await head("backend")]).toEqual([BRANCH, latest]);
  });

  it("第 2 个仓才被拒绝：viewing 仍在，工作区不会被当作空闲", async () => {
    await trackIgnored("frontend");
    const failed = await view();
    expect(failed.steps).toContainEqual(note("已切换：backend；未切换：frontend"));
    expect(viewing()).toBe(BRANCH);
    expect(await head("backend")).toBe(theirs.backend);
  });

  it("改为继续开发时第 2 个仓被拒绝：第 1 个仓已在分支上，不再记为正在查看", async () => {
    await view();
    await trackIgnored("frontend"); // 远端有新提交，要切换才会冲突
    const failed = await run();
    expect(failed.steps).toContainEqual(note("已切换：backend；未切换：frontend"));
    expect(await branchOf("backend")).toBe(BRANCH);
    expect(savedDesk()).not.toHaveProperty("viewing");
  });

  it("改为继续开发时只切换了没有该分支的仓：其余仓仍停在查看的提交上，仍记为正在查看", async () => {
    await view();
    await harness.fixture.commitRemote("frontend", "feat/b");
    await harness.fixture.commitRemote("backend"); // backend 没有 feat/b，会切到基准分支最新
    await fetchMains();
    harness.onGit((args) => args[0] === "switch", async ({ cwd }) => (cwd === at("frontend") ? "fail" : undefined));
    const failed = await run({ branchName: "feat/b", expectedRepos: ["frontend"] });
    expect(failed.steps).toContainEqual(note("已切换：backend；未切换：frontend"));
    expect(viewing()).toBe(BRANCH);
  });

  it("记录写入失败：没有切换任何仓", async () => {
    const before = await states();
    harness.failRegistryWrite(1);
    const failed = await view();
    expect(failed).toMatchObject({ status: "failed" });
    expect(failed.steps).toContainEqual(note("未切换任何仓库"));
    expect(await states()).toEqual(before);
  });
});

describe("并发与代码索引", () => {
  it("全部仓已在该分支上时再次打开成功，不改动任何内容", async () => {
    await run();
    const before = await states();
    expect((await run()).status).toBe("succeeded");
    expect(await states()).toEqual(before);
  });

  it("清除记录写入失败：分支已打开，说明再打开一次即可", async () => {
    harness.failRegistryWrite(1);
    const job = await run();
    expect(job.status).toBe("failed");
    expect(job.steps).toContainEqual(note("分支已打开，但更新工作区的记录失败；再打开一次即可"));
    expect(await branchOf("frontend")).toBe(BRANCH);
    expect(await run()).toMatchObject({ status: "succeeded" });
  });

  it("相同的请求返回同一 jobId，不同的为 desk_busy；只检查时也是 desk_busy", async () => {
    const release = await harness.holdGit({ slots: 3 });
    const first = await open();
    expect(first.jobId).toBeDefined();
    expect((await open({ expectedRepos: HAVING.toReversed() })).jobId).toBe(first.jobId);
    const busy = { ok: false, blockedReason: "desk_busy", activeJobId: first.jobId };
    expect(await open({ purpose: "view" })).toEqual(busy);
    expect(await check()).toEqual(busy);
    await release();
    expect(await wait(first)).toMatchObject({ status: "succeeded" });
  });

  it("两个工作区同时打开同一分支：恰好一个成功", async () => {
    const jobs = await Promise.all((await Promise.all([open(), open({}, "work3")])).map(wait));
    expect(jobs.map(({ status }) => status).sort()).toEqual(["failed", "succeeded"]);
    for (const repo of HAVING) {
      const branches = [await branchOf(repo), await branchOf(repo, "work3")];
      expect(branches.filter((branch) => branch === BRANCH).length, repo).toBeLessThanOrEqual(1);
    }
  });

  it("切换之后在后台更新代码索引，没有切换时不更新", async () => {
    await harness.deps.registry.mutate((draft) => void (draft.pools[0].knowledgeEngine = "maestro"));
    await mkdir(path.join(harness.deskPath("work2"), ".workflow"));
    const synced = (): number => harness.maestroCalls().filter(({ args }) => args[0] === "kg").length;
    await run({ purpose: "view" });
    await harness.waitIndex();
    expect(synced()).toBe(1);
    await run();
    await harness.waitIndex();
    expect(synced()).toBe(2);
    await run();
    await harness.waitIndex();
    expect(synced()).toBe(2);
  });
});
