import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type JobSnapshot, registerPoolRpc, resetDeskRpc } from "../../shared/rpc";
import { createFakeMaestro, type FakeMaestro, seedCandidate } from "../../test/support/fake-maestro";
import { createGitFixture } from "../../test/support/git-fixture";
import { createHarness, type Harness } from "../../test/support/harness";
import { BOARD_FILE, SLOT_FILE } from "../legacy-files";
import { readDeskActivity } from "../paseo";
import type { PoolConfig } from "../types";

type ResetInput = RpcInput<typeof resetDeskRpc>;
type ResetOutput = RpcOutput<typeof resetDeskRpc>;

/** 注册后按名称排序，job 按这个顺序处理。 */
const REPOS = ["backend", "frontend", "middleware"];
const TRUNK: Record<string, string> = {
  backend: "refs/remotes/origin/master", frontend: "refs/remotes/origin/main", middleware: "refs/remotes/origin/main",
};
const START_TASK = { branch: "feat/a", starts: [{ repo: "frontend", sha: "0".repeat(40) }] };

let harness: Harness;
/** 测试自己建立的临时目录等，与 harness 一起清理。 */
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await harness.cleanup();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** 注册三仓系统，并建好书桌 work2。 */
async function use(options: Parameters<typeof createHarness>[0] = {}): Promise<void> {
  harness = await createHarness(options);
  await harness.registerPool();
  await harness.seedDesk("work2");
}

// ---- 辅助 ----

const git = (cwd: string, ...args: string[]): Promise<string> => harness.fixture.git(cwd, ...args);
const repoPath = (repo: string, ...names: string[]): string => path.join(harness.deskPath("work2"), repo, ...names);
const commit = (repo: string, file: string, content = file): Promise<string> => harness.fixture.commit(repoPath(repo), file, content);
const headOf = (repo: string): Promise<string> => git(repoPath(repo), "rev-parse", "HEAD");
const trunkOf = (repo: string): Promise<string> => git(harness.fixture.mainRepo(repo), "rev-parse", TRUNK[repo]);
const headsOf = (read: (repo: string) => Promise<string>): Promise<string[]> => Promise.all(REPOS.map(read));
const registryText = (): Promise<string> => readFile(path.join(harness.dataDir, "registry.json"), "utf8");

/** 全部子仓的 HEAD 与当前分支，加上 registry.json 的内容。 */
async function readState() {
  return {
    repos: await headsOf(async (repo) => `${repo} ${await headOf(repo)} ${await git(repoPath(repo), "branch", "--show-current")}`),
    registry: await registryText(),
  };
}
/** 主仓中为 work2 保管的提交，格式为「时间 sha」。 */
const rescued = async (repo: string): Promise<string[]> => {
  const output = await git(harness.fixture.mainRepo(repo), "for-each-ref", "--format=%(refname:lstrip=4) %(objectname)", "refs/polydesk/rescue/work2/");
  return output.split("\n").filter(Boolean);
};
const callsOf = (command: string) => harness.gitCalls().filter(({ args }) => args[0] === command);

const reset = (input: Partial<ResetInput> = {}): Promise<ResetOutput> =>
  harness.call(resetDeskRpc, { workspaceDir: harness.deskPath("work2"), ...input });
/** 确认预检结果中的全部内容。 */
const confirming = ({ heads, terminals, services }: ResetOutput): Partial<ResetInput> => ({
  confirmedHeads: heads.map(({ repo, headSha }) => ({ repo, headSha })),
  confirmedTerminalIds: terminals.map(({ id }) => id),
  confirmedServiceNames: services.map(({ scriptName }) => scriptName),
});
async function run(input: Partial<ResetInput>): Promise<JobSnapshot> {
  const output = await reset(input);
  if (output.jobId === undefined) throw new Error(`重置没有启动：${JSON.stringify(output)}`);
  return harness.waitJob(output.jobId);
}
/** 预检，全部确认后执行到结束。 */
const resetAll = async (extra: Partial<ResetInput> = {}): Promise<JobSnapshot> => run({ ...confirming(await reset()), ...extra });
const stepOf = (snapshot: JobSnapshot, repo?: string) => snapshot.steps.find((step) => step.repo === repo);

const setStartTask = (): Promise<void> => harness.deps.registry.mutate((draft) => {
  draft.pools[0].desks[1].startTask = START_TASK;
});
const startTask = () => harness.deps.registry.read().pools[0].desks[1].startTask;

/** 在 frontend 的 fetch 即将执行时调用一次。 */
const duringFetch = (inject: () => Promise<unknown>): void =>
  harness.onGit((args) => args[0] === "fetch", async ({ cwd }) => {
    if (cwd === harness.fixture.mainRepo("frontend")) await inject();
  });
const goOffline = (repo: string): Promise<void> => rename(harness.fixture.bare(repo), `${harness.fixture.bare(repo)}.away`);
/** 在主仓中提交并推送，使远端主干前进。 */
async function commitTrunk(file: string, content: string): Promise<void> {
  const main = harness.fixture.mainRepo("frontend");
  await writeFile(path.join(main, file), content);
  await git(main, "add", "--force", "--", file);
  await git(main, "commit", "--quiet", "-m", `add ${file}`);
  await git(main, "push", "--quiet", "origin", "main");
}

// ---- 复位 ----

