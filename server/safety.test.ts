import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockedRepo, RepoConfig } from "../shared/rpc";
import { createGitFixture, type GitFixture } from "../test/support/git-fixture";
import { createCodeIndex } from "./code-index";
import { deskContext } from "./desk-ops";
import { createGitFetcher } from "./git/fetch";
import { createGitRepo } from "./git/repo";
import { createGitRunner, createMaestroRunner } from "./git/run";
import { createJobs } from "./jobs";
import { createDeskLocks, createKeyedQueue } from "./locks";
import { createRegistry } from "./registry";
import {
  activityConfirmations, checkFailedMessage, compareHeads, gitConfirmations, inspectDesk, newGitConfirmations,
} from "./safety";
import type { DeskActivity, DeskContext, GitPrecheck, RepoInspection, ServerDeps } from "./types";

const FRONTEND: RepoConfig = { name: "frontend", defaultRef: "refs/remotes/origin/main" };
const BACKEND: RepoConfig = { name: "backend", defaultRef: "refs/remotes/origin/master" };
const REPOS = [FRONTEND, BACKEND];

type Heads = GitPrecheck["heads"];

describe("inspectDesk", () => {
  let fixture: GitFixture;
  let ctx: DeskContext;
  let deps: ServerDeps;

  function assemble(options: Parameters<typeof createGitRunner>[0] = {}): ServerDeps {
    const dataDir = path.join(fixture.root, "data");
    const now = (): Date => new Date();
    const runner = createGitRunner({ env: fixture.env, ...options });
    const repoLocks = createKeyedQueue();
    const repo = createGitRepo({ runner, repoLocks });
    const jobs = createJobs();
    const maestro = createMaestroRunner({ maestroPath: path.join(fixture.root, "no-maestro") });
    const registry = createRegistry({ filePath: path.join(dataDir, "registry.json") });
    return {
      dataDir, now, runner, repo, registry,
      fetcher: createGitFetcher({ runner, repo, repoLocks, now }),
      deskLocks: createDeskLocks(), poolQueue: createKeyedQueue(), jobs, maestro,
      codeIndex: createCodeIndex({ maestro, jobs, registry }),
    };
  }

  beforeEach(async () => {
    fixture = await createGitFixture({ repos: [{ name: "frontend" }, { name: "backend", trunk: "master" }] });
    const desk = { index: 2, name: "work2", state: "ready" } as const;
    ctx = deskContext(
      {
        id: "pool-00000001", name: "测试系统", rootDir: fixture.rootDir, mainDeskName: "work1", deskPrefix: "work", repos: REPOS,
        syncFiles: [], copyIgnoredFiles: [], cacheDirNames: [], desks: [{ index: 1, name: "work1", state: "ready" }, desk],
        createdAt: "2026-12-24T01:00:00.000Z", updatedAt: "2026-12-24T01:00:00.000Z",
      },
      desk,
    );
    deps = assemble();
    for (const { name, defaultRef } of REPOS) {
      await git(fixture.mainRepo(name), "worktree", "add", "--quiet", "--detach", ctx.paths.repo(name), defaultRef);
    }
  });
  afterEach(() => fixture.cleanup());

  const git = (cwd: string, ...args: string[]): Promise<string> => fixture.git(cwd, ...args);
  const frontend = (...names: string[]): string => path.join(ctx.paths.repo("frontend"), ...names);
  /** 只检查 frontend，断言它被拦截，返回该项。 */
  async function blockOf(target: ServerDeps = deps): Promise<BlockedRepo> {
    const precheck = await inspectDesk(target, ctx, [FRONTEND]);
    expect(precheck.blockedRepos).toHaveLength(1);
    expect(precheck.blockedReason).toBe(precheck.blockedRepos[0].reason);
    return precheck.blockedRepos[0];
  }

  it("全部干净时放行，heads 按 repos 的顺序覆盖每个仓", async () => {
    const precheck = await inspectDesk(deps, ctx, REPOS);
    expect(precheck.blockedReason).toBeNull();
    expect(precheck.blockedRepos).toEqual([]);
    expect(precheck.gates.map(({ repo, blocked }) => [repo, blocked])).toEqual([["frontend", null], ["backend", null]]);
    expect(precheck.heads).toEqual([
      { repo: "frontend", headSha: await git(frontend(), "rev-parse", "HEAD"), unpushed: false, detachedCommits: 0, unpushedCommits: 0 },
      { repo: "backend", headSha: await git(ctx.paths.repo("backend"), "rev-parse", "HEAD"), unpushed: false, detachedCommits: 0, unpushedCommits: 0 },
    ]);
  });

  it("T477 P7a 查询超时", async () => {
    const gitPath = path.join(fixture.root, "slow-git");
    await writeFile(gitPath, `#!/bin/sh\ncase " $* " in *" status "*) exec sleep 60;; esac\nexec git "$@"\n`, { mode: 0o755 });
    expect(await blockOf(assemble({ gitPath, timeouts: { query: 1500 } }))).toMatchObject({
      reason: "check_failed", message: expect.stringContaining("超时"),
    });
  });

  it("T477 P7a 超过 deadline 时每个仓都是 check_failed，不进入 heads", async () => {
    const precheck = await inspectDesk(deps, ctx, REPOS, { deadline: Date.now() });
    expect(precheck.blockedRepos.map(({ repo, reason }) => [repo, reason])).toEqual([["frontend", "check_failed"], ["backend", "check_failed"]]);
    expect(precheck.blockedRepos[0].message).toContain("查询超时");
    expect(precheck.heads).toEqual([]);
  });

  it("T477 P7b 超过 maxBuffer", async () => {
    await Promise.all(Array.from({ length: 200 }, (_, index) => writeFile(frontend(`untracked-file-${index}.txt`), "")));
    expect(await blockOf(assemble({ maxBuffer: 4096 }))).toMatchObject({
      reason: "check_failed", message: expect.stringContaining("git status 的输出超过上限"),
    });
  });

  it("T477 P7d skip-worktree", async () => {
    await writeFile(frontend("README.md"), "本地改动\n");
    await git(frontend(), "update-index", "--skip-worktree", "README.md");
    expect(await git(frontend(), "status", "--porcelain")).toBe("");
    expect(await blockOf()).toEqual({
      repo: "frontend", reason: "check_failed", message: "存在 skip-worktree 或 assume-unchanged 条目，无法确认是否有改动：README.md",
    });
  });

  it("T477 P7e .git 文件缺失", async () => {
    // 上层目录是 Git 仓库：不核对根目录的话，命令会作用到上层仓库
    await git(ctx.paths.desk, "init", "--quiet");
    await rm(frontend(".git"));
    const precheck = await inspectDesk(deps, ctx, REPOS);
    expect(precheck.blockedRepos).toEqual([
      { repo: "frontend", reason: "check_failed", message: expect.stringContaining("不是完整的 Git 仓库") },
    ]);
    expect(precheck.heads.map(({ repo }) => repo)).toEqual(["backend"]);
  });

  describe("书桌目录是 symlink", () => {
    /** 把 work2 换成指向 target 的 symlink。 */
    async function linkDesk(target: string): Promise<void> {
      await rm(ctx.paths.desk, { recursive: true });
      await symlink(target, ctx.paths.desk);
    }

    it("R419 指向主书桌时为 check_failed", async () => {
      await linkDesk(fixture.mainDesk);
      expect(await blockOf()).toEqual({ repo: "frontend", reason: "check_failed", message: expect.stringContaining("work1/frontend") });
    });

    it("R297 指向另一张书桌时为 check_failed，那张书桌自己不受影响", async () => {
      const work3 = { index: 3, name: "work3", state: "ready" } as const;
      ctx.pool.desks.push(work3);
      const other = deskContext(ctx.pool, work3);
      await git(fixture.mainRepo("frontend"), "worktree", "add", "--quiet", "--detach", other.paths.repo("frontend"), FRONTEND.defaultRef);
      await linkDesk(other.paths.desk);
      expect(await blockOf()).toMatchObject({ reason: "check_failed", message: expect.stringContaining("work3/frontend") });
      expect((await inspectDesk(deps, other, [FRONTEND])).blockedReason).toBeNull();
    });

    it("R297 只有一个子仓指向主仓时，只拦截该仓", async () => {
      await rm(frontend(), { recursive: true });
      await symlink(fixture.mainRepo("frontend"), frontend());
      const { blockedRepos } = await inspectDesk(deps, ctx, REPOS);
      expect(blockedRepos).toEqual([{ repo: "frontend", reason: "check_failed", message: expect.stringContaining("work1/frontend") }]);
    });

    it("移到别处再链接回来的书桌照常放行", async () => {
      const moved = path.join(fixture.root, "moved");
      await rename(ctx.paths.desk, moved);
      await symlink(moved, ctx.paths.desk);
      expect((await inspectDesk(deps, ctx, REPOS)).blockedReason).toBeNull();
    });
  });

  it("T477 P7c showUntrackedFiles=no 仍为 dirty", async () => {
    await git(frontend(), "config", "status.showUntrackedFiles", "no");
    await writeFile(frontend("new.txt"), "");
    expect(await blockOf()).toEqual({ repo: "frontend", reason: "dirty", message: "1 个文件有未提交的改动" });
  });

  it("T477 P7f 进程环境带 GIT_DIR 仍为 dirty", async () => {
    await writeFile(frontend("README.md"), "改动\n");
    const main = fixture.mainRepo("frontend");
    const env = { ...fixture.env, GIT_DIR: path.join(main, ".git"), GIT_WORK_TREE: main };
    expect(await blockOf(assemble({ env }))).toMatchObject({ reason: "dirty" });
  });

  it("T467 clean 但 rebase 未完成时为 operation_in_progress", async () => {
    const base = await git(frontend(), "rev-parse", "HEAD");
    await fixture.commit(frontend(), "a.txt", "a");
    await git(frontend(), "-c", "sequence.editor=sed -i.bak -e s/^pick/edit/", "rebase", "--quiet", "-i", base);
    expect(await git(frontend(), "status", "--porcelain")).toBe("");
    expect(await blockOf()).toEqual({
      repo: "frontend", reason: "operation_in_progress",
      message: "正在进行：rebase，请先完成或自行中止；插件不会执行 --abort",
    });
  });

  it("P7g upstream 已删除时 unpushed 为 true", async () => {
    await git(frontend(), "switch", "--quiet", "-c", "feat/a");
    await git(frontend(), "push", "--quiet", "-u", "origin", "feat/a");
    const unpushed = async (): Promise<boolean> => (await inspectDesk(deps, ctx, [FRONTEND])).heads[0].unpushed;
    expect(await unpushed()).toBe(false);
    await git(fixture.bare("frontend"), "branch", "-D", "feat/a");
    await git(frontend(), "fetch", "--quiet", "--prune");
    expect(await unpushed()).toBe(true);
    expect((await inspectDesk(deps, ctx, [FRONTEND])).blockedReason).toBeNull();
  });

  it("没有 upstream 的分支与 ahead 大于 0 都是 unpushed；detached 上的提交计入 detachedCommits", async () => {
    await fixture.commit(ctx.paths.repo("backend"), "b.txt", "b");
    await git(frontend(), "switch", "--quiet", "-c", "feat/a");
    const flags = async () => (await inspectDesk(deps, ctx, REPOS)).heads.map(({ unpushed, detachedCommits }) => [unpushed, detachedCommits]);
    expect(await flags()).toEqual([[true, 0], [false, 1]]);
    await git(frontend(), "push", "--quiet", "-u", "origin", "feat/a");
    await fixture.commit(frontend(), "a.txt", "a");
    expect(await flags()).toEqual([[true, 0], [false, 1]]);
  });

  it("提交都在远端时，没有 upstream 与领先 upstream 的分支仍要确认 unpushed，unpushedCommits 为 0", async () => {
    const head = async () => {
      const { heads } = await inspectDesk(deps, ctx, [FRONTEND]);
      return { ...heads[0], needsConfirm: gitConfirmations(heads, []) };
    };
    await git(frontend(), "switch", "--quiet", "-c", "feat/a");
    expect(await head()).toMatchObject({ unpushed: true, upstream: "none", unpushedCommits: 0, needsConfirm: ["unpushed"] });
    await git(frontend(), "push", "--quiet", "-u", "origin", "feat/a");
    await fixture.commit(frontend(), "a.txt", "a");
    expect(await head()).toMatchObject({ unpushed: true, upstream: "tracking", unpushedCommits: 1, needsConfirm: ["unpushed"] });
    await git(frontend(), "push", "--quiet", "origin", "HEAD:refs/heads/feat/b"); // 推到别的分支，仍领先 upstream
    expect(await head()).toMatchObject({ unpushed: true, upstream: "tracking", unpushedCommits: 0, needsConfirm: ["unpushed"] });
  });

  it("被拦截的仓也在 heads 中，blockedReason 取 repos 顺序的第一项", async () => {
    await writeFile(path.join(ctx.paths.repo("backend"), "new.txt"), "");
    await writeFile(frontend("README.md"), "改动\n");
    await git(frontend(), "update-index", "--assume-unchanged", "README.md");
    const inspected = async (repos: RepoConfig[]) => {
      const { blockedReason, blockedRepos, heads } = await inspectDesk(deps, ctx, repos);
      return { blockedReason, reasons: blockedRepos.map(({ reason }) => reason), heads: heads.map(({ repo }) => repo) };
    };
    expect(await inspected(REPOS)).toEqual({ blockedReason: "check_failed", reasons: ["check_failed", "dirty"], heads: ["frontend", "backend"] });
    expect(await inspected([BACKEND, FRONTEND])).toEqual({
      blockedReason: "dirty", reasons: ["dirty", "check_failed"], heads: ["backend", "frontend"],
    });
  });

  it("extra 只对已通过的仓调用，它的结果同样拦截；抛错时为 check_failed", async () => {
    await writeFile(frontend("new.txt"), "");
    const submodule: BlockedRepo = { repo: "backend", reason: "submodule", message: "含 submodule" };
    const extra = vi.fn(async (): Promise<BlockedRepo | null> => submodule);
    const precheck = await inspectDesk(deps, ctx, REPOS, { extra });
    expect(extra.mock.calls).toEqual([[BACKEND]]);
    expect(precheck.blockedRepos).toEqual([{ repo: "frontend", reason: "dirty", message: "1 个文件有未提交的改动" }, submodule]);

    const failing = await inspectDesk(deps, ctx, [BACKEND], { extra: () => Promise.reject(new Error("读取失败")) });
    expect(failing.blockedRepos).toEqual([{ repo: "backend", reason: "check_failed", message: "读取失败" }]);
    expect(failing.heads).toHaveLength(1);
  });

  it("多种拦截同时成立时取隐藏条目，其次进行中操作；隐藏条目最多列出 5 个", async () => {
    const inspection: RepoInspection = {
      headSha: "a", branch: null, dirtyFiles: 2, upstream: null, ahead: 0, behind: 0, detachedCommits: 0, unpushedCommits: 0,
      operations: ["rebase", "merge"], hiddenEntries: ["1", "2", "3", "4", "5", "6"],
    };
    const inspect = vi.spyOn(deps.repo, "inspect").mockResolvedValue({ ok: true, value: inspection });
    expect((await blockOf()).message).toMatch(/：1、2、3、4、5$/);
    inspect.mockResolvedValue({ ok: true, value: { ...inspection, hiddenEntries: [] } });
    expect(await blockOf()).toMatchObject({ reason: "operation_in_progress", message: expect.stringContaining("rebase、merge") });
    inspect.mockRejectedValue(new Error("意外错误"));
    expect(await blockOf()).toEqual({ repo: "frontend", reason: "check_failed", message: "意外错误" });
  });
});

