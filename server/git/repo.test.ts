import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitFixture, type GitFixture } from "../../test/support/git-fixture";
import { createKeyedQueue } from "../locks";
import type { BeforeStart, Checked, Done, GitRepo, GitRunner, KeyedQueue, MountState, RepoInspection } from "../types";
import { createGitRepo } from "./repo";
import { createGitRunner } from "./run";

const TRUNK = "refs/remotes/origin/main";
const STAMP = "20261224T010203004Z";
const SWITCHED = { ok: true, value: { hookError: null } };

let fixture: GitFixture;
let main: string;
let repoLocks: KeyedQueue;
let repo: GitRepo;

beforeEach(async () => {
  fixture = await createGitFixture({ repos: [{ name: "frontend" }] });
  main = fixture.mainRepo("frontend");
  repoLocks = createKeyedQueue();
  repo = createGitRepo({ runner: createGitRunner({ env: fixture.env }), repoLocks });
});
afterEach(() => fixture.cleanup());

// ---- 辅助 ----

const git = (cwd: string, ...args: string[]): Promise<string> => fixture.git(cwd, ...args);
const deskPath = (desk: string): string => path.join(fixture.rootDir, desk, "frontend");

async function addDesk(desk = "work2", ref = TRUNK): Promise<string> {
  await git(main, "worktree", "add", "--quiet", "--detach", deskPath(desk), ref);
  return deskPath(desk);
}

function valueOf<T>(checked: Checked<T>): T {
  if (!checked.ok) throw new Error(`应为 ok: true，实际说明：${checked.message}`);
  return checked.value;
}
function messageOf(result: Done | Checked<unknown>): string {
  if (result.ok) throw new Error("应为 ok: false");
  return result.message;
}

const inspect = async (target: string): Promise<RepoInspection> => valueOf(await repo.inspect(target, TRUNK));
const classify = async (target: string): Promise<MountState> =>
  valueOf(await repo.classifyMount(target, valueOf(await repo.listWorktrees(main))));
const registeredPaths = async (): Promise<string[]> => valueOf(await repo.listWorktrees(main)).map((entry) => entry.path);
const head = (target: string): Promise<string> => git(target, "rev-parse", "HEAD");

/** 在主仓中提交并推送，使远端主干前进。 */
async function commitTrunk(file: string, content: string): Promise<string> {
  await mkdir(path.dirname(path.join(main, file)), { recursive: true });
  await writeFile(path.join(main, file), content);
  await git(main, "add", "-f", "--", file);
  await git(main, "commit", "--quiet", "-m", `add ${file}`);
  await git(main, "push", "--quiet", "origin", "main");
  return head(main);
}

/** 代替 git 的 sh 脚本；body 中 $ARGS 是全部参数，用 real 执行真实的 git。 */
async function wrapGit(body: string): Promise<string> {
  const file = path.join(fixture.root, "git-wrapper");
  await writeFile(file, `#!/bin/sh\nARGS=" $* "\nreal() { git "$@"; }\n${body}\n`, { mode: 0o755 });
  return file;
}

/** 名称不是 UTF-8 的文件。macOS 不允许这类名称，改用含 U+FFFD 字符的合法名称，走同一条拒绝规则。 */
function nonUtf8Path(directory: string): Buffer {
  const name = process.platform === "linux" ? Buffer.from([0xc5, 0xe4, 0xd6, 0xc3]) : Buffer.from("\uFFFD\uFFFD\uFFFD\uFFFD");
  return Buffer.concat([Buffer.from(directory + path.sep), name, Buffer.from(".local")]);
}
const DECODED_NAME = "\uFFFD\uFFFD\uFFFD\uFFFD.local";

/** 占住主仓锁，返回放行函数。 */
async function holdRepoLock(): Promise<() => void> {
  const key = valueOf(await repo.commonDir(main));
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  void repoLocks.run(key, () => opened);
  return open;
}

// ---- 主干与命名 ----