describe("复位", () => {
  beforeEach(() => use());

  it("全部子仓切换到最新主干，每个主仓只 fetch 一次，原来的 HEAD 都已保管", async () => {
    const before = await headsOf(headOf);
    const tip = await harness.fixture.commitRemote("frontend");
    const snapshot = await resetAll();
    expect(snapshot).toMatchObject({ kind: "reset", status: "succeeded" });
    expect(snapshot.steps).toEqual(REPOS.map((repo) => ({
      desk: "work2", repo, status: "done", message: `已重置到 ${TRUNK[repo]}`,
    })));
    expect(await headOf("frontend")).toBe(tip);
    expect(await headsOf(headOf)).toEqual(await headsOf(trunkOf));
    expect(callsOf("fetch")).toHaveLength(3);
    const refs = await Promise.all(REPOS.map(rescued));
    expect(refs.map((items) => items.map((item) => item.split(" ")[1]))).toEqual(before.map((sha) => [sha]));
    expect(new Set(refs.flat().map((item) => item.split(" ")[0])).size).toBe(1);
  });

  it("仓库自己的 post-checkout hook 报错时，代码已切换完成的算完成，并继续后面的仓；说明 hook 的问题，再复位一次也一样", async () => {
    const hook = path.join(harness.fixture.mainRepo("backend"), ".git/hooks/post-checkout");
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(hook, "#!/bin/sh\necho 找不到 git-lfs >&2\nexit 2\n", { mode: 0o755 });
    await setStartTask();
    for (let round = 0; round < 2; round += 1) {
      const snapshot = await resetAll();
      expect(snapshot).toMatchObject({ status: "succeeded" });
      expect(snapshot.steps).toEqual([
        ...REPOS.map((repo) => ({ desk: "work2", repo, status: "done", message: `已重置到 ${TRUNK[repo]}` })),
        {
          desk: "work2", status: "skipped",
          message: "backend 的代码已重置完成，但仓库自己的 post-checkout hook 报错，它要做的事可能没有做。hook 的输出：找不到 git-lfs",
        },
      ]);
      expect(await headsOf(headOf)).toEqual(await headsOf(trunkOf));
    }
    expect(harness.deps.registry.read().pools[0].desks[1]).toEqual({ index: 2, name: "work2", state: "ready" });
  });

  it("复位成功后没有 startTask", async () => {
    await setStartTask();
    expect(await resetAll()).toMatchObject({ status: "succeeded" });
    expect(harness.deps.registry.read().pools[0].desks[1]).toEqual({ index: 2, name: "work2", state: "ready" });
  });

  it("清除 startTask 时写入失败：全部仓已复位，说明再复位一次即可", async () => {
    await setStartTask();
    await commit("frontend", "a.txt");
    harness.failRegistryWrite(1);
    const snapshot = await resetAll();
    expect(snapshot).toMatchObject({ status: "failed" });
    expect(snapshot.steps.slice(0, 3).map(({ status }) => status)).toEqual(["done", "done", "done"]);
    expect(stepOf(snapshot)).toMatchObject({ status: "failed", message: expect.stringMatching(/^已全部重置，但清除新建分支的起点记录失败；再重置一次即可/) });
    expect(startTask()).toEqual(START_TASK);
    expect(await headsOf(headOf)).toEqual(await headsOf(trunkOf));
    expect(await resetAll()).toMatchObject({ status: "succeeded" });
    expect(startTask()).toBeUndefined();
  });

  it("T468 P2a 复位后 detached 提交可由 rescue ref 找到", async () => {
    const sha = await commit("frontend", "a.txt");
    const checked = await reset();
    expect(checked).toMatchObject({ ok: true, needsConfirm: ["detached_commits"] });
    expect(checked.heads.map(({ repo, detachedCommits }) => [repo, detachedCommits])).toEqual([["backend", 0], ["frontend", 1], ["middleware", 0]]);
    expect(await run(confirming(checked))).toMatchObject({ status: "succeeded" });
    expect(await headOf("frontend")).toBe(await trunkOf("frontend"));
    expect(await rescued("frontend")).toEqual([expect.stringContaining(sha)]);
  });

  it("T468 P2b HEAD 停在 origin/x 且远端删除 x：fetch 后先要求确认 detached_commits，确认后复位，提交仍有 ref", async () => {
    const sha = await harness.fixture.commitRemote("frontend", "x");
    await git(harness.fixture.mainRepo("frontend"), "fetch", "--quiet");
    await git(repoPath("frontend"), "switch", "--quiet", "--detach", "origin/x");
    await git(harness.fixture.bare("frontend"), "branch", "-D", "x");
    const checked = await reset();
    expect(checked.needsConfirm).toBeUndefined();
    const before = await readState();

    const refused = await run(confirming(checked));
    expect(refused).toMatchObject({ status: "failed", needsConfirm: ["detached_commits"] });
    expect(refused.steps.map(({ status }) => status)).toEqual(["skipped", "skipped", "skipped"]);
    expect(await readState()).toEqual(before);
    expect(callsOf("update-ref")).toEqual([]);

    const again = await reset();
    expect(again.needsConfirm).toEqual(["detached_commits"]);
    expect(await run(confirming(again))).toMatchObject({ status: "succeeded" });
    expect(await headOf("frontend")).toBe(await trunkOf("frontend"));
    expect(await git(harness.fixture.mainRepo("frontend"), "for-each-ref", "--format=%(refname)", "--contains", sha)).toMatch(/^refs\/polydesk\/rescue\/work2\/\S+$/);
  });

  it("T468 rescue ref 写入失败时中止且全部仓不变", async () => {
    await setStartTask();
    await commit("backend", "a.txt");
    harness.onGit((args) => args[0] === "update-ref", async ({ cwd }) => (cwd === repoPath("middleware") ? "fail" : undefined));
    const before = await readState();
    const snapshot = await resetAll();
    expect(snapshot).toMatchObject({ status: "failed", blockedReason: "check_failed" });
    expect(snapshot.steps).toEqual([
      { desk: "work2", repo: "backend", status: "skipped" },
      { desk: "work2", repo: "frontend", status: "skipped" },
      { desk: "work2", repo: "middleware", status: "failed", blockedReason: "check_failed", message: "保存当前提交失败，未切换任何仓库：模拟失败" },
    ]);
    expect(await readState()).toEqual(before);
    expect(callsOf("switch")).toEqual([]);
  });

  it("T475 远端主干改名后返回 check_failed，重新注册新主干后可复位", async () => {
    await git(harness.fixture.bare("frontend"), "branch", "-m", "main", "trunk");
    const before = await readState();
    const refused = await resetAll();
    expect(refused).toMatchObject({ status: "failed", blockedReason: "check_failed" });
    expect(stepOf(refused, "frontend")).toMatchObject({ status: "failed", message: expect.stringContaining("重新扫描仓库") });
    expect(await readState()).toEqual(before);

    const renamed = { name: "frontend", defaultRef: "refs/remotes/origin/trunk" };
    const { name, rootDir } = harness.deps.registry.read().pools[0];
    expect(await harness.call(registerPoolRpc, { name, rootDir, repos: [renamed] })).toMatchObject({ ok: true });
    const snapshot = await resetAll();
    expect(snapshot).toMatchObject({ status: "succeeded" });
    expect(stepOf(snapshot, "frontend")?.message).toBe("已重置到 refs/remotes/origin/trunk");
  });

  it("T476 P3b 主干开始跟踪同名 .env.local 时复位失败，用户内容不变", async () => {
    await setStartTask();
    await writeFile(repoPath("frontend", ".env.local"), "MY-SECRET");
    await commitTrunk(".env.local", "default");
    const [, frontend, middleware] = await headsOf(headOf);
    await harness.fixture.commitRemote("middleware");

    const snapshot = await resetAll();
    expect(snapshot).toMatchObject({ status: "failed" });
    expect(snapshot).not.toHaveProperty("blockedReason");
    expect(stepOf(snapshot, "backend")).toMatchObject({ status: "done" });
    expect(stepOf(snapshot, "frontend")).toMatchObject({ status: "failed", message: expect.stringContaining(".env.local") });
    expect(stepOf(snapshot, "middleware")).toMatchObject({ status: "skipped" });
    expect(stepOf(snapshot)).toEqual({ desk: "work2", status: "failed", message: "已重置：backend；未重置：frontend、middleware。可以处理后再次重置" });
    expect(await readFile(repoPath("frontend", ".env.local"), "utf8")).toBe("MY-SECRET");
    expect([await headOf("frontend"), await headOf("middleware")]).toEqual([frontend, middleware]);
    expect(harness.deps.registry.read().pools[0].desks[1]).toMatchObject({ state: "ready", startTask: START_TASK });

    await rm(repoPath("frontend", ".env.local"));
    expect(await resetAll()).toMatchObject({ status: "succeeded" });
  });

  it("T479 submodule.recurse=true 时 submodule 的 HEAD 不变", async () => {
    const main = harness.fixture.mainRepo("frontend");
    const library = path.join(harness.fixture.root, "library");
    await mkdir(library);
    await git(library, "init", "--quiet");
    await harness.fixture.commit(library, "lib.txt", "lib");
    await git(main, "submodule", "--quiet", "add", library, "lib");
    await git(main, "commit", "--quiet", "-m", "add submodule");
    await git(main, "push", "--quiet", "origin", "main");
    await git(repoPath("frontend"), "switch", "--quiet", "--detach", "origin/main");
    await git(repoPath("frontend"), "submodule", "--quiet", "update", "--init");
    const own = await harness.fixture.commit(repoPath("frontend", "lib"), "own.txt", "own");
    await git(repoPath("frontend"), "commit", "--quiet", "-am", "bump");
    await git(main, "config", "submodule.recurse", "true");

    expect(await resetAll()).toMatchObject({ status: "succeeded" });
    expect(await headOf("frontend")).toBe(await trunkOf("frontend"));
    expect(await git(repoPath("frontend", "lib"), "rev-parse", "HEAD")).toBe(own);
  });

  it("写完 rescue ref 后出现新提交时停止并列出已复位与未复位的仓", async () => {
    let writes = 0;
    let added = "";
    harness.onGit((args) => args[0] === "update-ref", async () => {
      writes += 1;
      if (writes === 3) added = await commit("frontend", "late.txt");
    });
    const middleware = await headOf("middleware");
    await harness.fixture.commitRemote("middleware");
    const snapshot = await resetAll();
    expect(snapshot).toMatchObject({ status: "failed", blockedReason: "head_changed" });
    expect(snapshot.steps).toEqual([
      { desk: "work2", repo: "backend", status: "done", message: expect.any(String) },
      { desk: "work2", repo: "frontend", status: "failed", blockedReason: "head_changed", message: "保存提交之后 HEAD 又有变化，未切换该仓库" },
      { desk: "work2", repo: "middleware", status: "skipped" },
      { desk: "work2", status: "failed", message: "已重置：backend；未重置：frontend、middleware。可以处理后再次重置" },
    ]);
    expect(callsOf("switch").map(({ cwd }) => cwd)).toEqual([repoPath("backend")]);
    expect([await headOf("frontend"), await headOf("middleware")]).toEqual([added, middleware]);
  });
});