describe("与用户的确认比较", () => {
  const head = (repo: string, headSha: string, unpushed = false, detachedCommits = 0): Heads[number] =>
    ({ repo, headSha, unpushed, detachedCommits });
  const precheck = (heads: Heads, blocked: BlockedRepo[] = []): GitPrecheck =>
    ({ gates: [], heads, blockedRepos: blocked, blockedReason: blocked[0]?.reason ?? null });

  it("R417 P9b confirmed 缺少或多出一个仓都为 changed", () => {
    const current = precheck([head("frontend", "a"), head("backend", "b")]);
    const [frontend, backend] = [{ repo: "frontend", headSha: "a" }, { repo: "backend", headSha: "b" }];
    expect(compareHeads(current, [backend, frontend])).toBe("same");
    expect(compareHeads(current, [frontend])).toBe("changed");
    expect(compareHeads(current, [])).toBe("changed");
    expect(compareHeads(current, [frontend, backend, { repo: "middleware", headSha: "c" }])).toBe("changed");
    expect(compareHeads(current, [frontend, { repo: "middleware", headSha: "b" }])).toBe("changed");
    expect(compareHeads(current, [frontend, { repo: "backend", headSha: "a" }])).toBe("changed");
    expect(compareHeads(precheck([]), [])).toBe("same");
  });

  it("R417 有仓检查失败时 compareHeads 不为 same，即使 confirmed 与其余的仓一致", () => {
    const failed: BlockedRepo = { repo: "backend", reason: "check_failed", message: "git status 超时" };
    expect(compareHeads(precheck([head("frontend", "a")], [failed]), [{ repo: "frontend", headSha: "a" }])).toBe("changed");
  });

  it("R417 gitConfirmations：只有 repo 与 headSha 都相同才算已确认，去重且顺序固定", () => {
    const heads = [head("frontend", "a", false, 2), head("backend", "b", true, 1), head("middleware", "c", true)];
    expect(gitConfirmations(heads, [])).toEqual(["unpushed", "detached_commits"]);
    expect(gitConfirmations(heads, [{ repo: "frontend", headSha: "a" }, { repo: "backend", headSha: "b" }])).toEqual(["unpushed"]);
    expect(gitConfirmations(heads, [{ repo: "backend", headSha: "a" }, { repo: "frontend", headSha: "b" }, { repo: "middleware", headSha: "c" }]))
      .toEqual(["unpushed", "detached_commits"]);
    expect(gitConfirmations(heads, heads)).toEqual([]);
    expect(gitConfirmations([head("frontend", "a")], [])).toEqual([]);
  });

  it("R417 newGitConfirmations：同一 HEAD 的 unpushed 从 false 变为 true 时返回 unpushed", () => {
    const before = [head("frontend", "a"), head("backend", "b", true)];
    expect(newGitConfirmations(before, [head("frontend", "a", true), head("backend", "b", true)])).toEqual(["unpushed"]);
  });

  it("R417 newGitConfirmations：detachedCommits 增加时返回 detached_commits", () => {
    expect(newGitConfirmations([head("frontend", "a")], [head("frontend", "a", false, 1)])).toEqual(["detached_commits"]);
    expect(newGitConfirmations([head("frontend", "a", false, 1)], [head("frontend", "a", false, 2)])).toEqual(["detached_commits"]);
  });

  it("R417 newGitConfirmations：执行前已确认的 unpushed 与 detachedCommits 不再返回", () => {
    const before = [head("frontend", "a", true), head("backend", "b", false, 2)];
    expect(newGitConfirmations(before, before)).toEqual([]);
    expect(newGitConfirmations(before, [head("frontend", "a"), head("backend", "b", false, 1)])).toEqual([]);
  });

  it("R417 newGitConfirmations：headSha 不同的仓不算已确认", () => {
    expect(newGitConfirmations([head("frontend", "a", true, 1)], [head("frontend", "b", true, 1)])).toEqual(["unpushed", "detached_commits"]);
    expect(newGitConfirmations([], [head("frontend", "a", true)])).toEqual(["unpushed"]);
  });

  it("K-14 activityConfirmations：终端按 id、服务按名称确认，没有传清单视为都没有确认", () => {
    const activity: DeskActivity = {
      activeAgents: [], workspaces: [],
      terminals: [{ id: "t1", name: "zsh", cwd: "/d" }, { id: "t2", name: "zsh", cwd: "/d" }],
      services: [{ scriptName: "web", workspaceId: "w1", directory: "/d" }, { scriptName: "web", workspaceId: "w2", directory: "/d/a" }],
    };
    expect(activityConfirmations(activity, {})).toEqual(["terminals", "services"]);
    expect(activityConfirmations(activity, { confirmedTerminalIds: ["t1"], confirmedServiceNames: ["web"] })).toEqual(["terminals"]);
    expect(activityConfirmations(activity, { confirmedTerminalIds: ["t1", "t2"], confirmedServiceNames: ["api"] })).toEqual(["services"]);
    expect(activityConfirmations(activity, { confirmedTerminalIds: ["t1", "t2"], confirmedServiceNames: ["web"] })).toEqual([]);
    expect(activityConfirmations({ ...activity, terminals: [], services: [] }, {})).toEqual([]);
  });
});

describe("checkFailedMessage", () => {
  const failed = (repo: string, message: string): BlockedRepo => ({ repo, reason: "check_failed", message });
  const dirty: BlockedRepo = { repo: "middleware", reason: "dirty", message: "1 个文件有未提交的改动" };
  const queryFailed = { ok: false, message: "查询 Paseo 失败（Agent）：超过 8 秒没有返回" } as const;

  it("K-15 checkFailedMessage：多个仓的原因依次列出", () => {
    const blocked = [failed("frontend", "git status 超时"), dirty, failed("backend", "git ls-files 超时")];
    expect(checkFailedMessage("check_failed", blocked, queryFailed)).toBe("frontend：git status 超时；backend：git ls-files 超时");
  });

  it("K-15 checkFailedMessage：活动查询失败取其原因，blockedReason 为 dirty 时为 undefined", () => {
    expect(checkFailedMessage("check_failed", [], queryFailed)).toBe(queryFailed.message);
    expect(checkFailedMessage("dirty", [dirty, failed("backend", "git status 超时")], queryFailed)).toBeUndefined();
    expect(checkFailedMessage(null, [], queryFailed)).toBeUndefined();
    expect(checkFailedMessage("check_failed", [], null)).toBeUndefined();
  });
});