describe("主干与命名", () => {
  it("probeDefaultRef 依次取 origin/HEAD 的指向、origin/main、origin/master，不回退到 HEAD", async () => {
    await git(main, "update-ref", "refs/remotes/origin/develop", "HEAD");
    await git(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    expect(await repo.probeDefaultRef(main)).toBe("refs/remotes/origin/develop");
    // 指向已不存在的分支
    await git(main, "update-ref", "-d", "refs/remotes/origin/develop");
    expect(await repo.probeDefaultRef(main)).toBe(TRUNK);
    await git(main, "update-ref", "refs/remotes/origin/master", "HEAD");
    await git(main, "update-ref", "-d", TRUNK);
    expect(await repo.probeDefaultRef(main)).toBe("refs/remotes/origin/master");
    await git(main, "update-ref", "-d", "refs/remotes/origin/master");
    expect(await repo.probeDefaultRef(main)).toBeNull();
  });

  it("probeDefaultRef 查询失败时返回 null，不退而使用 origin/main", async () => {
    const gitPath = await wrapGit(`case "$ARGS" in *" for-each-ref "*) exit 1;; *) real "$@";; esac`);
    const failing = createGitRepo({ runner: createGitRunner({ env: fixture.env, gitPath }), repoLocks });
    expect(valueOf(await failing.resolveCommit(main, TRUNK))).not.toBeNull();
    expect(await failing.probeDefaultRef(main)).toBeNull();
  });

  it("listCandidateRefs 列出远端与本地分支，不含 origin/HEAD", async () => {
    await git(main, "branch", "feat/a");
    await git(main, "tag", "v1");
    expect(valueOf(await repo.listCandidateRefs(main)).sort()).toEqual(["refs/heads/feat/a", "refs/heads/main", TRUNK]);
  });

  it("R397 validateDefaultRef 拒绝 --remotes、origin/main、refs/tags/x 与不存在的 ref", async () => {
    await git(main, "tag", "x");
    for (const ref of [TRUNK, "refs/heads/main"]) expect(await repo.validateDefaultRef(main, ref), ref).toEqual({ ok: true });
    for (const ref of ["--remotes", "origin/main", "refs/tags/x", "HEAD", ""]) {
      expect(messageOf(await repo.validateDefaultRef(main, ref)), ref).toBe(`基准分支必须是 refs/heads/ 或 refs/remotes/ 开头的完整 ref：${ref}`);
    }
    for (const ref of ["refs/remotes/origin/none", "refs/heads/main^", "refs/heads/*", "refs/heads/../tags/x"]) {
      expect(messageOf(await repo.validateDefaultRef(main, ref)), ref).toBe(`该仓库中不存在 ${ref}`);
    }
  });

  it("R396 checkDeskNameAsRef 拒绝 含空格、.work1、main.lock", async () => {
    for (const name of ["work1", "desk-1", "工位1"]) expect(await repo.checkDeskNameAsRef(name), name).toEqual({ ok: true, value: true });
    for (const name of ["my desk1", ".work1", "main.lock", "a..b1", "a~1", "a:1", "@{1", "a\0b"]) {
      expect(await repo.checkDeskNameAsRef(name), name).toEqual({ ok: true, value: false });
    }
  });

  it("checkBranchName 拒绝以 - 开头、HEAD、@ 与不合法的名称", async () => {
    for (const name of ["feat/a", "修复-1", "a@b"]) expect(await repo.checkBranchName(name), name).toEqual({ ok: true });
    for (const name of ["-D", "--force", "HEAD", "@", "@{-1}", "a b", "a..b", "x.lock", "/a", "a/", "", "a\0b"]) {
      expect(messageOf(await repo.checkBranchName(name)), name).toBe(`分支名「${name}」不合法`);
    }
  });

  it("findBranchConflict 找出同名与互为上下级的分支，仅前缀相同的不算", async () => {
    await git(main, "branch", "feat");
    await git(main, "branch", "fix/a/b");
    const conflict = async (name: string): Promise<string | null> => valueOf(await repo.findBranchConflict(main, name));
    expect(await conflict("feat")).toBe("feat");
    expect(await conflict("feat/a")).toBe("feat");
    expect(await conflict("fix/a")).toBe("fix/a/b");
    expect(await conflict("feature")).toBeNull();
    expect(await conflict("fix/c")).toBeNull();
  });

  it("findRemoteBranchConflict 只查基准分支所属的远端，HEAD 不算；没有远端或对不出远端时不拦", async () => {
    for (const ref of ["origin/feat", "origin/fix/a/b", "team/x/docs", "other/only"]) await git(main, "update-ref", `refs/remotes/${ref}`, "HEAD");
    await git(main, "symbolic-ref", "refs/remotes/origin/HEAD", TRUNK);
    const conflict = async (name: string, defaultRef = TRUNK): Promise<string | null> => valueOf(await repo.findRemoteBranchConflict(main, defaultRef, name));
    expect(await conflict("feat")).toBe("origin/feat");
    expect(await conflict("feat/a")).toBe("origin/feat");
    expect(await conflict("fix/a")).toBe("origin/fix/a/b");
    for (const name of ["feature", "fix/c", "only", "HEAD/a"]) expect(await conflict(name), name).toBeNull();
    expect(await conflict("feat", "refs/heads/main")).toBeNull();

    // 远端名含斜杠
    expect(await conflict("docs", "refs/remotes/team/x/main")).toBeNull(); // 还没有这个远端
    await git(main, "remote", "add", "team/x", fixture.bare("frontend"));
    expect(await conflict("docs", "refs/remotes/team/x/main")).toBe("team/x/docs");
  });

  it("有损坏的 ref 时，findBranchConflict 与 listRescueRefs 返回 ok: false 并写明是哪一个", async () => {
    await writeFile(path.join(main, ".git/refs/heads/broken"), "");
    expect(messageOf(await repo.findBranchConflict(main, "broken"))).toContain("refs/heads/broken");
    await writeFile(path.join(main, ".git/refs/remotes/origin/broken"), "");
    expect(messageOf(await repo.findRemoteBranchConflict(main, TRUNK, "broken"))).toContain("refs/remotes/origin/broken");
    await repo.writeRescueRef(main, "work2", STAMP, await head(main));
    await truncate(path.join(main, ".git/refs/polydesk/rescue/work2", STAMP), 0);
    expect(messageOf(await repo.listRescueRefs(main))).toContain(`refs/polydesk/rescue/work2/${STAMP}`);
  });
});

// ---- 挂载判定 ----

describe("挂载判定", () => {
  /** 与 git worktree add 被 SIGKILL 后的样子相同：登记带 locked initializing，目录里没有 .git 文件。 */
  async function interruptAdd(target: string): Promise<string> {
    const adminDir = await git(target, "rev-parse", "--absolute-git-dir");
    await writeFile(path.join(adminDir, "locked"), "initializing");
    await rm(path.join(target, ".git"));
    return adminDir;
  }

  it("T465 被中断的 worktree add 判为 interrupted_add", async () => {
    const target = await addDesk();
    const registeredHead = await head(target);
    const adminDir = await interruptAdd(target);
    expect(await classify(target)).toEqual({ kind: "interrupted_add", registeredHead, dirExists: true });
    await rm(target, { recursive: true });
    expect(await classify(target)).toEqual({ kind: "interrupted_add", registeredHead, dirExists: false });
    await writeFile(path.join(adminDir, "HEAD"), `${"0".repeat(40)}\n`);
    expect(await classify(target)).toEqual({ kind: "interrupted_add", registeredHead: null, dirExists: false });
  });

  it("T465 因其他原因 locked 时判为 unsupported", async () => {
    const target = await addDesk();
    await git(main, "worktree", "lock", "--reason", "usb disk", target);
    expect(await classify(target)).toEqual({
      kind: "unsupported", message: "worktree 已被锁定（原因：usb disk），请执行 git worktree unlock 后重试",
    });
    await git(main, "worktree", "unlock", target);
    await git(main, "worktree", "lock", target);
    expect(await classify(target)).toMatchObject({ kind: "unsupported", message: expect.stringContaining("原因：未写明") });
  });

  it("L260 旧进程的参数是真实路径、书桌经 symlink 访问时，也能识别为仍在执行；其他书桌不受影响", async () => {
    const target = deskPath("work2");
    const alias = path.join(fixture.root, "alias");
    await symlink(fixture.rootDir, alias);
    const letFail = await fixture.startStuckAdd("frontend", target);
    try {
      await rename(target, path.join(fixture.root, "moved"));
      const entries = valueOf(await repo.listWorktrees(main));
      for (const root of [fixture.rootDir, alias]) {
        expect(messageOf(await repo.classifyMount(path.join(root, "work2/frontend"), entries))).toContain("仍在执行");
        expect(valueOf(await repo.classifyMount(path.join(root, "work3/frontend"), entries))).toMatchObject({ kind: "missing", registered: false });
      }
    } finally {
      await letFail();
    }
    expect(await classify(target)).toEqual({ kind: "missing", registeredHead: null, registered: false });
  });

  it("L260 git -C 书桌子仓执行的 git worktree 命令不操作该书桌，不影响判定", async () => {
    const target = await addDesk();
    const letFail = await fixture.startStuckAdd("frontend", deskPath("work3"), target);
    try {
      expect(await classify(target)).toEqual({ kind: "ready" });
    } finally {
      await letFail();
    }
  });

  it("T465 interrupted_add 清掉残留目录后可以 unlock、remove 并重新挂载", async () => {
    const target = await addDesk();
    await interruptAdd(target);
    await rename(target, path.join(fixture.root, "quarantine"));
    expect(messageOf(await repo.removeWorktree(main, target))).toContain("git worktree 失败");
    expect(await repo.unlockWorktree(main, target)).toEqual({ ok: true });
    expect(await repo.removeWorktree(main, target)).toEqual({ ok: true });
    expect(await classify(target)).toEqual({ kind: "missing", registeredHead: null, registered: false });
    expect(await repo.addWorktree(main, target, TRUNK)).toEqual({ ok: true });
    expect(await classify(target)).toEqual({ kind: "ready" });
  });

  it("addWorktree 建出 detached 的完整工作区，removeWorktree 移除目录与登记", async () => {
    const target = deskPath("work2");
    expect(await repo.addWorktree(main, target, TRUNK)).toEqual({ ok: true });
    expect(await classify(target)).toEqual({ kind: "ready" });
    expect(await inspect(target)).toMatchObject({ branch: null, headSha: await git(main, "rev-parse", TRUNK), dirtyFiles: 0 });
    expect(await repo.removeWorktree(main, target)).toEqual({ ok: true });
    expect(existsSync(target)).toBe(false);
    expect(await registeredPaths()).toEqual([main]);
    expect(messageOf(await repo.removeWorktree(main, target))).toBe(`主工作区的仓库中没有 ${target} 的 worktree 记录`);
  });

  it("T466 整桌删除后登记仍在判为 missing 且 registered", async () => {
    const target = await addDesk();
    const registeredHead = await fixture.commit(target, "a.txt", "a");
    await rm(path.dirname(target), { recursive: true });
    expect(await classify(target)).toEqual({ kind: "missing", registeredHead, registered: true });
  });

  it("T466 登记已清除而目录残留判为 unsupported", async () => {
    const target = deskPath("work2");
    await mkdir(target, { recursive: true });
    expect(await classify(target)).toEqual({
      kind: "unsupported", message: `目录 ${target} 已存在，但主工作区的仓库中没有它的 worktree 记录，请移走该目录后重试`,
    });
  });

  it("T466 P7e .git 文件缺失判为 unsupported", async () => {
    const target = await addDesk();
    for (const outer of [fixture.rootDir, path.dirname(target)]) await git(outer, "init", "--quiet");
    await rm(path.join(target, ".git"));
    expect(await classify(target)).toMatchObject({ kind: "unsupported", message: expect.stringContaining(`${target} 不是完整的 Git 仓库`) });
    expect(messageOf(await repo.inspect(target, TRUNK))).toContain(`${target} 不是完整的 Git 仓库`);
  });

  it("T466 总目录经 symlink 且目录已删除时 removeWorktree 能清除登记", async () => {
    const link = path.join(fixture.root, "link");
    await symlink(fixture.rootDir, link);
    const target = await addDesk();
    const viaLink = path.join(link, "work2", "frontend");
    expect(await classify(viaLink)).toEqual({ kind: "ready" });
    await rm(path.dirname(target), { recursive: true });
    expect(await classify(viaLink)).toMatchObject({ kind: "missing", registered: true });
    expect(await repo.removeWorktree(main, viaLink)).toEqual({ ok: true });
    expect(await registeredPaths()).toEqual([main]);
  });

  it("T466 整桌删除后又被重复登记时判为 unsupported，不移除任何一条", async () => {
    const target = await addDesk();
    await rm(path.dirname(target), { recursive: true });
    await addDesk();
    expect(await registeredPaths()).toEqual([main, target, target]);
    const message = `主工作区的仓库中有多条指向 ${target} 的 worktree 记录，请手动处理`;
    expect(await classify(target)).toEqual({ kind: "unsupported", message });
    expect(messageOf(await repo.removeWorktree(main, target))).toBe(message);
    expect(await registeredPaths()).toEqual([main, target, target]);
  });

  it("T466 子仓路径是指向别的书桌的 symlink 时判为 unsupported，removeWorktree 不移除那张书桌", async () => {
    const other = await addDesk("work3");
    const target = deskPath("work2");
    await mkdir(path.dirname(target));
    await symlink(other, target);
    expect(await classify(target)).toEqual({ kind: "unsupported", message: `${target} 不是目录` });
    expect(messageOf(await repo.removeWorktree(main, target))).toBe(`${target} 不是目录`);
    expect(await classify(other)).toEqual({ kind: "ready" });
  });

  it("checkToplevel 识别到别的根目录时返回 ok: false", async () => {
    expect(await repo.checkToplevel(main)).toEqual({ ok: true });
    await git(main, "config", "core.worktree", fixture.home);
    expect(messageOf(await repo.checkToplevel(main))).toBe(`${main} 不是完整的 Git 仓库：git 识别到的根目录是 ${fixture.home}`);
  });

  it("commonDir 对主仓、书桌与经 symlink 的写法给出同一个 key", async () => {
    const target = await addDesk();
    const link = path.join(fixture.root, "link");
    await symlink(fixture.rootDir, link);
    const expected = await realpath(path.join(main, ".git"));
    for (const cwd of [main, target, path.join(link, "work2", "frontend")]) expect(valueOf(await repo.commonDir(cwd))).toBe(expected);
  });
});

// ---- 状态检查 ----

describe("状态检查", () => {
  describe("进行中操作", () => {
    let target: string;
    let base: string;
    let commits: string[];
    /** 制造冲突：两个提交依次改动 a.txt 与 b.txt，当前 HEAD 上两个文件都是另一份内容。 */
    beforeEach(async () => {
      target = await addDesk();
      base = await head(target);
      commits = [await fixture.commit(target, "a.txt", "theirs"), await fixture.commit(target, "b.txt", "theirs")];
    });
    const conflictingHead = async (): Promise<void> => {
      await git(target, "switch", "--quiet", "--detach", base);
      await fixture.commit(target, "a.txt", "ours");
    };
    const resolveFirst = async (): Promise<void> => {
      await writeFile(path.join(target, "a.txt"), "resolved");
      await git(target, "add", "a.txt");
      await git(target, "commit", "--quiet", "-m", "resolved");
    };

    it("T467 rebase", async () => {
      expect((await inspect(target)).operations).toEqual([]);
      await git(target, "-c", "sequence.editor=sed -i.bak -e s/^pick/edit/", "rebase", "--quiet", "-i", base);
      expect(await inspect(target)).toMatchObject({ operations: ["rebase"], dirtyFiles: 0 });
    });

    it("T467 merge", async () => {
      await conflictingHead();
      await expect(git(target, "merge", "--quiet", commits[1])).rejects.toThrow("git merge");
      expect(await inspect(target)).toMatchObject({ operations: ["merge"] });
    });

    it("T467 cherry-pick", async () => {
      await conflictingHead();
      await expect(git(target, "cherry-pick", ...commits)).rejects.toThrow("git cherry-pick");
      expect((await inspect(target)).operations).toEqual(["cherry-pick"]);
      // 自己提交之后 CHERRY_PICK_HEAD 已不在，但序列还没有结束，工作区是干净的
      await resolveFirst();
      expect(await inspect(target)).toMatchObject({ operations: ["cherry-pick"], dirtyFiles: 0 });
    });

    it("T467 revert", async () => {
      await fixture.commit(target, "a.txt", "changed");
      await expect(git(target, "revert", "--no-edit", commits[0], commits[1])).rejects.toThrow("git revert");
      expect((await inspect(target)).operations).toEqual(["revert"]);
      await resolveFirst();
      expect(await inspect(target)).toMatchObject({ operations: ["revert"], dirtyFiles: 0 });
    });

    it("T467 bisect", async () => {
      await git(target, "bisect", "start");
      expect(await inspect(target)).toMatchObject({ operations: ["bisect"], dirtyFiles: 0 });
    });
  });

  it("P7g 没有 upstream 与 upstream 已删除分别为 none、gone", async () => {
    const target = await addDesk();
    expect(await inspect(target)).toMatchObject({ branch: null, upstream: null, ahead: 0, behind: 0 });
    await git(target, "switch", "--quiet", "-c", "feat/a");
    await fixture.commit(target, "a.txt", "a");
    await fixture.commitRemote("frontend");
    await git(main, "fetch", "--quiet");
    // 没有 upstream 时，落后数相对主干
    expect(await inspect(target)).toMatchObject({ branch: "feat/a", upstream: "none", ahead: 0, behind: 1 });

    await git(target, "push", "--quiet", "-u", "origin", "feat/a");
    await fixture.commit(target, "b.txt", "b");
    expect(await inspect(target)).toMatchObject({ upstream: "tracking", ahead: 1, behind: 0, behindBase: 1 });
    await fixture.commitRemote("frontend", "feat/a");
    await git(main, "fetch", "--quiet");
    expect(await inspect(target)).toMatchObject({ upstream: "tracking", ahead: 1, behind: 1, behindBase: 1 });

    await git(fixture.bare("frontend"), "branch", "-D", "feat/a");
    await git(main, "fetch", "--quiet", "--prune");
    expect(await inspect(target)).toMatchObject({ upstream: "gone", ahead: 0, behind: 1 });
    // 主干不能解析时记 0，由调用方另行检查
    const unknown = valueOf(await repo.inspect(target, "refs/remotes/origin/none"));
    expect(unknown.behind).toBe(0);
    expect(unknown).not.toHaveProperty("behindBase");
  });

  it("behindBase 总是相对基准分支：已推送、与上游一致的分支也写出落后多少", async () => {
    const target = await addDesk();
    await git(target, "switch", "--quiet", "-c", "feat/a");
    await fixture.commit(target, "a.txt", "a");
    await git(target, "push", "--quiet", "-u", "origin", "feat/a");
    expect(await inspect(target)).toMatchObject({ upstream: "tracking", behind: 0, behindBase: 0 });
    await fixture.commitRemote("frontend");
    await fixture.commitRemote("frontend");
    await git(main, "fetch", "--quiet");
    expect(await inspect(target)).toMatchObject({ upstream: "tracking", ahead: 0, behind: 0, behindBase: 2 });
  });

  it("算不出落后基准分支多少时，有上游的仓仍检查成功，没有上游的仍为失败", async () => {
    const target = await addDesk();
    await git(target, "switch", "--quiet", "-c", "feat/a");
    await git(target, "push", "--quiet", "-u", "origin", "feat/a");
    const gitPath = await wrapGit(`case "$ARGS" in *" rev-list "*"${TRUNK} --not HEAD"*) exit 9;; *) real "$@";; esac`);
    const partial = createGitRepo({ runner: createGitRunner({ env: fixture.env, gitPath }), repoLocks });
    const inspected = valueOf(await partial.inspect(target, TRUNK));
    expect(inspected).toMatchObject({ upstream: "tracking", behind: 0 });
    expect(inspected).not.toHaveProperty("behindBase");
    await git(target, "branch", "--quiet", "--unset-upstream");
    messageOf(await partial.inspect(target, TRUNK));
  });

  it("unpushedCommits 是不在任何远端分支中的提交，与 upstream 无关", async () => {
    const target = await addDesk();
    const unpushed = async (): Promise<number> => (await inspect(target)).unpushedCommits;
    expect(await unpushed()).toBe(0);
    await fixture.commit(target, "a.txt", "a");
    expect(await unpushed()).toBe(1); // detached
    await git(target, "switch", "--quiet", "-c", "feat/a");
    await fixture.commit(target, "b.txt", "b");
    expect(await inspect(target)).toMatchObject({ upstream: "none", ahead: 0, unpushedCommits: 2 });
    await git(target, "push", "--quiet", "origin", "feat/a");
    expect(await inspect(target)).toMatchObject({ upstream: "none", unpushedCommits: 0 }); // 已推送，只是没有 upstream
    await git(fixture.bare("frontend"), "branch", "-D", "feat/a");
    await git(main, "fetch", "--quiet", "--prune");
    expect(await unpushed()).toBe(2);
  });

  it("主干是本地分支时：没有远端分支的仓相对主干计算 unpushedCommits，有远端分支的仍以远端为准", async () => {
    const local = "refs/heads/main";
    const count = async (target: string): Promise<number> => valueOf(await repo.inspect(target, local)).unpushedCommits;
    await fixture.commit(main, "a.txt", "a");
    expect(await count(main)).toBe(1);
    const target = await addDesk("work2", local);
    await git(main, "remote", "remove", "origin");
    expect(await count(main)).toBe(0);
    await fixture.commit(target, "b.txt", "b");
    expect(await count(target)).toBe(1);
    expect(valueOf(await repo.inspect(target, "refs/heads/none")).unpushedCommits).toBeGreaterThan(1);
  });

  it("仓中有名为 HEAD 的文件时仍能检查", async () => {
    await commitTrunk("HEAD", "not a ref\n");
    const target = await addDesk();
    await fixture.commit(target, "a.txt", "a");
    expect(await inspect(target)).toMatchObject({ detachedCommits: 1, behind: 0, dirtyFiles: 0 });
  });

  it("还没有任何提交时返回 ok: false", async () => {
    await git(main, "switch", "--quiet", "--orphan", "empty");
    expect(messageOf(await repo.inspect(main, TRUNK))).toBe("当前分支还没有任何提交");
  });

  it("T477 P7d skip-worktree 与 assume-unchanged 列入 hiddenEntries", async () => {
    const target = await addDesk();
    for (const file of ["a.txt", "b.txt", "c.txt"]) await fixture.commit(target, file, file);
    await git(target, "update-index", "--skip-worktree", "a.txt");
    await git(target, "update-index", "--assume-unchanged", "b.txt");
    await writeFile(path.join(target, "a.txt"), "changed");
    expect(await inspect(target)).toMatchObject({ hiddenEntries: ["a.txt", "b.txt"], dirtyFiles: 0 });
  });

  it("T477 P7c showUntrackedFiles=no 时仍数出未跟踪文件", async () => {
    const target = await addDesk();
    await git(main, "config", "status.showUntrackedFiles", "no");
    await mkdir(path.join(target, "new"));
    for (const file of ["new/a.txt", "new/b.txt"]) await writeFile(path.join(target, file), "x");
    await writeFile(path.join(target, "README.md"), "changed");
    await writeFile(path.join(target, ".env.local"), "ignored");
    expect((await inspect(target)).dirtyFiles).toBe(3);
  });

  it("T477 P7c showUntrackedFiles=no 时 removeWorktree 不删除移除前新增的未跟踪文件", async () => {
    const target = await addDesk();
    await git(main, "config", "status.showUntrackedFiles", "no");
    expect((await inspect(target)).dirtyFiles).toBe(0);
    await writeFile(path.join(target, "note.txt"), "mine");
    expect(messageOf(await repo.removeWorktree(main, target))).toContain("contains modified or untracked files");
    expect(await readFile(path.join(target, "note.txt"), "utf8")).toBe("mine");
    expect(await registeredPaths()).toEqual([main, target]);
  });

  it("T477 命令超时返回 ok: false", async () => {
    // 先输出看似干净的内容再卡住，不得据此判为干净
    const gitPath = await wrapGit(
      `case "$ARGS" in *" status "*) printf '# branch.oid %040d\\n# branch.head main\\n' 1; exec sleep 60;; *) real "$@";; esac`,
    );
    const slow = createGitRepo({ runner: createGitRunner({ env: fixture.env, gitPath, timeouts: { query: 1500 } }), repoLocks });
    expect(messageOf(await slow.inspect(main, TRUNK))).toBe("git status 超时");
    expect(messageOf(await slow.listIgnored(main))).toBe("git status 超时");
    expect(messageOf(await repo.inspect(main, TRUNK, Date.now() - 1))).toContain("查询超时");
  });

  it("T477 有目录打不开时，status 退出码为 0 也返回 ok: false", async () => {
    // 权限不足时 git 的真实行为：不列出该目录，只在 stderr 警告。用脚本重现，以 root 运行测试时也有效
    const gitPath = await wrapGit(
      `real "$@"; code=$?\ncase "$ARGS" in *" status "*) echo "warning: could not open directory 'sub/': Permission denied" >&2;; esac\nexit $code`,
    );
    const partial = createGitRepo({ runner: createGitRunner({ env: fixture.env, gitPath }), repoLocks });
    for (const result of [await partial.inspect(main, TRUNK), await partial.listIgnored(main)]) {
      expect(messageOf(result)).toBe("git status 读取不完整：warning: could not open directory 'sub/': Permission denied");
    }
  });

  it("T477 被忽略的文件名不是 UTF-8 时 listIgnored 返回 ok: false 并列出路径", async () => {
    const target = await addDesk();
    await git(target, "config", "core.excludesFile", path.join(fixture.home, "ignore"));
    await writeFile(path.join(fixture.home, "ignore"), "*.local\n");
    const file = nonUtf8Path(target);
    await writeFile(file, "secret");
    await writeFile(path.join(target, "正常.local"), "x");
    const message = messageOf(await repo.listIgnored(target));
    expect(message).toContain(`无法访问 ${DECODED_NAME}：名称不是 UTF-8 编码`);
    expect(message).not.toContain("正常.local");
    expect((await lstat(file)).isFile()).toBe(true);
  });

  it("T477 文件名不是 UTF-8 的未跟踪文件仍计入 dirtyFiles", async () => {
    const target = await addDesk();
    await writeFile(nonUtf8Path(target), "mine");
    for (const quotePath of ["true", "false"]) {
      await git(main, "config", "core.quotePath", quotePath);
      expect((await inspect(target)).dirtyFiles, quotePath).toBe(1);
    }
  });

  it("listIgnored 分别列出散文件与整个被忽略的目录，不受 showUntrackedFiles=no 影响", async () => {
    const target = await addDesk();
    await git(main, "config", "status.showUntrackedFiles", "no");
    for (const file of ["node_modules/a/b.js", "data/x", "src/.env.local", ".env.local", "untracked.txt", "配置/.env.local"]) {
      await mkdir(path.dirname(path.join(target, file)), { recursive: true });
      await writeFile(path.join(target, file), "x");
    }
    const { files, dirs } = valueOf(await repo.listIgnored(target));
    expect(files.sort()).toEqual([".env.local", "src/.env.local", "配置/.env.local"]);
    expect(dirs.sort()).toEqual(["data", "node_modules"]);
  });

  it("listIgnored 遇到工作区中的重命名时，不会漏掉后面的忽略文件", async () => {
    const target = await addDesk();
    await writeFile(path.join(target, ".env.local"), "secret");
    // 只登记新名称时，状态是「 R」，原路径字段 README.md 恰好以 R 开头
    await rename(path.join(target, "README.md"), path.join(target, "new.md"));
    await git(target, "add", "-N", "new.md");
    expect(await git(target, "status", "--porcelain")).toBe(" R README.md -> new.md");
    expect(valueOf(await repo.listIgnored(target)).files).toEqual([".env.local"]);
    await git(target, "add", "-A");
    expect(valueOf(await repo.listIgnored(target)).files).toEqual([".env.local"]);
  });

  it("isIgnored、isAncestor、resolveCommit 区分否与失败", async () => {
    const first = await head(main);
    const second = await fixture.commit(main, "a.txt", "a");
    expect(valueOf(await repo.isIgnored(main, "config/.env.local"))).toBe(true);
    expect(valueOf(await repo.isIgnored(main, "a.txt"))).toBe(false);
    expect((await repo.isIgnored(main, "../outside")).ok).toBe(false);
    expect(valueOf(await repo.isAncestor(main, first, second))).toBe(true);
    expect(valueOf(await repo.isAncestor(main, second, first))).toBe(false);
    expect((await repo.isAncestor(main, "nope", first)).ok).toBe(false);
    expect(valueOf(await repo.resolveCommit(main, "refs/heads/main"))).toBe(second);
    for (const rev of ["nope", "--all", "1".repeat(40)]) expect(valueOf(await repo.resolveCommit(main, rev)), rev).toBeNull();
    expect((await repo.resolveCommit(fixture.root, "HEAD")).ok).toBe(false);
  });

  it("resolveCommit 对象存在却读不出来时返回 ok: false，不当作没有提交", async () => {
    const sha = await fixture.commit(main, "a.txt", "a");
    const object = path.join(main, ".git/objects", sha.slice(0, 2), sha.slice(2));
    await rm(object);
    await writeFile(object, "");
    expect(messageOf(await repo.resolveCommit(main, sha))).toContain(`无法读取提交 ${sha}`);
  });
});

// ---- core.ignorecase ----

describe("主仓误设 core.ignorecase=true", () => {
  beforeEach(() => git(main, "config", "core.ignorecase", "true"));

  it("L401 与受跟踪文件只差大小写的新文件算未提交的改动，移除被 git 拒绝", async () => {
    const target = await addDesk();
    const [tracked] = (await git(target, "ls-files")).split("\n");
    const variant = path.join(target, tracked.toUpperCase() === tracked ? tracked.toLowerCase() : tracked.toUpperCase());
    await writeFile(variant, "只此一份\n");
    expect((await inspect(target)).dirtyFiles).toBe(1);
    expect((await repo.removeWorktree(main, target)).ok).toBe(false);
    expect(await readFile(variant, "utf8")).toBe("只此一份\n");
  });

  it("L401 用户开启 untracked cache 并执行过 git status 时，不复用其中的结果", async () => {
    await git(main, "config", "status.showUntrackedFiles", "all");
    await git(main, "config", "core.untrackedCache", "true");
    const target = await addDesk();
    const variant = path.join(target, "readme.md");
    await writeFile(variant, "只此一份\n");
    await utimes(target, new Date(0), new Date(0)); // 刚改动过的目录 git 不写入缓存
    for (let count = 0; count < 2; count += 1) expect(await git(target, "status", "--porcelain")).toBe("");
    expect((await inspect(target)).dirtyFiles).toBe(1);
    expect((await repo.removeWorktree(main, target)).ok).toBe(false);
    expect(await readFile(variant, "utf8")).toBe("只此一份\n");
  });

  it("L401 有另一个只差大小写的 worktree 时，移除的是指定的那一个", async () => {
    const [target, other] = [await addDesk("work2"), await addDesk("Work2")];
    for (const [removed, kept] of [[target, other], [other, target]]) {
      expect(await repo.removeWorktree(main, removed)).toEqual({ ok: true });
      expect([existsSync(removed), existsSync(kept)]).toEqual([false, true]);
      await git(main, "-c", "core.ignorecase=false", "worktree", "add", "--quiet", "--detach", removed, TRUNK);
    }
  });
});

// ---- submodule ----

describe("submodule", () => {
  const MODULE_PATH = "libs/sub";
  let source: string;
  beforeEach(async () => {
    source = path.join(fixture.root, "sub-source");
    await mkdir(source);
    await git(source, "init", "--quiet");
    await fixture.commit(source, "s.txt", "1");
  });
  const addSubmodule = async (relativePath: string): Promise<void> => {
    await git(main, "submodule", "--quiet", "add", source, relativePath);
    await git(main, "commit", "--quiet", "-m", "add submodule");
    await git(main, "push", "--quiet", "origin", "main");
  };

  it("T478 主仓与书桌中的 submodule 都能识别", async () => {
    expect(valueOf(await repo.hasInitializedSubmodule(main))).toBe(false);
    await addSubmodule(MODULE_PATH);
    expect(valueOf(await repo.hasInitializedSubmodule(main))).toBe(true);
    const target = await addDesk();
    expect(valueOf(await repo.hasInitializedSubmodule(target))).toBe(false);
    await git(target, "submodule", "--quiet", "update", "--init");
    expect(valueOf(await repo.hasInitializedSubmodule(target))).toBe(true);
    // 切换到没有 submodule 的提交后，它的仓仍在该 worktree 的 git 目录中，移除 worktree 会一起删除
    await git(target, "switch", "--quiet", "--detach", "HEAD~1");
    await rm(path.join(target, MODULE_PATH), { recursive: true });
    expect(valueOf(await repo.hasInitializedSubmodule(target))).toBe(true);
  });

  it("L260 书桌目录不在而登记中有 submodule 的仓：判为 unsupported，移回后仍是 ready", async () => {
    await addSubmodule(MODULE_PATH);
    const [plain, target] = [await addDesk("work3"), await addDesk()];
    await git(target, "submodule", "--quiet", "update", "--init");
    const admin = await git(target, "rev-parse", "--absolute-git-dir");
    const away = path.join(fixture.root, "away");
    await rename(target, away);
    await rm(plain, { recursive: true });
    expect(await classify(target)).toEqual({ kind: "unsupported", message: expect.stringContaining("submodule 的 Git 数据") });
    expect(await classify(plain)).toMatchObject({ kind: "missing", registered: true });
    await writeFile(path.join(admin, "locked"), "initializing");
    expect(await classify(target)).toMatchObject({ kind: "unsupported" });
    await rm(path.join(admin, "locked"));
    await rename(away, target);
    expect(await classify(target)).toEqual({ kind: "ready" });
  });

  it.each([["rebase", "rebase-merge/autostash"], ["旧式 rebase", "rebase-apply/autostash"], ["merge", "MERGE_AUTOSTASH"]])(
    "L260 目录不在而登记中有 %s 的 autostash：判为 unsupported",
    async (_title, file) => {
      const target = await addDesk();
      const admin = await git(target, "rev-parse", "--absolute-git-dir");
      await rm(target, { recursive: true });
      await mkdir(path.dirname(path.join(admin, file)), { recursive: true });
      await writeFile(path.join(admin, file), await head(main));
      expect(await classify(target)).toEqual({ kind: "unsupported", message: expect.stringContaining("autostash") });
    },
  );

  it("L260 读不到登记目录中的 modules，或找不到登记目录时返回 ok: false", async () => {
    const target = await addDesk();
    const admin = await git(target, "rev-parse", "--absolute-git-dir");
    const entries = valueOf(await repo.listWorktrees(main));
    await rm(target, { recursive: true });
    await symlink("modules", path.join(admin, "modules")); // 指向自己，读取时为 ELOOP
    expect(messageOf(await repo.classifyMount(target, entries))).toContain(path.join(admin, "modules"));
    await rm(path.join(admin, "modules"));
    expect(valueOf(await repo.classifyMount(target, entries))).toMatchObject({ kind: "missing", registered: true });
    await rm(path.join(admin, "gitdir"));
    expect(messageOf(await repo.classifyMount(target, entries))).toContain("找不到");
  });

  it("T478 直接嵌入的仓（没有 modules 目录）也算已初始化", async () => {
    await git(main, "clone", "--quiet", source, path.join(main, "embedded"));
    await git(main, "add", "embedded");
    expect(existsSync(path.join(main, ".git/modules"))).toBe(false);
    expect(valueOf(await repo.hasInitializedSubmodule(main))).toBe(true);
  });

  it("T478 submodule 路径含 U+FFFD 时返回 ok: false", async () => {
    await addSubmodule("sub\uFFFD");
    expect(messageOf(await repo.hasInitializedSubmodule(await addDesk()))).toContain("无法访问 sub\uFFFD：名称不是 UTF-8 编码");
  });

  it("T478 未初始化的 submodule 目录里有文件时返回 ok: false，目录为空时返回 false", async () => {
    await addSubmodule(MODULE_PATH);
    const target = await addDesk();
    const note = path.join(target, MODULE_PATH, "note.txt");
    await writeFile(note, "mine");
    expect((await inspect(target)).dirtyFiles).toBe(0); // git 自己看不到它
    expect(messageOf(await repo.hasInitializedSubmodule(target))).toContain(`${MODULE_PATH} 是未初始化的 submodule 目录，但里面有文件`);
    await rm(note);
    expect(valueOf(await repo.hasInitializedSubmodule(target))).toBe(false);
    await rm(path.join(target, MODULE_PATH), { recursive: true });
    expect(valueOf(await repo.hasInitializedSubmodule(target))).toBe(false);
  });

  it("T479 submodule.recurse=true 时 switchDetach 不移动 submodule 的 HEAD", async () => {
    await addSubmodule(MODULE_PATH);
    const target = await addDesk();
    await git(target, "submodule", "--quiet", "update", "--init");
    const own = await fixture.commit(path.join(target, MODULE_PATH), "own.txt", "own");
    await git(target, "commit", "--quiet", "-am", "bump");
    const bumped = await head(target);
    await git(main, "config", "submodule.recurse", "true");
    expect(await repo.switchDetach(target, TRUNK)).toEqual(SWITCHED);
    expect(await head(target)).toBe(await git(main, "rev-parse", TRUNK));
    expect(await head(path.join(target, MODULE_PATH))).toBe(own);
    // 对照：不经插件的 git switch 会移动它
    await git(target, "-c", "submodule.recurse=false", "switch", "--quiet", "--detach", bumped);
    await git(target, "switch", "--quiet", "--detach", TRUNK);
    expect(await head(path.join(target, MODULE_PATH))).not.toBe(own);
  });
});

// ---- 切换 ----

it("超时不等于仓库有问题：checkToplevel、classifyMount、inspect 都是查询失败，不写「不是完整的 Git 仓库」", async () => {
  const target = await addDesk();
  const entries = valueOf(await repo.listWorktrees(main));
  const expired = Date.now() - 1;
  for (const message of [
    messageOf(await repo.checkToplevel(target, expired)),
    messageOf(await repo.classifyMount(target, entries, expired)),
    messageOf(await repo.inspect(target, TRUNK, expired)),
  ]) expect(message).toBe(`暂时无法检查 ${target}：查询超时，请稍后重试`);
});

describe("切换", () => {
  it("P5a 新分支没有 upstream", async () => {
    const target = await addDesk();
    await git(main, "config", "push.default", "upstream");
    await git(main, "config", "branch.autoSetupMerge", "always");
    const start = await head(target);
    expect(await repo.switchCreate(target, "feat/a", start)).toEqual({ ok: true });
    expect(await inspect(target)).toMatchObject({ branch: "feat/a", headSha: start, upstream: "none" });
    // 起点写成 ref 时同样不跟踪
    expect(await repo.switchCreate(target, "feat/b", TRUNK)).toEqual({ ok: true });
    expect(await repo.createBranch(main, "feat/c", start)).toEqual({ ok: true });
    expect(await git(main, "for-each-ref", "--format=%(upstream)", "refs/heads/feat/")).toBe("");
    expect(messageOf(await repo.switchCreate(target, "feat/a", start))).toContain("already exists");
    expect(messageOf(await repo.createBranch(main, "feat/a", start))).toContain("already exists");
  });

  it("P3b 主干开始跟踪 .env.local 时 switchDetach 失败且内容不变", async () => {
    const target = await addDesk();
    const before = await head(target);
    await writeFile(path.join(target, ".env.local"), "MY-SECRET");
    await commitTrunk(".env.local", "default");
    const message = messageOf(await repo.switchDetach(target, TRUNK));
    expect(message).toContain("would be overwritten");
    expect(message).not.toContain("切换中断");
    expect(await readFile(path.join(target, ".env.local"), "utf8")).toBe("MY-SECRET");
    expect(await head(target)).toBe(before);
  });

  describe("post-checkout hook 报错", () => {
    const useHook = async (body: string): Promise<void> => {
      const hook = path.join(main, ".git/hooks/post-checkout");
      await mkdir(path.dirname(hook), { recursive: true });
      await writeFile(hook, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    };

    it("代码已切换完成的算完成，带上 hook 的输出；再切换一次也一样", async () => {
      const target = await addDesk();
      const next = await commitTrunk("README.md", "next\n");
      await useHook("echo 找不到 git-lfs >&2; exit 2");
      const expected = { ok: true, value: { hookError: "找不到 git-lfs" } };
      expect(await repo.switchDetach(target, TRUNK)).toEqual(expected);
      expect(await inspect(target)).toMatchObject({ headSha: next, branch: null, dirtyFiles: 0 });
      expect(await repo.switchDetach(target, TRUNK)).toEqual(expected);
      await useHook("exit 1");
      expect(await repo.switchDetach(target, TRUNK)).toEqual({ ok: true, value: { hookError: "没有输出" } });
    });

    it("hook 改动了文件，或把 HEAD 移到别处的，仍是失败", async () => {
      const target = await addDesk();
      const before = await head(target);
      await commitTrunk("README.md", "next\n");
      await useHook("echo x > README.md; exit 1");
      expect(messageOf(await repo.switchDetach(target, TRUNK))).toContain("退出码 1");
      await useHook("exit 0");
      await git(target, "restore", ".");
      await useHook(`git update-ref --no-deref HEAD ${before}; git reset -q --hard; exit 1`);
      expect(messageOf(await repo.switchDetach(target, TRUNK))).toContain("退出码 1");
      await useHook("git symbolic-ref HEAD refs/heads/main; exit 1");
      expect(messageOf(await repo.switchDetach(target, TRUNK))).toContain("退出码 1");
    });
  });

  it("switchDetach 因未提交的改动被 git 拒绝时，不提示 git restore", async () => {
    const target = await addDesk();
    await commitTrunk("README.md", "from trunk\n");
    await writeFile(path.join(target, "README.md"), "mine");
    const message = messageOf(await repo.switchDetach(target, TRUNK));
    expect(message).toContain("would be overwritten");
    expect(message).not.toContain("git restore");
    expect(await readFile(path.join(target, "README.md"), "utf8")).toBe("mine");
  });

  /** 目录只读时 git 仍以 0 退出。root 不受目录权限限制，测不出来。 */
  describe.skipIf(process.getuid?.() === 0)("目录只读，git switch 退出码为 0", () => {
    let target: string;
    let next: string;
    beforeEach(async () => {
      await commitTrunk("src/app.txt", "old\n");
      target = await addDesk();
      next = await commitTrunk("src/app.txt", "new\n");
    });
    afterEach(() => chmod(path.join(target, "src"), 0o755));

    it.each(["switchDetach", "switchCreate"] as const)("%s 返回失败，说明不要提交；处理后 git restore 即可恢复", async (method) => {
      await chmod(path.join(target, "src"), 0o555);
      const switched = method === "switchDetach" ? repo.switchDetach(target, TRUNK) : repo.switchCreate(target, "feat/a", next);
      const message = messageOf(await switched);
      expect(message).toContain("仍是切换前的内容");
      expect(message).toMatch(/unable to unlink old 'src\/app\.txt'/);
      expect(message).toContain("git restore .");
      expect(message).not.toContain("未跟踪");
      expect(await readFile(path.join(target, "src/app.txt"), "utf8")).toBe("old\n");
      await chmod(path.join(target, "src"), 0o755);
      await git(target, "restore", ".");
      expect(await inspect(target)).toMatchObject({ headSha: next, dirtyFiles: 0 });
      expect(await repo.switchDetach(target, TRUNK)).toEqual(SWITCHED);
    });

    it("要删除的文件没有删掉时也返回失败，并说明未跟踪的文件", async () => {
      await writeFile(path.join(main, "src/gone.txt"), "x");
      await git(main, "add", "src/gone.txt");
      await git(main, "commit", "--quiet", "-m", "add gone");
      const withFile = await head(main);
      expect(await repo.switchDetach(target, withFile)).toEqual(SWITCHED);
      await chmod(path.join(target, "src"), 0o555);
      expect(messageOf(await repo.switchDetach(target, next))).toContain("仍列为未跟踪的是切换前的提交中已有的文件");
    });

    it("写不进去的提示与切换无关、工作区干净时算成功", async () => {
      const gitPath = await wrapGit(`case "$ARGS" in *" switch "*) echo "warning: unable to access 'x'" >&2;; esac; real "$@"`);
      const noisy = createGitRepo({ runner: createGitRunner({ env: fixture.env, gitPath }), repoLocks });
      expect(await noisy.switchDetach(target, TRUNK)).toEqual(SWITCHED);
    });
  });
});

// ---- 已有分支 ----

describe("已有分支", () => {
  const push = async (...args: string[]): Promise<void> => void (await git(main, "push", "--quiet", "origin", ...args));
  const localRef = (branch: string): Promise<string> => git(main, "rev-parse", `refs/heads/${branch}`);
  const holders = async () => valueOf(await repo.listBranchHolders(main));

  /** 在 desk 上建两层分支 lower、upper，与主干冲突，并停在 rebase 冲突处。 */
  async function rebaseInDesk(desk: string, ...options: string[]): Promise<string> {
    const target = await addDesk(desk);
    await git(target, "switch", "--quiet", "-c", "lower");
    await fixture.commit(target, "lower.txt", "lower");
    await git(target, "switch", "--quiet", "-c", "upper");
    await fixture.commit(target, "README.md", "mine\n");
    await commitTrunk("README.md", "theirs\n");
    await expect(git(target, "rebase", ...options, TRUNK)).rejects.toThrow("失败（1）");
    return target;
  }
  async function continueRebase(target: string): Promise<void> {
    await writeFile(path.join(target, "README.md"), "merged\n");
    await git(target, "add", "README.md");
    await git(target, "-c", "core.editor=true", "rebase", "--continue");
  }

  describe("listBranchHolders", () => {
    it("已检出的分支，detached 的不算", async () => {
      const target = await addDesk();
      expect(await holders()).toEqual([{ branch: "main", path: main }]);
      await git(target, "switch", "--quiet", "-c", "feat/a");
      expect(await holders()).toEqual([{ branch: "main", path: main }, { branch: "feat/a", path: target }]);
    });

    it.each([["--merge"], ["--apply"]])("正在 rebase %s 的分支：git worktree list 中为 detached，仍算占用", async (backend) => {
      const target = await rebaseInDesk("work3", backend);
      expect(valueOf(await repo.listWorktrees(main)).find((entry) => entry.path === target)?.branch).toBeNull();
      expect(await holders()).toEqual([{ branch: "main", path: main }, { branch: "upper", path: target }]);
    });

    it("rebase --update-refs 一并更新的下层分支也算占用", async () => {
      const target = await rebaseInDesk("work3", "--update-refs");
      expect((await holders()).filter((item) => item.path === target).map(({ branch }) => branch).sort()).toEqual(["lower", "upper"]);
    });

    it("正在 bisect 的分支，开始它的位置算占用；主仓自己正在 rebase 的也算", async () => {
      const target = await addDesk();
      await git(target, "switch", "--quiet", "-c", "feat/b");
      await fixture.commit(target, "b1.txt", "1");
      await fixture.commit(target, "b2.txt", "2");
      await git(target, "bisect", "start", "HEAD", TRUNK);
      expect(await holders()).toContainEqual({ branch: "feat/b", path: target });
      await git(main, "switch", "--quiet", "-c", "own");
      await fixture.commit(main, "README.md", "own\n");
      await expect(git(main, "rebase", "feat/b~2")).resolves.toBeDefined();
      await fixture.commitRemote("frontend");
      await git(target, "bisect", "reset");
      await fixture.commit(target, "README.md", "other\n");
      await expect(git(main, "rebase", "feat/b")).rejects.toThrow("README.md");
      expect(await holders()).toContainEqual({ branch: "own", path: main });
    });

    it("登记目录中的文件读不到时返回失败，不当作没有占用", async () => {
      await addDesk();
      const registration = path.join(main, ".git/worktrees/frontend");
      await mkdir(path.join(registration, "BISECT_START"));
      expect(messageOf(await repo.listBranchHolders(main))).toContain("BISECT_START");
      await rm(path.join(registration, "BISECT_START"), { recursive: true });
      await rename(path.join(registration, "gitdir"), path.join(registration, "gitdir.bak"));
      expect(messageOf(await repo.listBranchHolders(main))).toContain("gitdir");
    });
  });

  it("listBranchRefs 合并本地与远端同名的分支，不含 origin/HEAD 与其他远端；remote 为 null 时只列本地", async () => {
    await git(main, "branch", "both");
    await git(main, "branch", "mine");
    const localSha = await head(main);
    await push("both");
    const theirs = await fixture.commitRemote("frontend", "theirs");
    await git(main, "fetch", "--quiet");
    await git(main, "remote", "add", "fork", fixture.bare("frontend"));
    await git(main, "fetch", "--quiet", "fork");
    await git(main, "update-ref", "refs/remotes/fork/only-fork", localSha);
    const refs = valueOf(await repo.listBranchRefs(main, "origin"));
    const committedAt = expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect(refs.toSorted((left, right) => left.name.localeCompare(right.name))).toEqual([
      { name: "both", localSha, remoteSha: localSha, committedAt },
      { name: "main", localSha, remoteSha: localSha, committedAt },
      { name: "mine", localSha, committedAt },
      { name: "theirs", remoteSha: theirs, committedAt },
    ]);
    expect(valueOf(await repo.listBranchRefs(main, null)).map(({ name }) => name).sort()).toEqual(["both", "main", "mine"]);
  });

  it("countDivergence 分别数出两边多出的提交", async () => {
    const base = await head(main);
    const left = await fixture.commit(main, "l.txt", "l");
    await git(main, "switch", "--quiet", "--detach", base);
    await fixture.commit(main, "r1.txt", "r");
    const right = await fixture.commit(main, "r2.txt", "r");
    expect(await repo.countDivergence(main, left, right)).toEqual({ ok: true, value: { ahead: 1, behind: 2 } });
    expect(await repo.countDivergence(main, left, left)).toEqual({ ok: true, value: { ahead: 0, behind: 0 } });
    messageOf(await repo.countDivergence(main, left, "0123456789012345678901234567890123456789"));
  });

  describe("fastForwardBranch", () => {
    let from: string;
    let to: string;
    beforeEach(async () => {
      from = await head(main);
      await git(main, "branch", "feat/a");
      to = await commitTrunk("next.txt", "next");
    });

    it("没有被占用时移动；旧值不符或 sha 为空、全 0 时不改动", async () => {
      messageOf(await repo.fastForwardBranch(main, "feat/a", to, to));
      messageOf(await repo.fastForwardBranch(main, "feat/a", "", to));
      messageOf(await repo.fastForwardBranch(main, "feat/a", "0".repeat(40), to));
      expect(await localRef("feat/a")).toBe(from);
      expect(await repo.fastForwardBranch(main, "feat/a", from, to)).toEqual({ ok: true });
      expect(await localRef("feat/a")).toBe(to);
    });

    it("已在别的工作区检出时不改动，写明位置", async () => {
      const target = await addDesk();
      await git(target, "switch", "--quiet", "feat/a");
      expect(messageOf(await repo.fastForwardBranch(main, "feat/a", from, to))).toContain(target);
      expect(await localRef("feat/a")).toBe(from);
    });
  });

  it.each(["switchExisting", "switchTrack"] as const)("%s 的 beforeStart 不通过时，工作区与分支都不变", async (name) => {
    const target = await addDesk();
    const before = await head(target);
    await fixture.commitRemote("frontend", "feat/a");
    await git(main, "fetch", "--quiet");
    await git(main, "branch", "feat/b", TRUNK);
    const refuse = async () => ({ ok: false as const, message: "HEAD 已变化" });
    const switched = name === "switchTrack" ? await repo.switchTrack(target, "feat/a", "origin", refuse) : await repo.switchExisting(target, "feat/b", refuse);
    expect(messageOf(switched)).toContain("HEAD 已变化");
    expect([await head(target), await git(target, "branch", "--show-current")]).toEqual([before, ""]);
    await expect(localRef("feat/a")).rejects.toThrow();
  });

  it("fastForwardBranch 排队期间该分支在别处检出：执行前才查占用，不改动", async () => {
    const target = await addDesk();
    const from = await head(main);
    await git(main, "branch", "feat/a");
    const to = await commitTrunk("next.txt", "next");
    const runner = createGitRunner({ env: fixture.env });
    const queued = createGitRepo({
      repoLocks,
      runner: {
        ...runner,
        async run(args, options) {
          if (args[0] === "update-ref") await git(target, "switch", "--quiet", "feat/a");
          return runner.run(args, options);
        },
      },
    });
    expect(messageOf(await queued.fastForwardBranch(main, "feat/a", from, to))).toContain(target);
    expect(await localRef("feat/a")).toBe(from);
  });

  it.each([["upper", []], ["lower", ["--update-refs"]]] as const)("别的工作区正在 rebase 时不更新 %s，之后 rebase 能正常完成", async (branch, options) => {
    const target = await rebaseInDesk("work3", ...options);
    const from = await localRef(branch);
    expect(messageOf(await repo.fastForwardBranch(main, branch, from, await head(main)))).toContain(target);
    expect(await localRef(branch)).toBe(from);
    await continueRebase(target);
    expect(await git(target, "branch", "--show-current")).toBe("upper");
    expect(await localRef(branch)).not.toBe(from);
  });

  it("switchTrack 建立跟踪远端的本地分支并切换；不能跟踪时工作区与分支都不变", async () => {
    const target = await addDesk();
    const before = await head(target);
    const theirs = await fixture.commitRemote("frontend", "feat/a");
    await git(main, "fetch", "--quiet");
    await git(main, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    messageOf(await repo.switchTrack(target, "feat/a", "origin"));
    expect(await head(target)).toBe(before);
    expect((await inspect(target)).dirtyFiles).toBe(0);
    await expect(localRef("feat/a")).rejects.toThrow();
    await git(main, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    expect(await repo.switchTrack(target, "feat/a", "origin")).toEqual(SWITCHED);
    expect(await inspect(target)).toMatchObject({ headSha: theirs, branch: "feat/a", upstream: "tracking", ahead: 0, behind: 0 });
  });

  it("switchExisting 切到本地分支；已在别处检出、只在远端有或会覆盖被忽略的文件时不切换", async () => {
    const target = await addDesk();
    const before = await head(target);
    await fixture.commitRemote("frontend", "remote-only");
    await git(main, "fetch", "--quiet");
    messageOf(await repo.switchExisting(target, "remote-only"));
    messageOf(await repo.switchExisting(target, "main"));
    await writeFile(path.join(target, ".env.local"), "MY-SECRET");
    await git(main, "switch", "--quiet", "-c", "feat/env");
    await writeFile(path.join(main, ".env.local"), "default");
    await git(main, "add", "-f", ".env.local");
    await git(main, "commit", "--quiet", "-m", "env");
    await git(main, "switch", "--quiet", "main");
    expect(messageOf(await repo.switchExisting(target, "feat/env"))).toContain("would be overwritten");
    expect(await readFile(path.join(target, ".env.local"), "utf8")).toBe("MY-SECRET");
    expect(await head(target)).toBe(before);
    await rm(path.join(target, ".env.local"));
    expect(await repo.switchExisting(target, "feat/env")).toEqual(SWITCHED);
    expect((await inspect(target)).branch).toBe("feat/env");
  });

  it("switchExisting 与 switchTrack 遇到 post-checkout hook 报错：在目标分支上且没有改动的算完成，否则仍是失败", async () => {
    const target = await addDesk();
    await fixture.commitRemote("frontend", "feat/a");
    await git(main, "fetch", "--quiet");
    await git(main, "branch", "feat/b", TRUNK);
    const hook = path.join(main, ".git/hooks/post-checkout");
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(hook, "#!/bin/sh\necho 找不到 git-lfs >&2; exit 2\n", { mode: 0o755 });
    const expected = { ok: true, value: { hookError: "找不到 git-lfs" } };
    expect(await repo.switchTrack(target, "feat/a", "origin")).toEqual(expected);
    expect(await repo.switchExisting(target, "feat/b")).toEqual(expected);
    expect(await inspect(target)).toMatchObject({ branch: "feat/b", dirtyFiles: 0 });
    await writeFile(hook, "#!/bin/sh\necho x > README.md; exit 1\n", { mode: 0o755 });
    expect(messageOf(await repo.switchExisting(target, "feat/a"))).toContain("退出码 1");
  });
});

// ---- rescue ref ----

describe("rescue ref", () => {
  it("T468 rescue ref 写入后提交仍可达", async () => {
    const target = await addDesk();
    const sha = await fixture.commit(target, "a.txt", "a");
    expect(await repo.writeRescueRef(target, "work2", STAMP, sha)).toEqual({ ok: true });
    expect(await repo.removeWorktree(main, target)).toEqual({ ok: true });
    const ref = `refs/polydesk/rescue/work2/${STAMP}`;
    expect(await git(main, "for-each-ref", "--format=%(refname)", "--contains", sha)).toBe(ref);
    await git(main, "update-ref", "refs/polydesk/rescue/work2/manual", sha);
    expect(valueOf(await repo.listRescueRefs(main))).toEqual([
      { ref, sha, desk: "work2", createdAt: "2026-12-24T01:02:03.004Z", subject: "add a.txt" },
      { ref: "refs/polydesk/rescue/work2/manual", sha, desk: "work2", createdAt: "", subject: "add a.txt" },
    ]);
    expect(await repo.createBranch(main, "recovered", sha)).toEqual({ ok: true });
    expect(await git(main, "rev-parse", "recovered")).toBe(sha);
  });

  it("T468 rescue ref 已存在时写入失败", async () => {
    const first = await head(main);
    const second = await fixture.commit(main, "a.txt", "a");
    expect(await repo.writeRescueRef(main, "work2", STAMP, first)).toEqual({ ok: true });
    for (const sha of [first, second]) expect((await repo.writeRescueRef(main, "work2", STAMP, sha)).ok).toBe(false);
    expect(valueOf(await repo.listRescueRefs(main)).map((item) => item.sha)).toEqual([first]);
  });

  it("T468 sha 为空、全 0 或对象不存在时写入失败，不会误报成功", async () => {
    for (const sha of ["", "HEAD", "0".repeat(40), "1".repeat(40)]) {
      expect((await repo.writeRescueRef(main, "work2", STAMP, sha)).ok, sha).toBe(false);
    }
    expect(valueOf(await repo.listRescueRefs(main))).toEqual([]);
  });

  it("T468 P2b 远端删除分支后 HEAD 上的提交计入 detachedCommits", async () => {
    await fixture.commitRemote("frontend", "x");
    await git(main, "fetch", "--quiet");
    const target = await addDesk("work2", "refs/remotes/origin/x");
    expect((await inspect(target)).detachedCommits).toBe(0);
    await git(fixture.bare("frontend"), "branch", "-D", "x");
    await git(main, "fetch", "--quiet", "--prune");
    expect((await inspect(target)).detachedCommits).toBe(1);
  });

  it("T469 冗余判断不计入其他远端分支", async () => {
    const target = await addDesk();
    const sha = await fixture.commit(target, "a.txt", "a");
    await git(target, "push", "--quiet", "origin", "HEAD:refs/heads/feat");
    await git(main, "fetch", "--quiet");
    expect(await git(main, "rev-parse", "refs/remotes/origin/feat")).toBe(sha);
    const isRedundant = (defaultRef: string): Promise<boolean> => repo.isRescueRedundant(main, sha, defaultRef);
    expect(await isRedundant(TRUNK)).toBe(false);
    expect(await isRedundant("refs/remotes/origin/feat")).toBe(true);
    await git(main, "tag", "keep", sha);
    expect(await isRedundant(TRUNK)).toBe(true);
    // 出错、没有结果与不合法的主干一律保留
    for (const ref of ["refs/remotes/origin/none", "--remotes", "HEAD"]) expect(await isRedundant(ref), ref).toBe(false);
    expect(await repo.isRescueRedundant(main, sha, TRUNK, Date.now() - 1)).toBe(false);
    await git(main, "tag", "-d", "keep");
    await git(main, "branch", "keep", sha);
    expect(await isRedundant(TRUNK)).toBe(true);
  });

  it("R406 deleteRescueRef 只删除旧值相符的 rescue ref", async () => {
    const first = await head(main);
    const second = await fixture.commit(main, "a.txt", "a");
    const ref = `refs/polydesk/rescue/work2/${STAMP}`;
    await repo.writeRescueRef(main, "work2", STAMP, first);
    expect(messageOf(await repo.deleteRescueRef(main, "refs/heads/main", second))).toContain("只能删除 refs/polydesk/rescue/ 下的 ref");
    // 空串与全 0 在 git 中表示不核对旧值
    for (const sha of [second, "", "0".repeat(40)]) expect((await repo.deleteRescueRef(main, ref, sha)).ok, sha).toBe(false);
    expect((await repo.deleteRescueRef(main, ref, first, undefined, Date.now() - 1)).ok).toBe(false);
    expect((await repo.createBranch(main, "late", first, Date.now() - 1)).ok).toBe(false);
    expect(await git(main, "for-each-ref", "--format=%(refname)", "refs/polydesk/", "refs/heads/")).toBe(`refs/heads/main\n${ref}`);
    expect(await repo.deleteRescueRef(main, ref, first)).toEqual({ ok: true });
    expect(valueOf(await repo.listRescueRefs(main))).toEqual([]);
  });

  it("R406 deleteRescueRef 遇到指向分支的符号引用：只删它本身，旧值不符时都保留", async () => {
    const sha = await head(main);
    const ref = `refs/polydesk/rescue/work2/${STAMP}`;
    await git(main, "branch", "feat", sha);
    await git(main, "symbolic-ref", ref, "refs/heads/feat");
    const refs = (): Promise<string> => git(main, "for-each-ref", "--format=%(refname)", "refs/polydesk/", "refs/heads/feat");
    expect((await repo.deleteRescueRef(main, ref, "1".repeat(40))).ok).toBe(false);
    expect(await refs()).toBe(`refs/heads/feat\n${ref}`);
    expect(await repo.deleteRescueRef(main, ref, sha)).toEqual({ ok: true });
    expect(await refs()).toBe("refs/heads/feat");
  });
});

// ---- 改动之前的最后一次检查 ----

describe("beforeStart", () => {
  it("K-26 removeWorktree 等主仓锁期间新增被忽略的文件：beforeStart 在取得锁之后才执行，没有执行 worktree remove", async () => {
    const target = await addDesk();
    const release = await holdRepoLock();
    let checks = 0;
    const beforeStart: BeforeStart = async () => {
      checks += 1;
      const { files } = valueOf(await repo.listIgnored(target));
      return files.length === 0 ? { ok: true } : { ok: false, message: `删除前出现没有备份的内容：${files.join("、")}` };
    };
    const removing = repo.removeWorktree(main, target, beforeStart);
    await writeFile(path.join(target, ".env.local"), "secret");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(checks).toBe(0);
    release();
    expect(await removing).toEqual({ ok: false, message: "删除前出现没有备份的内容：.env.local" });
    expect(checks).toBe(1);
    expect(await readFile(path.join(target, ".env.local"), "utf8")).toBe("secret");
    expect(await registeredPaths()).toEqual([main, target]);

    await rm(path.join(target, ".env.local"));
    expect(await repo.removeWorktree(main, target, beforeStart)).toEqual({ ok: true });
    expect(existsSync(target)).toBe(false);
  });

  it("K-26 switchDetach 与 switchCreate 的 beforeStart 没有通过：HEAD 与分支不变，message 不含「切换中断」，也没有再执行 status", async () => {
    const target = await addDesk();
    const before = await fixture.commit(target, "a.txt", "a");
    await writeFile(path.join(target, "a.txt"), "uncommitted");
    const commands: string[] = [];
    const inner = createGitRunner({ env: fixture.env });
    const runner: GitRunner = {
      run: (args, options) => {
        commands.push(args[0]);
        return inner.run(args, options);
      },
      version: () => inner.version(),
    };
    const recorded = createGitRepo({ runner, repoLocks });
    const refuse: BeforeStart = async () => ({ ok: false, message: "切换前出现了新提交，已停止" });
    const explode: BeforeStart = () => Promise.reject(new Error("boom"));
    for (const [beforeStart, message] of [[refuse, "切换前出现了新提交，已停止"], [explode, "启动前的检查出错：boom"]] as const) {
      expect(await recorded.switchDetach(target, TRUNK, beforeStart)).toEqual({ ok: false, message });
      expect(await recorded.switchCreate(target, "feat/a", before, beforeStart)).toEqual({ ok: false, message });
    }
    expect(commands).not.toContain("status");
    expect(await head(target)).toBe(before);
    expect(await git(target, "branch", "--show-current")).toBe("");
    expect(await git(main, "for-each-ref", "refs/heads/feat")).toBe("");
    expect(await readFile(path.join(target, "a.txt"), "utf8")).toBe("uncommitted");
  });

  it("K-26 switchDetach 通过检查后超时被终止：message 仍含「git restore .」", async () => {
    const target = await addDesk();
    const before = await head(target);
    await commitTrunk("a.txt", "a");
    await commitTrunk("b.slow", "b");
    await git(main, "config", "filter.slow.smudge", "sleep 60; cat");
    await writeFile(path.join(main, ".git/info/attributes"), "*.slow filter=slow\n");
    const impatient = createGitRepo({ runner: createGitRunner({ env: fixture.env, timeouts: { mutate: 1000 } }), repoLocks });
    const message = messageOf(await impatient.switchDetach(target, TRUNK, async () => ({ ok: true })));
    expect(message).toMatch(/^git switch 超时。切换中断，部分受跟踪文件可能缺失/);
    expect(message).toContain("git restore .");
    expect(await head(target)).toBe(before);
    expect((await inspect(target)).dirtyFiles).toBeGreaterThan(0);
  });

  it("K-26 deleteRescueRef 的 beforeStart 没有通过：ref 仍在", async () => {
    const sha = await head(main);
    await repo.writeRescueRef(main, "work2", STAMP, sha);
    const [{ ref }] = valueOf(await repo.listRescueRefs(main));
    expect(await repo.deleteRescueRef(main, ref, sha, async () => ({ ok: false, message: "已不再冗余，保留" }))).toEqual({
      ok: false, message: "已不再冗余，保留",
    });
    expect(valueOf(await repo.listRescueRefs(main))).toHaveLength(1);
    expect(await repo.deleteRescueRef(main, ref, sha, async () => ({ ok: true }))).toEqual({ ok: true });
  });
});