// ---- 进行中操作 ----

describe("进行中操作", () => {
  beforeEach(() => use());

  /** 执行一条会停在中途、退出码不为 0 的命令。 */
  const interrupted = (...args: string[]): Promise<void> => expect(git(repoPath("frontend"), ...args)).rejects.toThrow(`git ${args[0]}`);

  it.each<[string, () => Promise<unknown>]>([
    ["rebase 停在 edit", async () => {
      const base = await headOf("frontend");
      await commit("frontend", "a.txt");
      await git(repoPath("frontend"), "-c", "sequence.editor=sed -i.bak -e s/^pick/edit/", "rebase", "--quiet", "-i", base);
    }],
    ["merge", async () => {
      const other = await commit("frontend", "a.txt");
      await git(repoPath("frontend"), "switch", "--quiet", "--detach", "origin/main");
      await commit("frontend", "b.txt");
      await git(repoPath("frontend"), "merge", "--quiet", "--no-commit", "-s", "ours", other);
    }],
    ["cherry-pick", async () => interrupted("cherry-pick", await commit("frontend", "a.txt"))],
    ["revert", async () => {
      const sha = await commit("frontend", "a.txt");
      await git(repoPath("frontend"), "revert", "--no-edit", sha);
      await git(repoPath("frontend"), "revert", "--no-commit", sha);
    }],
    ["bisect", () => git(repoPath("frontend"), "bisect", "start")],
  ])("T467 P1a %s", async (_title, begin) => {
    await begin();
    expect(await git(repoPath("frontend"), "status", "--porcelain")).toBe("");
    const before = await readState();
    const checked = await reset();
    expect(checked).toMatchObject({ ok: false, blockedReason: "operation_in_progress", blockedRepos: [{ repo: "frontend", reason: "operation_in_progress" }] });
    expect(await reset(confirming(checked))).toMatchObject({ ok: false, blockedReason: "operation_in_progress" });
    expect(await readState()).toEqual(before);
    expect(harness.gitCalls().filter(({ args }) => args.includes("--abort") || args.includes("--quit"))).toEqual([]);
  });
});

// ---- 检查失败与未提交的改动 ----

describe("检查失败与未提交的改动", () => {
  /** 预检与执行都以 reason 拒绝，不启动 job，也不改动任何仓；返回预检结果。 */
  async function expectBlocked(reason: "check_failed" | "dirty"): Promise<ResetOutput> {
    // 损坏或缺少的子仓读不到 HEAD；检查失败先于 HEAD 比较，用什么值都不影响结果
    const confirmedHeads = await Promise.all(REPOS.map(async (repo) => ({ repo, headSha: await headOf(repo).catch(() => "unreadable") })));
    const checked = await reset();
    expect(checked).toMatchObject({ ok: false, blockedReason: reason });
    const executed = await reset({ confirmedHeads });
    expect(executed).toMatchObject({ ok: false, blockedReason: reason });
    expect(executed.jobId).toBeUndefined();
    for (const command of ["fetch", "update-ref", "switch"]) expect(callsOf(command)).toEqual([]);
    return checked;
  }

  /** 标记文件存在时改由 body 处理 git status，其余参数原样转给真实 git。 */
  async function useFakeStatus(body: string, options: Parameters<typeof createHarness>[0]): Promise<void> {
    const directory = await mkdtemp(path.join(os.tmpdir(), "polydesk-fake-git-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const [gitPath, marker] = [path.join(directory, "git"), path.join(directory, "enabled")];
    await writeFile(gitPath, `#!/bin/sh\nif [ -e "${marker}" ]; then case " $* " in *" status "*) ${body};; esac; fi\nexec git "$@"\n`, { mode: 0o755 });
    await use({ gitPath, ...options });
    await writeFile(marker, "");
  }

  it("T477 P7a 检查命令超时返回 check_failed", async () => {
    await useFakeStatus("exec sleep 60", { timeouts: { query: 2_000 } });
    expect((await expectBlocked("check_failed")).message).toContain("frontend：git status 超时");
  });

  it("T477 P7b 输出超过 maxBuffer 返回 check_failed", async () => {
    await useFakeStatus("yes '# branch' | head -c 300000; exit 0", { maxBuffer: 64 * 1024 });
    expect((await expectBlocked("check_failed")).message).toContain("frontend：git status 的输出超过上限");
  });

  it("T477 P7c status.showUntrackedFiles=no 且有未跟踪文件返回 dirty", async () => {
    await use();
    await git(harness.fixture.mainRepo("frontend"), "config", "status.showUntrackedFiles", "no");
    await writeFile(repoPath("frontend", "new.txt"), "");
    expect((await expectBlocked("dirty")).blockedRepos).toEqual([{ repo: "frontend", reason: "dirty", message: "1 个文件有未提交的改动" }]);
  });

  it("T477 P7d skip-worktree 条目返回 check_failed", async () => {
    await use();
    await writeFile(repoPath("frontend", "README.md"), "本地改动\n");
    await git(repoPath("frontend"), "update-index", "--skip-worktree", "README.md");
    expect((await expectBlocked("check_failed")).message).toMatch(/^frontend：.*README\.md$/);
  });

  it("T477 P7e 子仓 .git 文件缺失且上层是 Git 仓返回 check_failed", async () => {
    await use();
    await git(harness.deskPath("work2"), "init", "--quiet");
    await rm(repoPath("frontend", ".git"));
    const { message } = await expectBlocked("check_failed");
    expect(message).toContain("不是完整的 Git 仓库");
    expect(message).not.toContain("补全"); // 目录还在，补挂不了
  });

  it("T477 P7f 环境带 GIT_DIR 且有未提交改动返回 dirty", async () => {
    // 该仓是干净的：环境变量没有清理时，检查的就是它
    const decoy = await createGitFixture({ repos: [{ name: "decoy" }] });
    cleanups.push(() => decoy.cleanup());
    const decoyRepo = decoy.mainRepo("decoy");
    await use({ env: { GIT_DIR: path.join(decoyRepo, ".git"), GIT_WORK_TREE: decoyRepo } });
    await writeFile(repoPath("frontend", "README.md"), "改动\n");
    await expectBlocked("dirty");
  });

  it("T481 未提交返回 dirty", async () => {
    await use();
    await writeFile(repoPath("backend", "new.txt"), "");
    await writeFile(repoPath("middleware", "README.md"), "改动\n");
    const checked = await expectBlocked("dirty");
    expect(checked.blockedRepos.map(({ repo, reason }) => [repo, reason])).toEqual([["backend", "dirty"], ["middleware", "dirty"]]);
    expect(checked.heads.map(({ repo }) => repo)).toEqual(REPOS);
  });

  it("K-22 缺少子仓时返回 check_failed，提示先续做", async () => {
    await use();
    await rm(repoPath("middleware"), { recursive: true });
    const checked = await expectBlocked("check_failed");
    expect(checked.blockedRepos).toEqual([{
      repo: "middleware", reason: "check_failed", message: expect.stringMatching(/。请先补全该工作区，加上缺少的仓库$/),
    }]);
  });

  it("R419 书桌目录是指向主书桌的 symlink 时，预检与执行都返回 check_failed，主仓的分支不变", async () => {
    await use();
    await rm(harness.deskPath("work2"), { recursive: true });
    await symlink(harness.fixture.mainDesk, harness.deskPath("work2"));
    const before = await readState();
    expect(before.repos.map((line) => line.split(" ")[2])).toEqual(["master", "main", "main"]);
    const { message } = await expectBlocked("check_failed");
    for (const repo of REPOS) expect(message).toContain(`work1/${repo}`);
    expect(await readState()).toEqual(before);
  });

  it("R419 fetch 期间书桌目录被换成指向主书桌的 symlink 时中止，主仓的分支不变", async () => {
    await use();
    duringFetch(async () => {
      await rename(harness.deskPath("work2"), harness.deskPath("moved"));
      await symlink(harness.fixture.mainDesk, harness.deskPath("work2"));
    });
    expect(await resetAll()).toMatchObject({ status: "failed", blockedReason: "check_failed" });
    expect((await readState()).repos.map((line) => line.split(" ")[2])).toEqual(["master", "main", "main"]);
    expect(callsOf("update-ref")).toEqual([]);
    expect(callsOf("switch")).toEqual([]);
  });

  it("K-15 check_failed 带 message：Git 检查失败列出各仓原因，活动查询失败给出其原因", async () => {
    await use();
    harness.paseo.fail("agents.list", new Error("连接已断开"), 2);
    const activity = await readDeskActivity(harness.paseo.api, harness.deskPath("work2"));
    expect(activity).toEqual({ ok: false, message: expect.stringContaining("连接已断开") });
    const queried = await reset();
    expect(queried).toMatchObject({ ok: false, blockedReason: "check_failed", blockedRepos: [] });
    expect(queried.message).toBe(activity.ok ? "" : activity.message);

    await rm(repoPath("backend", ".git"));
    await writeFile(repoPath("frontend", "README.md"), "改动\n");
    await git(repoPath("frontend"), "update-index", "--assume-unchanged", "README.md");
    const { message, blockedRepos } = await expectBlocked("check_failed");
    expect(message).toMatch(/^backend：.*不是完整的 Git 仓库.*；frontend：存在 skip-worktree 或 assume-unchanged 条目.*$/s);
    expect(blockedRepos.map(({ repo }) => repo)).toEqual(["backend", "frontend"]);
  });

  it("K-15 dirty 时没有 message", async () => {
    await use();
    await writeFile(repoPath("frontend", "new.txt"), "");
    expect(await expectBlocked("dirty")).not.toHaveProperty("message");
  });
});

// ---- 预检之后的变化 ----

describe("T480 预检之后的变化", () => {
  beforeEach(() => use());

  it("T480 P9a 预检后注入提交返回 head_changed", async () => {
    const checked = await reset();
    const sha = await commit("frontend", "a.txt");
    const before = await readState();
    const output = await reset(confirming(checked));
    expect(output).toMatchObject({ ok: false, blockedReason: "head_changed" });
    expect(output.jobId).toBeUndefined();
    expect(output.heads.find(({ repo }) => repo === "frontend")).toMatchObject({ headSha: sha, detachedCommits: 1 });
    expect(await readState()).toEqual(before);
  });

  /** 在 fetch 期间改动，断言 job 中止且此后没有任何改动；返回快照。 */
  async function abortedBy(inject: () => Promise<unknown>): Promise<JobSnapshot> {
    const states: Array<Awaited<ReturnType<typeof readState>>> = [];
    duringFetch(async () => {
      await inject();
      states.push(await readState());
    });
    const snapshot = await resetAll();
    expect(snapshot.status).toBe("failed");
    expect([await readState()]).toEqual(states);
    for (const command of ["update-ref", "switch"]) expect(callsOf(command)).toEqual([]);
    return snapshot;
  }

  it("T480 fetch 期间注入提交返回 head_changed", async () => {
    const snapshot = await abortedBy(() => commit("frontend", "a.txt"));
    expect(snapshot.blockedReason).toBe("head_changed");
    expect(snapshot.steps.map(({ repo, status, blockedReason }) => [repo, status, blockedReason])).toEqual([
      ["backend", "skipped", undefined], ["frontend", "failed", "head_changed"], ["middleware", "skipped", undefined],
    ]);
  });

  it("T480 fetch 期间注入未提交改动返回 dirty", async () => {
    const snapshot = await abortedBy(() => writeFile(repoPath("frontend", "new.txt"), ""));
    expect(snapshot.blockedReason).toBe("dirty");
    expect(stepOf(snapshot, "frontend")).toEqual({
      desk: "work2", repo: "frontend", status: "failed", blockedReason: "dirty", message: "1 个文件有未提交的改动",
    });
  });

  it("T480 fetch 期间远端删除当前分支返回 needsConfirm unpushed", async () => {
    await git(repoPath("frontend"), "switch", "--quiet", "-c", "feat/a");
    await git(repoPath("frontend"), "push", "--quiet", "-u", "origin", "feat/a");
    expect((await reset()).needsConfirm).toBeUndefined();
    const snapshot = await abortedBy(() => git(harness.fixture.bare("frontend"), "branch", "-D", "feat/a"));
    expect(snapshot.needsConfirm).toEqual(["unpushed"]);
    expect(snapshot).not.toHaveProperty("blockedReason");
  });

  it("T480 等名额期间出现新提交：没有切换该仓，返回 head_changed，新提交仍是该仓的 HEAD", async () => {
    let writes = 0;
    const occupied = new Promise<() => Promise<void>>((resolve, reject) => {
      harness.onGit((args) => args[0] === "update-ref", async () => {
        writes += 1;
        if (writes === 3) harness.holdGit({ slots: 3 }).then(resolve, reject); // 等它会死锁：名额还被这条命令占着
      });
    });
    const { jobId } = await reset(confirming(await reset()));
    const release = await occupied;
    await harness.waitGitIdle();
    const added = await commit("backend", "late.txt");
    const before = await readState();
    await release();
    const snapshot = await harness.waitJob(jobId ?? "");
    expect(snapshot).toMatchObject({ status: "failed", blockedReason: "head_changed" });
    expect(stepOf(snapshot)).toMatchObject({ message: "已重置：无；未重置：backend、frontend、middleware。可以处理后再次重置" });
    expect(callsOf("switch")).toEqual([]);
    expect(await headOf("backend")).toBe(added);
    expect(await readState()).toEqual(before);
  });
});

// ---- 预检与确认 ----

describe("预检与确认", () => {
  beforeEach(() => use());

  it("T481 不带 confirmedHeads 只返回预检，没有 job", async () => {
    const before = await readState();
    const output = await reset({ confirmStaleBase: true });
    expect(output).toEqual({
      ok: true, blockedRepos: [], terminals: [], services: [],
      heads: await Promise.all(REPOS.map(async (repo) => ({ repo, headSha: await headOf(repo), unpushed: false, detachedCommits: 0, unpushedCommits: 0 }))),
    });
    for (const command of ["fetch", "update-ref", "switch"]) expect(callsOf(command)).toEqual([]);
    expect(await readState()).toEqual(before);
  });

  it("T481 creating 与 removing 返回 desk_not_ready", async () => {
    await harness.seedDesk("work3", "creating");
    await harness.seedDesk("work4", "removing");
    for (const name of ["work3", "work4"]) {
      const workspaceDir = harness.deskPath(name);
      expect(await reset({ workspaceDir })).toMatchObject({ ok: false, blockedReason: "desk_not_ready" });
      expect(await reset({ workspaceDir, confirmedHeads: [] })).toMatchObject({ ok: false, blockedReason: "desk_not_ready" });
    }
  });

  /** 在下一次预检期间改动 registry，只改一次。 */
  function duringPrecheck(change: (pool: PoolConfig) => void): void {
    let changed = false;
    harness.onGit((args) => args[0] === "status", async () => {
      if (changed) return;
      changed = true;
      await harness.deps.registry.mutate((draft) => change(draft.pools[0]));
    });
  }

  it("T481 执行的预检期间改了主干时，按新的主干复位", async () => {
    const tip = await harness.fixture.commitRemote("frontend", "dev");
    const checked = await reset();
    duringPrecheck(({ repos }) => {
      repos[1].defaultRef = "refs/remotes/origin/dev";
    });
    const snapshot = await run(confirming(checked));
    expect(stepOf(snapshot, "frontend")).toMatchObject({ status: "done", message: "已重置到 refs/remotes/origin/dev" });
    expect(await headOf("frontend")).toBe(tip);
  });

  it("T481 执行的预检期间书桌开始拆除时返回 desk_not_ready，书桌锁没有被占住", async () => {
    const checked = await reset();
    duringPrecheck(({ desks }) => {
      desks[1].state = "removing";
    });
    expect(await reset(confirming(checked))).toMatchObject({ ok: false, blockedReason: "desk_not_ready" });
    expect(harness.deps.deskLocks.holder(`${harness.deps.registry.read().pools[0].id}/work2`)).toBeNull();
  });

  it("T481 P9b 未推送须绑定 { repo, headSha }：缺一个仓返回 head_changed", async () => {
    await git(repoPath("frontend"), "switch", "--quiet", "-c", "feat/a");
    await commit("frontend", "a.txt");
    const checked = await reset();
    expect(checked).toMatchObject({ ok: true, needsConfirm: ["unpushed"] });
    const { confirmedHeads = [] } = confirming(checked);
    const before = await readState();
    const wrong = [
      confirmedHeads.filter(({ repo }) => repo !== "frontend"),
      confirmedHeads.filter(({ repo }) => repo !== "backend"),
      confirmedHeads.map((head) => (head.repo === "frontend" ? { ...head, headSha: confirmedHeads[0].headSha } : head)),
      [],
    ];
    for (const heads of wrong) {
      expect(await reset({ confirmedHeads: heads })).toMatchObject({ ok: false, blockedReason: "head_changed", heads: checked.heads });
    }
    expect(await readState()).toEqual(before);
  });

  it("T481 没有 upstream 返回 unpushed，确认后可复位", async () => {
    await git(repoPath("frontend"), "switch", "--quiet", "-c", "feat/a");
    const sha = await commit("frontend", "a.txt");
    const checked = await reset();
    expect(checked).toMatchObject({ ok: true, needsConfirm: ["unpushed"] });
    expect(checked.heads.map(({ unpushed }) => unpushed)).toEqual([false, true, false]);
    expect(await run(confirming(checked))).toMatchObject({ status: "succeeded" });
    expect(await headOf("frontend")).toBe(await trunkOf("frontend"));
    expect(await git(repoPath("frontend"), "branch", "--show-current")).toBe("");
    expect(await git(harness.fixture.mainRepo("frontend"), "rev-parse", "refs/heads/feat/a")).toBe(sha);
  });

  it("T481 P7g upstream 已被删除返回 unpushed", async () => {
    await git(repoPath("frontend"), "switch", "--quiet", "-c", "feat/a");
    await git(repoPath("frontend"), "push", "--quiet", "-u", "origin", "feat/a");
    expect((await reset()).needsConfirm).toBeUndefined();
    await git(harness.fixture.bare("frontend"), "branch", "-D", "feat/a");
    await git(harness.fixture.mainRepo("frontend"), "fetch", "--quiet", "--prune");
    expect(await reset()).toMatchObject({ ok: true, needsConfirm: ["unpushed"] });
  });

  it("T481 主书桌返回 main_desk", async () => {
    const workspaceDir = harness.fixture.mainDesk;
    const branches = (): Promise<string[]> => headsOf((repo) => git(harness.fixture.mainRepo(repo), "branch", "--show-current"));
    const confirmedHeads = await Promise.all(REPOS.map(async (repo) => ({ repo, headSha: await git(harness.fixture.mainRepo(repo), "rev-parse", "HEAD") })));
    expect(await reset({ workspaceDir })).toMatchObject({ ok: false, blockedReason: "main_desk" });
    expect(await reset({ workspaceDir, confirmedHeads })).toMatchObject({ ok: false, blockedReason: "main_desk" });
    expect(await branches()).toEqual(["master", "main", "main"]);
  });

  it.each<[string, () => string]>([
    ["running", () => harness.paseo.addAgent(harness.deskPath("work2"), { status: "running" })],
    ["仓库目录中 initializing", () => harness.paseo.addAgent(repoPath("frontend"), { status: "initializing" })],
    ["待审批", () => harness.paseo.addAgent(harness.deskPath("work2"), { status: "idle", pendingPermissions: 1 })],
    ["后台", () => harness.paseo.addAgent(harness.deskPath("work2"), { status: "running", background: true })],
  ])("T481 %s Agent 返回 active_agent", async (_title, addAgent) => {
    const checked = await reset();
    addAgent();
    expect(await reset()).toMatchObject({ ok: false, blockedReason: "active_agent", heads: checked.heads });
    const executed = await reset(confirming(checked));
    expect(executed).toMatchObject({ ok: false, blockedReason: "active_agent" });
    expect(executed.jobId).toBeUndefined();
  });

  it("T481 空闲的 Agent 与其他书桌的 Agent 不影响", async () => {
    harness.paseo.addAgent(harness.deskPath("work2"), { status: "idle" });
    harness.paseo.addAgent(harness.deskPath("work20"), { status: "running" });
    expect(await reset()).toMatchObject({ ok: true });
  });

  it.each(["terminals.list", "workspaces.list"] as const)("T481 %s 报错返回 check_failed", async (method) => {
    const checked = await reset();
    harness.paseo.fail(method, new Error("连接已断开"), 2);
    expect(await reset()).toMatchObject({
      ok: false, blockedReason: "check_failed", message: expect.stringContaining("连接已断开"), terminals: [], services: [],
    });
    const executed = await reset(confirming(checked));
    expect(executed).toMatchObject({ ok: false, blockedReason: "check_failed" });
    expect(executed.jobId).toBeUndefined();
  });

  it("T481 终端与服务未确认时返回 needsConfirm，确认后放行", async () => {
    const workspaceId = harness.paseo.addWorkspace(harness.deskPath("work2"), { services: ["web"] });
    const first = harness.paseo.addTerminal(repoPath("frontend"), "zsh");
    const checked = await reset();
    expect(checked).toMatchObject({
      ok: true, needsConfirm: ["terminals", "services"],
      terminals: [{ id: first, name: "zsh", cwd: repoPath("frontend") }],
      services: [{ scriptName: "web", workspaceId, directory: harness.deskPath("work2") }],
    });
    const { confirmedHeads } = confirming(checked);
    expect(await reset({ confirmedHeads })).toMatchObject({ ok: false, needsConfirm: ["terminals", "services"] });

    // 确认之后又打开的终端不算已确认
    const second = harness.paseo.addTerminal(repoPath("backend"), "bash");
    const refused = await reset(confirming(checked));
    expect(refused).toMatchObject({ ok: false, needsConfirm: ["terminals"] });
    expect(refused.jobId).toBeUndefined();
    expect(refused.terminals.map(({ id }) => id)).toEqual([first, second]);
    expect(await resetAll()).toMatchObject({ status: "succeeded" });
  });

  it("不是书桌根目录时抛错；归属标记缺失返回 not_owner", async () => {
    await expect(reset({ workspaceDir: repoPath("frontend") })).rejects.toThrow(`PolyDesk 中没有这个工作区，可能已在别处删除，请刷新页面：${repoPath("frontend")}`);
    await rm(path.join(harness.fixture.rootDir, ".polydesk-owner.json"));
    expect(await reset()).toMatchObject({ ok: false, blockedReason: "not_owner" });
  });

  it("registry.json 不可读时返回 registry_error，不当作没有登记的目录", async () => {
    await writeFile(path.join(harness.dataDir, "registry.json"), "{");
    await harness.restart();
    expect(await reset()).toMatchObject({ ok: false, blockedReason: "registry_error" });
  });
});

// ---- 路径规则 ----

describe("T483 路径规则", () => {
  it("T483 rootDir 经 symlink 注册而 cwd 为真实路径时检出 Agent", async () => {
    harness = await createHarness();
    const link = path.join(harness.fixture.root, "link");
    await symlink(harness.fixture.rootDir, link);
    expect(await harness.call(registerPoolRpc, { name: "测试系统", rootDir: link })).toMatchObject({ ok: true, pool: { rootDir: link } });
    await harness.seedDesk("work2");
    const workspaceDir = path.join(link, "work2");
    expect(await reset({ workspaceDir })).toMatchObject({ ok: true });
    harness.paseo.addAgent(await realpath(repoPath("frontend")), { status: "running" });
    expect(await reset({ workspaceDir })).toMatchObject({ ok: false, blockedReason: "active_agent" });
  });

  it("T483 rootDir 为真实路径而 cwd 经 symlink 时检出 Agent", async () => {
    await use();
    const link = path.join(harness.fixture.root, "link");
    await symlink(repoPath("frontend"), link);
    harness.paseo.addAgent(link, { status: "running" });
    expect(await reset()).toMatchObject({ ok: false, blockedReason: "active_agent" });
  });

  it("T483 cwd 为悬空 symlink 返回 check_failed", async () => {
    await use();
    const link = path.join(harness.fixture.rootDir, "probe-link");
    await symlink(path.join(harness.fixture.root, "gone"), link);
    harness.paseo.addWorkspace(link);
    expect(await reset()).toMatchObject({ ok: false, blockedReason: "check_failed", message: expect.stringContaining("无法解析 Workspace"), blockedRepos: [] });
    await rm(link);
    expect(await reset()).toMatchObject({ ok: true });
  });

  it("T483 其他项目的记录指向已删除目录时不影响", async () => {
    await use();
    const gone = path.join(harness.fixture.root, "other", "gone");
    harness.paseo.addWorkspace(gone, { services: ["web"] });
    harness.paseo.addAgent(gone, { status: "running" });
    harness.paseo.addTerminal(gone);
    const checked = await reset();
    expect(checked).toMatchObject({ ok: true, terminals: [], services: [] });
    expect(checked.needsConfirm).toBeUndefined();
  });
});

// ---- 书桌忙 ----

describe("书桌忙", () => {
  beforeEach(() => use());

  it("T487 其他操作占用时返回 desk_busy 与 activeJobId，预检同样返回 desk_busy", async () => {
    const checked = await reset();
    const key = `${harness.deps.registry.read().pools[0].id}/work2`;
    const lease = harness.deps.deskLocks.tryAcquire(key, { operation: "remove", signature: "remove" });
    // 归档期间还没有 jobId
    const archiving = await reset(confirming(checked));
    expect(archiving).toMatchObject({ ok: false, blockedReason: "desk_busy" });
    expect(archiving.activeJobId).toBeUndefined();
    lease?.setJobId("job-1");
    for (const input of [{}, confirming(checked)]) {
      expect(await reset(input)).toEqual({
        ok: false, blockedReason: "desk_busy", activeJobId: "job-1", blockedRepos: [], heads: [], terminals: [], services: [],
      });
    }
    lease?.release();
    expect(await reset()).toMatchObject({ ok: true });
  });

  it("T486 带 confirmedHeads 重复调用返回同一 jobId", async () => {
    const input = confirming(await reset());
    const release = await harness.holdGit({ slots: 3 }); // job 停在 fetch
    const [first, second] = await Promise.all([reset(input), reset(input)]);
    expect(first).toMatchObject({ ok: true, jobId: expect.any(String) });
    expect(second).toMatchObject({ ok: true, jobId: first.jobId });
    expect(await reset(input)).toMatchObject({ ok: true, jobId: first.jobId });
    expect(await reset()).toMatchObject({ ok: false, blockedReason: "desk_busy", activeJobId: first.jobId });
    await release();
    expect(await harness.waitJob(first.jobId ?? "")).toMatchObject({ status: "succeeded" });
    expect(callsOf("switch")).toHaveLength(3);
  });
});

// ---- 离线 ----

describe("离线", () => {
  beforeEach(() => use());

  it("T488 离线返回 stale_base 与上次成功 fetch 的时间，全部仓不变", async () => {
    const fetchedAt = new Date("2026-12-24T01:02:03.004Z");
    const { now } = harness.deps;
    harness.deps.now = () => fetchedAt;
    expect(await resetAll()).toMatchObject({ status: "succeeded" });
    harness.deps.now = now;
    const saved = callsOf("update-ref").length;

    for (const repo of REPOS) await goOffline(repo);
    const before = await readState();
    const snapshot = await resetAll();
    expect(snapshot).toMatchObject({ status: "failed", needsConfirm: ["stale_base"], lastFetchAt: fetchedAt.toISOString() });
    expect(snapshot).not.toHaveProperty("blockedReason");
    expect(await readState()).toEqual(before);
    expect(callsOf("update-ref")).toHaveLength(saved);
  });

  it("T488 带 confirmStaleBase 复位到本地主干，书桌级 step 含「可能过时」", async () => {
    const sha = await commit("frontend", "a.txt");
    const local = await headsOf(trunkOf);
    await goOffline("frontend");
    const snapshot = await resetAll({ confirmStaleBase: true });
    expect(snapshot).toMatchObject({ status: "succeeded" });
    expect(snapshot.steps.filter(({ repo }) => repo === undefined)).toEqual([
      { desk: "work2", status: "done", message: expect.stringMatching(/^frontend 获取远端更新失败.*可能不是最新/) },
    ]);
    expect(await headsOf(headOf)).toEqual(local);
    expect(await rescued("frontend")).toEqual([expect.stringContaining(sha)]);
  });

  it("T488 部分仓 fetch 成功后新出现的 unpushed 与 stale_base 一起返回，不会被重试当成已确认", async () => {
    await git(repoPath("frontend"), "switch", "--quiet", "-c", "feat/a");
    await git(repoPath("frontend"), "push", "--quiet", "-u", "origin", "feat/a");
    await git(harness.fixture.bare("frontend"), "branch", "-D", "feat/a");
    await goOffline("backend");
    const checked = await reset();
    expect(checked.needsConfirm).toBeUndefined();
    const before = await readState();
    expect((await run(confirming(checked))).needsConfirm).toEqual(["stale_base", "unpushed"]);
    expect(await readState()).toEqual(before);

    const again = await reset();
    expect(again.needsConfirm).toEqual(["unpushed"]);
    expect((await run(confirming(again))).needsConfirm).toEqual(["stale_base"]);
    expect(await run({ ...confirming(again), confirmStaleBase: true })).toMatchObject({ status: "succeeded" });
  });
});

// ---- 旧版的任务与重复请求 ----

describe("旧版的任务与重复请求", () => {
  beforeEach(() => use());

  it("复位之后 registry 中没有 tasks 字段，也不生成旧版的任务文件", async () => {
    const snapshot = await resetAll();
    expect(snapshot).toMatchObject({ status: "succeeded" });
    expect(snapshot.steps).toHaveLength(3);
    expect(JSON.parse(await registryText()).pools[0]).not.toHaveProperty("tasks");
    for (const name of [BOARD_FILE, SLOT_FILE]) await expect(readFile(path.join(harness.deskPath("work2"), name), "utf8")).rejects.toThrow("ENOENT");
  });

  it("预检期间相同的请求已经启动时，返回它的 jobId", async () => {
    const input = confirming(await reset());
    const release = await harness.holdGit({ slots: 3 }); // job 停在 fetch
    let first: ReturnType<typeof reset> | undefined;
    harness.onGit((args) => args[0] === "status", async () => {
      if (first !== undefined) return;
      first = reset(input);
      await first;
    });
    const second = await reset(input);
    expect(second).toMatchObject({ ok: true, jobId: expect.any(String) });
    expect(second.jobId).toBe((await first)?.jobId);
    await release();
    expect(await harness.waitJob(second.jobId ?? "")).toMatchObject({ status: "succeeded" });
  });
});

// ---- 复位前收集经验 ----

describe("复位前收集经验", () => {
  let fake: FakeMaestro;
  const COLLECTED = { desk: "work2", status: "done", message: "已收集 2 条知识，待审 2 条，自动暂存 0 条" };
  const RESET_STEPS = REPOS.map((repo) => ({ desk: "work2", repo, status: "done", message: `已重置到 ${TRUNK[repo]}` }));

  /** work2 的根目录与 frontend 各暂存了一条经验。子仓的 .workflow 不计入未提交的改动。 */
  async function useMaestro(options: Parameters<typeof createHarness>[0] = {}): Promise<void> {
    const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-reset-maestro-")));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    fake = await createFakeMaestro(directory);
    await use({ maestroPath: fake.path, ...options });
    await setEngine("maestro");
    await mkdir(path.join(harness.fixture.mainDesk, ".workflow"));
    await writeFile(path.join(harness.fixture.mainRepo("frontend"), ".git", "info", "exclude"), ".workflow/\n");
    await seedCandidate(harness.deskPath("work2"), "s1", { title: "根目录" });
    await seedCandidate(repoPath("frontend"), "s1", { title: "仓库" });
  }
  const setEngine = (knowledgeEngine: PoolConfig["knowledgeEngine"]): Promise<void> => harness.deps.registry.mutate((draft) => {
    draft.pools[0].knowledgeEngine = knowledgeEngine;
  });
  const inboxTitles = async (): Promise<string[]> => {
    const file = path.join(harness.fixture.mainDesk, ".workflow", "sessions", "polydesk-inbox", "knowledge-delta.json");
    return (JSON.parse(await readFile(file, "utf8")) as { candidates: Array<{ title: string }> }).candidates.map(({ title }) => title);
  };

  /** 不含重置之后建立代码索引的。 */
  const collecting = (): number => harness.maestroCalls().filter(({ args }) => args[0] !== "kg").length;

  it("重置之后在后台建立代码索引，期间可以再次重置", async () => {
    await useMaestro();
    await fake.fail("kg sync", "hang");
    expect(await resetAll()).toMatchObject({ kind: "reset", status: "succeeded" });
    const { id } = harness.deps.registry.read().pools[0];
    const [jobId] = harness.deps.jobs.running(id);
    expect(harness.deps.jobs.get(jobId)).toMatchObject({ kind: "index", steps: [{ desk: "work2" }] });
    expect(harness.deps.deskLocks.holder(`${id}/work2`)).toBeNull();
    expect(await resetAll()).toMatchObject({ status: "succeeded" });
    expect(await harness.waitJob(jobId)).toMatchObject({ status: "succeeded", steps: [{ message: expect.stringContaining("切换后重新建立") }] });
    expect(harness.deps.jobs.running(id)).toHaveLength(1);
  });

  it("N-05 fetch 之前已把该书桌的经验收进待审区，之后不再读取子仓", async () => {
    await useMaestro();
    let atFetch: { titles: string[]; calls: number } | undefined;
    duringFetch(async () => {
      atFetch = { titles: await inboxTitles(), calls: collecting() };
    });
    const snapshot = await resetAll();
    expect(snapshot).toMatchObject({ kind: "reset", status: "succeeded" });
    expect(snapshot.steps).toEqual([...RESET_STEPS, COLLECTED]);
    expect(atFetch).toEqual({ titles: ["根目录", "仓库"], calls: collecting() });
  });

  it("N-05 收集期间子仓出现新提交时仍返回 head_changed，没有切换任何仓", async () => {
    await useMaestro();
    const checked = await reset();
    const before = await headsOf(headOf);
    await fake.before("knowledge review", { cwd: repoPath("frontend"), args: ["commit", "--quiet", "--allow-empty", "-m", "late"] });
    const snapshot = await run(confirming(checked));
    expect(snapshot).toMatchObject({ status: "failed", blockedReason: "head_changed" });
    expect(snapshot.steps.filter(({ repo }) => repo === undefined)).toEqual([COLLECTED]);
    for (const command of ["update-ref", "switch"]) expect(callsOf(command)).toEqual([]);
    const after = await headsOf(headOf);
    expect(after.map((sha, index) => sha === before[index])).toEqual([true, false, true]);
  });

  it.each<[string, Parameters<typeof createHarness>[0], () => Promise<void>, string]>([
    ["不存在", { maestroPath: "/nonexistent/maestro" }, async () => undefined, "找不到 maestro"],
    ["挂起", { maestroTimeoutMs: 1_000 }, () => fake.fail("session list", "hang"), "超时"],
    ["退出码为 1", {}, () => fake.fail("knowledge review", "exit1"), "模拟失败"],
  ])("N-05 maestro %s时照常复位成功，收集只记为 skipped", async (_title, options, breakMaestro, reason) => {
    await useMaestro(options);
    await breakMaestro();
    const snapshot = await resetAll();
    expect(snapshot).toMatchObject({ status: "succeeded" });
    expect(snapshot.steps).toEqual([...RESET_STEPS, { desk: "work2", status: "skipped", message: expect.stringMatching(new RegExp(`^知识未收集完：.*${reason}`)) }]);
    expect(await headsOf(headOf)).toEqual(await headsOf(trunkOf));
  });

  it.each([undefined, "none"] as const)("N-05 引擎为 %s 时不调用 maestro，结果中只有各子仓", async (knowledgeEngine) => {
    await useMaestro();
    await setEngine(knowledgeEngine);
    expect(await resetAll()).toEqual({ jobId: expect.any(String), kind: "reset", status: "succeeded", steps: RESET_STEPS });
    expect(harness.maestroCalls()).toEqual([]);
    expect(await readdir(path.join(harness.fixture.mainDesk, ".workflow"))).toEqual([]);
  });
});
