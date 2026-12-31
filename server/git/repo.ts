// 单仓 Git 原语：只回答一个仓的状态、执行单条改动，不认识书桌池。
// 查询失败、超时、截断或没有读全时一律返回 ok: false，不得当作「没有」或「干净」。
// 改动登记、分支的命令在主仓锁内执行；beforeStart 也在锁内执行，其中不得调用会取同一把锁的函数，否则死锁。
import type { Stats } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { realpathLoose } from "../paths";
import type {
  BeforeStart, BranchHolder, BranchRef, Checked, Done, GitCommandClass, GitOperation, GitRepo, GitResult, GitRunner, KeyedQueue, MountState,
  RepoInspection, Switched, WorktreeEntry,
} from "../types";
import { selectRemote } from "./fetch";

const RESCUE_PREFIX = "refs/polydesk/rescue/";
const STATUS_ARGS = ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--ignore-submodules=none"];
/** git restore 会丢弃未提交的改动，所以必须写明。 */
const INTERRUPTED_SWITCH_HINT =
  "切换中断，部分受跟踪文件可能缺失（常见于部分克隆且离线）；已提交的代码不受影响，联网后在该仓库执行 git restore .（会丢弃该仓库未提交的改动，执行前请先确认）";
/** 目录只读等原因使部分文件没有写入或删除时，git switch 只在 stderr 说明，HEAD 照常移动，退出码仍为 0（Git 2.43.0 实测）。 */
const UNWRITTEN_FILE = /^(error|warning): unable to .*$/m;

/** 顺序即 rev-parse 的参数顺序。sequencer 属于 cherry-pick 还是 revert 要看其中的 todo。 */
const OPERATION_PATHS: ReadonlyArray<readonly [name: string, operation: GitOperation | null]> = [
  ["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"], ["BISECT_LOG", "bisect"], ["sequencer", null],
];

const DONE: Done = { ok: true };
const pass = <T>(value: T): Checked<T> => ({ ok: true, value });
const fail = (message: string): { ok: false; message: string } => ({ ok: false, message });

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? String(error);
/** 只有这两种错误说明路径不存在，其余（如无权限）是查询失败。 */
const isMissing = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(errorCode(error));
/** 同名或互为上下级：git 不能同时有 feat 与 feat/a。 */
const isNameConflict = (branch: string, name: string): boolean =>
  branch === name || branch.startsWith(`${name}/`) || name.startsWith(`${branch}/`);
const chomp = (text: string): string => text.replace(/\n$/, "");

/** 路径不存在时 value 为 null。 */
async function probePath<T>(target: string, read: (target: string) => Promise<T>): Promise<Checked<T | null>> {
  try {
    return pass(await read(target));
  } catch (error) {
    return isMissing(error) ? pass(null) : fail(`无法读取 ${target}：${errorCode(error)}`);
  }
}

/** 名称不是 UTF-8 时，解码后的路径含 U+FFFD，用它访问文件系统只会得到 ENOENT，会被误当作不存在。 */
function checkGitPath(...targets: string[]): Done {
  const unreadable = targets.filter((target) => target.includes("\uFFFD"));
  if (unreadable.length === 0) return DONE;
  return fail(`无法访问 ${unreadable.join("、")}：名称不是 UTF-8 编码（或含 U+FFFD 字符），请改名或移走后重试`);
}

/** update-ref 把空串与全 0 当作「不核对旧值」或「删除」，退出码仍为 0。 */
const isObjectName = (sha: string): boolean => /^[0-9a-f]{40,64}$/.test(sha) && !/^0+$/.test(sha);

function parseWorktrees(stdout: string): Checked<WorktreeEntry[]> {
  const entries: WorktreeEntry[] = [];
  for (const record of stdout.split("\0\0").filter(Boolean)) {
    const fields = record.split("\0").map((field) => /^(\S+)(?: (.*))?$/s.exec(field));
    const read = (name: string): string | null => {
      const field = fields.find((item) => item?.[1] === name);
      return field ? (field[2] ?? "") : null;
    };
    const target = read("worktree");
    if (!target) return fail("无法解析 git worktree list 的输出");
    const head = read("HEAD");
    entries.push({ path: target, head: head === null || /^0*$/.test(head) ? null : head, branch: read("branch"), locked: read("locked") });
  }
  // 主仓自己总在列表中
  return entries.length === 0 ? fail("无法解析 git worktree list 的输出") : pass(entries);
}

type StatusSummary = Pick<RepoInspection, "headSha" | "branch" | "dirtyFiles" | "upstream" | "ahead" | "behind">;

function parseStatus(stdout: string): Checked<StatusSummary> {
  const lines = stdout.split("\n").filter(Boolean);
  const header = (name: string): string | undefined => {
    const prefix = `# ${name} `;
    return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length);
  };
  const headSha = header("branch.oid");
  const head = header("branch.head");
  if (headSha === "(initial)") return fail("当前分支还没有任何提交");
  if (headSha === undefined || head === undefined) return fail("无法解析 git status 的输出");
  const branch = head === "(detached)" ? null : head;
  const summary: StatusSummary = {
    headSha, branch, dirtyFiles: lines.filter((line) => !line.startsWith("#")).length, upstream: null, ahead: 0, behind: 0,
  };
  if (branch === null) return pass(summary);
  if (header("branch.upstream") === undefined) return pass({ ...summary, upstream: "none" });
  const counts = header("branch.ab");
  if (counts === undefined) return pass({ ...summary, upstream: "gone" });
  const parsed = /^\+(\d+) -(\d+)$/.exec(counts);
  if (!parsed) return fail("无法解析 git status 的输出");
  return pass({ ...summary, upstream: "tracking", ahead: Number(parsed[1]), behind: Number(parsed[2]) });
}

/** 时间戳转成 ISO 字符串；不是插件写的格式时为空串。 */
function stampToIso(stamp: string): string {
  const parts = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z$/.exec(stamp);
  if (!parts) return "";
  const [, year, month, day, hour, minute, second, ms] = parts;
  return `${year}-${month}-${day}T${hour}:${minute}:${second}.${ms}Z`;
}

/** 进程已结束，或属于其他用户（不是本插件启动的）。 */
const UNREADABLE_PROCESS = ["ENOENT", "ESRCH", "EACCES", "EPERM"];

/** 该进程正在执行的 git worktree 命令要操作的绝对路径；不是这类命令，或进程已经结束时为空。 */
async function readWorktreeTargets(pid: string): Promise<string[]> {
  const text = await readFile(`/proc/${pid}/cmdline`, "utf8").catch((error: unknown) => {
    if (UNREADABLE_PROCESS.includes(errorCode(error))) return "";
    throw error;
  });
  const args = text.split("\0");
  const command = args.indexOf("worktree"); // 它之前是 -C 与 -c，不是要操作的路径
  if (path.basename(args[0]) !== "git" || command < 0) return [];
  return args.slice(command + 1).filter((arg) => path.isAbsolute(arg));
}

/** 正在执行的 git worktree 命令，要操作的每个路径各一项。只有 Linux 提供 /proc，其他系统一律为空（OVERVIEW.md 已写明）。 */
async function scanWorktreeProcesses(): Promise<Checked<Array<{ pid: string; path: string }> | null>> {
  if (process.platform !== "linux") return pass(null);
  return probePath("/proc", async (root) => {
    const found: Array<{ pid: string; path: string }> = [];
    // 逐个读取：进程可能很多，同时打开会用尽文件句柄
    for (const pid of (await readdir(root)).filter((name) => /^\d+$/.test(name))) {
      for (const target of await readWorktreeTargets(pid)) found.push({ pid, path: target });
    }
    return found;
  });
}

/** 登记目录中只此一份的未提交改动，由 --autostash 留下。 */
const AUTOSTASH_FILES = ["rebase-merge/autostash", "rebase-apply/autostash", "MERGE_AUTOSTASH"];

const BRANCH_PREFIX = "refs/heads/";
/** 登记目录中写明正在操作哪个分支的文件，以及怎样从内容中取出 ref。rebase 从 detached HEAD 开始时 head-name 不是 ref。 */
const HOLDER_FILES: ReadonlyArray<readonly [file: string, refsOf: (text: string) => string[]]> = [
  ["rebase-merge/head-name", (text) => [chomp(text)]],
  ["rebase-apply/head-name", (text) => [chomp(text)]],
  // 带 --update-refs 的 rebase 结束时一并更新的下层分支；每 3 行一组：ref、原来的 sha、新的 sha
  ["rebase-merge/update-refs", (text) => text.split("\n").filter((_, index) => index % 3 === 0)],
  ["BISECT_START", (text) => [`${BRANCH_PREFIX}${chomp(text)}`]], // 短名；从 detached HEAD 开始时是 sha，不会与分支同名
];

interface MountLocation<T> { stats: Stats | null; matches: T[] }

/** 书桌子仓路径的现状，以及 entries 中指向它的各项（登记或进程参数）。 */
async function locate<T extends { path: string }>(deskRepo: string, entries: readonly T[]): Promise<Checked<MountLocation<T>>> {
  const stats = await probePath(deskRepo, (target) => lstat(target));
  if (!stats.ok) return stats;
  const real = await realpathLoose(deskRepo);
  if (!real.ok) return real;
  const matched = await Promise.all(entries.map(async (entry) => {
    if (path.resolve(entry.path) === path.resolve(deskRepo)) return true;
    // 其他书桌的登记解析失败时只按原文比较，不影响本书桌
    const entryReal = await realpathLoose(entry.path);
    return entryReal.ok && entryReal.value === real.value;
  }));
  return pass({ stats: stats.value, matches: entries.filter((_, index) => matched[index]) });
}

const duplicated = (deskRepo: string): string => `主工作区的仓库中有多条指向 ${deskRepo} 的 worktree 记录，请手动处理`;
const notDirectory = (deskRepo: string): string => `${deskRepo} 不是目录`;

export function createGitRepo({ runner, repoLocks }: { runner: GitRunner; repoLocks: KeyedQueue }): GitRepo {
  let scanning: ReturnType<typeof scanWorktreeProcesses> | null = null;

  /**
   * 没有旧的 git worktree 命令仍在操作该路径。daemon 退出后，它启动的 git 会继续运行；其中的 worktree add 失败时
   * 按路径删除目录与登记，不论登记与目录此时是什么状态，即使那里已经是重新挂载的书桌。
   * 扫描较慢，同时进行的检查共用一次：要找的是以前留下的进程，不会在扫描期间新增。
   */
  async function confirmNoWorktreeProcess(deskRepo: string): Promise<Done> {
    scanning ??= scanWorktreeProcesses().finally(() => { scanning = null; });
    const running = await scanning;
    if (!running.ok) return running;
    if (!running.value?.length) return DONE;
    const located = await locate(deskRepo, running.value);
    if (!located.ok) return located;
    for (const { pid, path: target } of located.value.matches) {
      // 扫描读到之后可能已经结束，例如当前 job 自己刚执行完的 worktree add，所以再读一次
      const targets = await probePath("/proc", () => readWorktreeTargets(pid));
      if (!targets.ok) return targets;
      if (targets.value?.includes(target)) return fail(`git worktree 命令仍在执行（进程 ${pid}），它失败时会删除 ${deskRepo}，请等它结束后重试`);
    }
    return DONE;
  }

  async function read(cwd: string, args: readonly string[], deadline?: number): Promise<Checked<string>> {
    const result = await runner.run(args, { cwd, class: "query", deadline });
    return result.ok ? pass(result.stdout) : fail(result.message);
  }

  /** 用退出码 0 与 1 回答是与否的查询。 */
  async function test(cwd: string, args: readonly string[]): Promise<Checked<boolean>> {
    const result = await runner.run(args, { cwd, class: "query", okExitCodes: [1] });
    return result.ok ? pass(result.code === 0) : fail(result.message);
  }

  async function change(
    cwd: string,
    args: readonly string[],
    options: { class?: GitCommandClass; beforeStart?: BeforeStart; deadline?: number } = {},
  ): Promise<Done> {
    const result = await runner.run(args, { class: "mutate", ...options, cwd });
    return result.ok ? DONE : fail(result.message);
  }

  /** 打不开的目录不会出现在输出中，退出码仍是 0，只在 stderr 给出警告。 */
  async function readStatus(repoPath: string, args: readonly string[], deadline?: number): Promise<Checked<string>> {
    const result = await runner.run(args, { cwd: repoPath, class: "query", deadline });
    if (!result.ok) return fail(result.message);
    const warning = /^.*could not open directory.*$/m.exec(result.stderr);
    return warning ? fail(`git status 读取不完整：${warning[0]}`) : pass(result.stdout);
  }

  /** 损坏或读不到的 ref 不会出现在输出中，退出码仍是 0，只在 stderr 给出警告。 */
  async function readRefs(repoPath: string, format: string, prefixes: readonly string[], deadline?: number): Promise<Checked<string[]>> {
    const result = await runner.run(["for-each-ref", `--format=${format}`, ...prefixes], { cwd: repoPath, class: "query", deadline });
    if (!result.ok) return fail(result.message);
    const warning = /^.*ignoring broken ref.*$/m.exec(result.stderr);
    return warning ? fail(`git for-each-ref 读取不完整：${warning[0]}`) : pass(result.stdout.split("\n").filter(Boolean));
  }

  /** 末尾的 -- 不能省：仓中有名为 HEAD 的文件时，git 会报参数有歧义。 */
  async function countCommits(repoPath: string, revs: readonly string[], deadline?: number): Promise<Checked<number>> {
    const output = await read(repoPath, ["rev-list", "--count", ...revs, "--"], deadline);
    if (!output.ok) return output;
    const text = output.value.trim();
    return /^\d+$/.test(text) ? pass(Number(text)) : fail("无法解析 git rev-list 的输出");
  }

  async function commonDir(repoPath: string, deadline?: number): Promise<Checked<string>> {
    const output = await read(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"], deadline);
    if (!output.ok) return output;
    const target = chomp(output.value);
    const accessible = checkGitPath(target);
    if (!accessible.ok) return accessible;
    try {
      return pass(await realpath(target));
    } catch (error) {
      return fail(`无法解析路径 ${target}：${errorCode(error)}`);
    }
  }

  async function withRepoLock<T extends Done>(repoPath: string, task: () => Promise<T>): Promise<T | { ok: false; message: string }> {
    const key = await commonDir(repoPath);
    return key.ok ? repoLocks.run(key.value, task) : key;
  }

  /**
   * 该目录不是完整的仓库时 value 为原因，完整时为 null。
   * 超时、git 无法启动等没有得到回答的是 ok: false，不能说明仓库有问题。
   */
  async function findBrokenToplevel(repoPath: string, deadline?: number): Promise<Checked<string | null>> {
    const broken = (reason: string): Checked<string> => pass(`${repoPath} 不是完整的 Git 仓库：${reason}`);
    const result = await runner.run(["rev-parse", "--show-toplevel"], { cwd: repoPath, class: "query", deadline });
    if (result.code === null || result.truncated) return fail(`暂时无法检查 ${repoPath}：${result.message}`);
    if (!result.ok) return broken(result.message);
    const toplevel = chomp(result.stdout);
    try {
      if (path.resolve(toplevel) === (await realpath(repoPath))) return pass(null);
    } catch (error) {
      return broken(errorCode(error));
    }
    return broken(`git 识别到的根目录是 ${toplevel}`);
  }

  async function checkToplevel(repoPath: string, deadline?: number): Promise<Done> {
    const broken = await findBrokenToplevel(repoPath, deadline);
    if (!broken.ok) return broken;
    return broken.value === null ? DONE : fail(broken.value);
  }

  async function resolveCommit(repoPath: string, rev: string, deadline?: number): Promise<Checked<string | null>> {
    if (rev.startsWith("-")) return pass(null);
    const result = await runner.run(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], {
      cwd: repoPath, class: "query", deadline, okExitCodes: [1],
    });
    if (!result.ok) return fail(result.message);
    if (result.code === 0) return pass(chomp(result.stdout));
    // 对象存在却读不出来（无权限、空文件）时退出码同样是 1，但会报 error；当作不是提交，调用方就不会保管它
    return /^error:/m.test(result.stderr) ? fail(`无法读取提交 ${rev}：${result.stderr.trim().split("\n")[0]}`) : pass(null);
  }

  async function probeDefaultRef(mainRepo: string): Promise<string | null> {
    const target = await read(mainRepo, ["for-each-ref", "--format=%(symref)", "refs/remotes/origin/HEAD"]);
    // 查询失败时不往下猜，返回 null 由用户选择
    if (!target.ok) return null;
    const symref = chomp(target.value);
    const candidates = ["refs/remotes/origin/main", "refs/remotes/origin/master"];
    if (symref.startsWith("refs/remotes/origin/")) candidates.unshift(symref);
    for (const ref of candidates) {
      const commit = await resolveCommit(mainRepo, ref);
      if (!commit.ok) return null;
      if (commit.value !== null) return ref;
    }
    return null;
  }

  async function listCandidateRefs(mainRepo: string): Promise<Checked<string[]>> {
    const output = await read(mainRepo, ["for-each-ref", "--format=%(refname)", "refs/remotes/", "refs/heads/"]);
    if (!output.ok) return output;
    return pass(output.value.split("\n").filter((ref) => ref !== "" && !/^refs\/remotes\/.*\/HEAD$/.test(ref)));
  }

  async function validateDefaultRef(mainRepo: string, ref: string): Promise<Done> {
    if (!/^refs\/(heads|remotes)\//.test(ref)) return fail(`基准分支必须是 refs/heads/ 或 refs/remotes/ 开头的完整 ref：${ref}`);
    const exists = await test(mainRepo, ["show-ref", "--verify", "--quiet", ref]);
    if (!exists.ok) return exists;
    if (!exists.value) return fail(`该仓库中不存在 ${ref}`);
    const commit = await resolveCommit(mainRepo, ref);
    if (!commit.ok) return commit;
    return commit.value === null ? fail(`${ref} 不能解析为提交`) : DONE;
  }

  async function hasInitializedSubmodule(repoPath: string, deadline?: number): Promise<Checked<boolean>> {
    const output = await read(repoPath, ["rev-parse", "--path-format=absolute", "--git-path", "modules"], deadline);
    if (!output.ok) return output;
    const modulesDir = chomp(output.value);
    const accessible = checkGitPath(modulesDir);
    if (!accessible.ok) return accessible;
    const modules = await probePath(modulesDir, (target) => readdir(target));
    if (!modules.ok) return modules;
    if (modules.value?.length) return pass(true);

    const files = await read(repoPath, ["ls-files", "-s", "-z"], deadline);
    if (!files.ok) return files;
    for (const entry of files.value.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const relativePath = entry.slice(entry.indexOf("\t") + 1);
      const reachable = checkGitPath(relativePath);
      if (!reachable.ok) return reachable;
      const names = await probePath(path.join(repoPath, relativePath), (target) => readdir(target));
      if (!names.ok) return names;
      if (names.value?.includes(".git")) return pass(true);
      if (names.value?.length) {
        return fail(`${relativePath} 是未初始化的 submodule 目录，但里面有文件：git 不会列出它们，有这类文件的工作区不能删除，请先移走这些文件`);
      }
    }
    return pass(false);
  }

  /** NUL 不能作为进程参数传入，而 git 拒绝全部控制字符，所以直接判为不合法。 */
  async function isRefName(ref: string): Promise<Checked<boolean>> {
    return ref.includes("\0") ? pass(false) : test(os.tmpdir(), ["check-ref-format", ref]);
  }

  async function checkBranchName(name: string): Promise<Done> {
    const invalid = fail(`分支名「${name}」不合法`);
    // 不用 check-ref-format --branch：它会展开 @{-1}
    if (name.startsWith("-") || name === "HEAD" || name === "@") return invalid;
    const valid = await isRefName(`refs/heads/${name}`);
    if (!valid.ok) return valid;
    return valid.value ? DONE : invalid;
  }

  const checkDeskNameAsRef = (name: string): Promise<Checked<boolean>> => isRefName(`${RESCUE_PREFIX}${name}/x`);

  async function findBranchConflict(mainRepo: string, name: string): Promise<Checked<string | null>> {
    const refs = await readRefs(mainRepo, "%(refname)", ["refs/heads/"]);
    if (!refs.ok) return refs;
    const branches = refs.value.map((ref) => ref.slice("refs/heads/".length));
    return pass(branches.find((branch) => isNameConflict(branch, name)) ?? null);
  }

  async function findRemoteBranchConflict(mainRepo: string, defaultRef: string, name: string): Promise<Checked<string | null>> {
    if (defaultRef.startsWith("refs/heads/")) return pass(null);
    const listed = await read(mainRepo, ["remote"]);
    if (!listed.ok) return listed;
    const selected = selectRemote(listed.value.split("\n").filter(Boolean), defaultRef);
    // 此时 fetch 已因同一原因失败，用户确认过改用本机的记录；分不清属于哪个远端，不能因此拦下
    if (!selected.ok) return pass(null);
    const prefix = `refs/remotes/${selected.remote}/`;
    const refs = await readRefs(mainRepo, "%(refname)", [prefix]);
    if (!refs.ok) return refs;
    // <remote>/HEAD 指向默认分支，不是分支
    const found = refs.value.map((ref) => ref.slice(prefix.length)).find((branch) => branch !== "HEAD" && isNameConflict(branch, name));
    return pass(found === undefined ? null : `${selected.remote}/${found}`);
  }

  /** 各 worktree 的登记目录与工作区根目录，不含主仓自己。读不到的不略过，由调用方决定。 */
  async function readRegistrations(common: string): Promise<Checked<Array<{ directory: string; path: Checked<string> }>>> {
    const root = path.join(common, "worktrees");
    const ids = await probePath(root, (target) => readdir(target));
    if (!ids.ok) return ids;
    return pass(await Promise.all((ids.value ?? []).map(async (id) => {
      const directory = path.join(root, id);
      const gitdir = await probePath(path.join(directory, "gitdir"), (target) => readFile(target, "utf8"));
      if (!gitdir.ok) return { directory, path: gitdir };
      if (gitdir.value === null) return { directory, path: fail(`${directory} 中没有 gitdir 文件`) };
      return { directory, path: pass(path.dirname(path.resolve(directory, chomp(gitdir.value)))) };
    })));
  }

  async function listBranchHolders(mainRepo: string, deadline?: number): Promise<Checked<BranchHolder[]>> {
    const [entries, common] = await Promise.all([listWorktrees(mainRepo, deadline), commonDir(mainRepo, deadline)]);
    if (!entries.ok) return entries;
    if (!common.ok) return common;
    const registrations = await readRegistrations(common.value);
    if (!registrations.ok) return registrations;
    const holders = entries.value.flatMap(({ branch, path: target }) => (branch === null ? [] : [{ ref: branch, path: target }]));
    // 列表的第一项是主仓自己，它的登记目录就是公共目录
    for (const { directory, path: target } of [{ directory: common.value, path: pass(entries.value[0].path) }, ...registrations.value]) {
      if (!target.ok) return target;
      for (const [file, refsOf] of HOLDER_FILES) {
        const text = await probePath(path.join(directory, file), (name) => readFile(name, "utf8"));
        if (!text.ok) return text;
        if (text.value !== null) holders.push(...refsOf(text.value).map((ref) => ({ ref, path: target.value })));
      }
    }
    return pass(holders.flatMap(({ ref, path: target }) =>
      (ref.startsWith(BRANCH_PREFIX) ? [{ branch: ref.slice(BRANCH_PREFIX.length), path: target }] : [])));
  }

  async function listBranchRefs(mainRepo: string, remote: string | null, deadline?: number): Promise<Checked<BranchRef[]>> {
    const remotePrefix = `refs/remotes/${remote}/`;
    const format = "%(refname)%00%(objectname)%00%(committerdate:unix)%00%(symref)";
    const refs = await readRefs(mainRepo, format, [BRANCH_PREFIX, ...(remote === null ? [] : [remotePrefix])], deadline);
    if (!refs.ok) return refs;
    const found = new Map<string, BranchRef>();
    for (const line of refs.value) {
      const [ref, sha, seconds, symref] = line.split("\0");
      // 符号引用指向别的分支，如 origin/HEAD；没有提交时间的不是提交，不能切换过去
      if (symref !== "" || seconds === "") continue;
      const isLocal = ref.startsWith(BRANCH_PREFIX);
      const name = ref.slice((isLocal ? BRANCH_PREFIX : remotePrefix).length);
      const committedAt = new Date(Number(seconds) * 1000).toISOString();
      const other = found.get(name);
      found.set(name, {
        ...other,
        name,
        ...(isLocal ? { localSha: sha } : { remoteSha: sha }),
        committedAt: other !== undefined && other.committedAt > committedAt ? other.committedAt : committedAt,
      });
    }
    return pass([...found.values()]);
  }

  async function countDivergence(repoPath: string, left: string, right: string, deadline?: number): Promise<Checked<{ ahead: number; behind: number }>> {
    const output = await read(repoPath, ["rev-list", "--left-right", "--count", `${left}...${right}`, "--"], deadline);
    if (!output.ok) return output;
    const counts = /^(\d+)\t(\d+)$/.exec(output.value.trim());
    return counts ? pass({ ahead: Number(counts[1]), behind: Number(counts[2]) }) : fail("无法解析 git rev-list 的输出");
  }

  async function fastForwardBranch(mainRepo: string, branch: string, from: string, to: string): Promise<Done> {
    // 空串与全 0 会让 update-ref 不核对旧值
    if (!isObjectName(from) || !isObjectName(to)) return fail(`不是完整的提交 sha：${from}、${to}`);
    // 主仓锁拦不住用户与 Agent 自己执行的 git，所以排到名额之后才查
    const beforeStart = async (): Promise<Done> => {
      const holders = await listBranchHolders(mainRepo);
      if (!holders.ok) return holders;
      const holder = holders.value.find((item) => item.branch === branch);
      return holder ? fail(`分支 ${branch} 正在 ${holder.path} 使用，没有更新它`) : { ok: true };
    };
    return withRepoLock(mainRepo, () => change(mainRepo, ["update-ref", `${BRANCH_PREFIX}${branch}`, to, from], { beforeStart }));
  }

  async function listWorktrees(mainRepo: string, deadline?: number): Promise<Checked<WorktreeEntry[]>> {
    const output = await read(mainRepo, ["worktree", "list", "--porcelain", "-z"], deadline);
    return output.ok ? parseWorktrees(output.value) : output;
  }

  /**
   * 登记目录中随登记一起删除、又没有别处可找回的内容，没有时为 null。
   * 工作区目录不在时，git worktree remove 不检查 submodule 与进行中的操作，全部删除，退出码仍为 0。
   */
  async function findStoredData(mainRepo: string, deskRepo: string, deadline?: number): Promise<Checked<string | null>> {
    const common = await commonDir(mainRepo, deadline);
    if (!common.ok) return common;
    const registrations = await readRegistrations(common.value);
    if (!registrations.ok) return registrations;
    // 其他书桌的登记读不到时不影响本书桌；本书桌的读不到时，下面会找不到匹配项
    const located = await locate(deskRepo, registrations.value.flatMap(({ directory, path: target }) =>
      (target.ok ? [{ directory, path: target.value }] : [])));
    if (!located.ok) return located;
    if (located.value.matches.length === 0) return fail(`在 ${path.join(common.value, "worktrees")} 中找不到 ${deskRepo} 的 worktree 记录目录`);
    for (const { directory } of located.value.matches) {
      const modulesDir = path.join(directory, "modules");
      const modules = await probePath(modulesDir, (target) => readdir(target));
      if (!modules.ok) return modules;
      if (modules.value?.length) return pass(`${modulesDir} 中有 submodule 的 Git 数据`);
      for (const file of AUTOSTASH_FILES) {
        const target = path.join(directory, file);
        const stats = await probePath(target, lstat);
        if (!stats.ok) return stats;
        if (stats.value !== null) return pass(`${target} 是 autostash 保存的未提交改动`);
      }
    }
    return pass(null);
  }

  async function classifyMount(deskRepo: string, entries: WorktreeEntry[], deadline?: number): Promise<Checked<MountState>> {
    const idle = await confirmNoWorktreeProcess(deskRepo);
    if (!idle.ok) return idle;
    const located = await locate(deskRepo, entries);
    if (!located.ok) return located;
    const { stats, matches } = located.value;
    const unsupported = (message: string): Checked<MountState> => pass({ kind: "unsupported", message });
    if (matches.length > 1) return unsupported(duplicated(deskRepo));
    if (matches.length === 0) {
      if (stats === null) return pass({ kind: "missing", registeredHead: null, registered: false });
      return unsupported(`目录 ${deskRepo} 已存在，但主工作区的仓库中没有它的 worktree 记录，请移走该目录后重试`);
    }
    const [{ head: registeredHead, locked }] = matches;
    const interrupted = locked === "initializing";
    if (locked !== null && !interrupted) {
      return unsupported(`worktree 已被锁定（原因：${locked || "未写明"}），请执行 git worktree unlock 后重试`);
    }
    if (interrupted || stats === null) {
      const stored = await findStoredData(entries[0].path, deskRepo, deadline);
      if (!stored.ok) return stored;
      if (stored.value !== null) {
        return unsupported(`${stored.value}，会随 worktree 记录永久删除，请先把目录移回 ${deskRepo}；确认不需要时，在主工作区的仓库中自行执行 git worktree remove`);
      }
      return pass(interrupted ? { kind: "interrupted_add", registeredHead, dirExists: stats !== null } : { kind: "missing", registeredHead, registered: true });
    }
    if (!stats.isDirectory()) return unsupported(notDirectory(deskRepo));
    const broken = await findBrokenToplevel(deskRepo, deadline);
    if (!broken.ok) return broken;
    return broken.value === null ? pass({ kind: "ready" }) : unsupported(broken.value);
  }

  async function readOperations(repoPath: string, deadline?: number): Promise<Checked<GitOperation[]>> {
    const args = OPERATION_PATHS.flatMap(([name]) => ["--git-path", name]);
    const output = await read(repoPath, ["rev-parse", "--path-format=absolute", ...args], deadline);
    if (!output.ok) return output;
    const targets = chomp(output.value).split("\n");
    if (targets.length !== OPERATION_PATHS.length) return fail("无法解析 git rev-parse --git-path 的输出");
    const accessible = checkGitPath(...targets);
    if (!accessible.ok) return accessible;
    const found = new Set<GitOperation>();
    for (const [index, target] of targets.entries()) {
      const stats = await probePath(target, lstat);
      if (!stats.ok) return stats;
      if (stats.value !== null) found.add(OPERATION_PATHS[index][1] ?? (await sequencerOperation(target)));
    }
    return pass([...found]);
  }

  /** 读不到 todo 时仍算有进行中操作，只是名称取 cherry-pick。 */
  async function sequencerOperation(directory: string): Promise<GitOperation> {
    const todo = await readFile(path.join(directory, "todo"), "utf8").catch(() => "");
    return /^\s*(revert|r)\s/.test(todo) ? "revert" : "cherry-pick";
  }

  /** 相对主干落后的提交数。主干不能解析时为 null，主干失效由调用方另行检查。 */
  async function countBehind(repoPath: string, defaultRef: string, deadline?: number): Promise<Checked<number | null>> {
    const commit = await resolveCommit(repoPath, defaultRef, deadline);
    if (!commit.ok) return commit;
    return commit.value === null ? pass(null) : countCommits(repoPath, [defaultRef, "--not", "HEAD"], deadline);
  }

  /** 主干是本地分支且仓中没有远端分支时相对主干计算：这种仓无处可推，否则全部历史都算未推送。 */
  async function countUnpushed(repoPath: string, defaultRef: string, deadline?: number): Promise<Checked<number>> {
    const notOnRemote = ["HEAD", "--not", "--remotes"];
    if (!defaultRef.startsWith("refs/heads/")) return countCommits(repoPath, notOnRemote, deadline);
    const remoteRef = await read(repoPath, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes/"], deadline);
    if (!remoteRef.ok) return remoteRef;
    if (remoteRef.value !== "") return countCommits(repoPath, notOnRemote, deadline);
    const trunk = await resolveCommit(repoPath, defaultRef, deadline);
    if (!trunk.ok) return trunk;
    return countCommits(repoPath, trunk.value === null ? ["HEAD"] : ["HEAD", "--not", trunk.value], deadline);
  }

  async function inspect(repoPath: string, defaultRef: string, deadline?: number): Promise<Checked<RepoInspection>> {
    const toplevel = await checkToplevel(repoPath, deadline);
    if (!toplevel.ok) return toplevel;
    const [status, files, operations, detachedCommits, unpushedCommits, behindBase] = await Promise.all([
      readStatus(repoPath, STATUS_ARGS, deadline),
      read(repoPath, ["ls-files", "-v", "-z"], deadline),
      readOperations(repoPath, deadline),
      countCommits(repoPath, ["HEAD", "--not", "--branches", "--tags", "--remotes"], deadline),
      countUnpushed(repoPath, defaultRef, deadline),
      countBehind(repoPath, defaultRef, deadline),
    ]);
    if (!status.ok) return status;
    // 先解析：还没有任何提交时，这里的说明比 rev-list 的报错清楚
    const summary = parseStatus(status.value);
    if (!summary.ok) return summary;
    if (!files.ok) return files;
    if (!operations.ok) return operations;
    if (!detachedCommits.ok) return detachedCommits;
    if (!unpushedCommits.ok) return unpushedCommits;
    const isTracking = summary.value.upstream === "tracking";
    // 有 upstream 时它只用于显示，读不到不影响其余的检查
    if (!behindBase.ok && !isTracking) return behindBase;
    const base = behindBase.ok ? behindBase.value : null;
    return pass({
      ...summary.value,
      behind: isTracking ? summary.value.behind : (base ?? 0),
      ...(base === null ? {} : { behindBase: base }),
      detachedCommits: detachedCommits.value,
      unpushedCommits: unpushedCommits.value,
      operations: operations.value,
      // S 是 skip-worktree，小写字母是 assume-unchanged
      hiddenEntries: files.value.split("\0").filter((entry) => /^(S|[a-z]) /.test(entry)).map((entry) => entry.slice(2)),
    });
  }

  /** 含受跟踪文件的目录，含各级上级目录，不含仓的根目录。 */
  async function listTrackedDirs(repoPath: string, deadline?: number): Promise<Checked<string[]>> {
    const output = await read(repoPath, ["ls-files", "-z"], deadline);
    if (!output.ok) return output;
    const dirs = new Set<string>();
    for (const file of output.value.split("\0")) {
      for (let dir = path.posix.dirname(file); dir !== "." && !dirs.has(dir); dir = path.posix.dirname(dir)) dirs.add(dir);
    }
    const accessible = checkGitPath(...dirs);
    return accessible.ok ? pass([...dirs].sort()) : accessible;
  }

  async function listIgnored(repoPath: string, deadline?: number): Promise<Checked<{ files: string[]; dirs: string[] }>> {
    const output = await readStatus(repoPath, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching", "-z"], deadline);
    if (!output.ok) return output;
    const fields = output.value.split("\0");
    const ignored: string[] = [];
    for (let index = 0; index < fields.length; index += 1) {
      // 重命名与复制后面多一个原路径字段；工作区中的重命名写作「 R」。不跳过它，下一条忽略条目可能被漏掉
      if (/^.?[RC]/.test(fields[index])) index += 1;
      else if (fields[index].startsWith("!! ")) ignored.push(fields[index].slice(3));
    }
    const accessible = checkGitPath(...ignored);
    if (!accessible.ok) return accessible;
    return pass({
      files: ignored.filter((item) => !item.endsWith("/")),
      dirs: ignored.filter((item) => item.endsWith("/")).map((item) => item.slice(0, -1)),
    });
  }

  /** 用登记中的原文作参数：目录已不存在且总目录经过 symlink 时，git 无法把另一种写法对应到登记。 */
  async function changeRegistration(
    mainRepo: string,
    deskRepo: string,
    action: "unlock" | "remove",
    options: { class: GitCommandClass; beforeStart?: BeforeStart },
  ): Promise<Done> {
    return withRepoLock(mainRepo, async () => {
      const entries = await listWorktrees(mainRepo);
      if (!entries.ok) return entries;
      const located = await locate(deskRepo, entries.value);
      if (!located.ok) return located;
      const { stats, matches } = located.value;
      if (matches.length === 0) return fail(`主工作区的仓库中没有 ${deskRepo} 的 worktree 记录`);
      if (matches.length > 1) return fail(duplicated(deskRepo));
      // 路径本身是 symlink 时，按 realpath 找到的是别的书桌的登记
      if (stats?.isSymbolicLink()) return fail(notDirectory(deskRepo));
      return change(mainRepo, ["worktree", action, matches[0].path], options);
    });
  }

  /**
   * 切换的退出码为 0 之后，确认文件都已写入。只在 git 提示写不进去时才看工作区是否干净：
   * submodule 没有随之更新、换行符转换等也会显示为改动，不算切换失败。
   */
  async function checkWritten(deskRepo: string, stderr: string): Promise<Done> {
    const problem = UNWRITTEN_FILE.exec(stderr);
    if (!problem) return DONE;
    const status = await readStatus(deskRepo, STATUS_ARGS);
    const changes = status.ok ? status.value.split("\n").filter((line) => line !== "" && !line.startsWith("#")) : null;
    if (changes?.length === 0) return DONE;
    const leftover = changes?.some((line) => line.startsWith("? ")) ? "仍列为未跟踪的是切换前的提交中已有的文件，核对后可以删除。" : "";
    return fail(
      `部分文件没有更新，仍是切换前的内容，被列为未提交的改动，请不要提交（git 输出：${problem[0]}）。` +
      `请先处理无法写入的文件或目录，再在该仓库执行 git restore .（会丢弃该仓库未提交的改动，执行前请先确认）。${leftover}然后重试`,
    );
  }

  /** git 自己写出的切换结果，其余的是 hook 的输出。 */
  const SWITCH_REPORT = /^(Previous HEAD position was|HEAD is now at|Switched to branch) /;

  /** 切换的目标：detached 在某个 ref 的提交上，或在某个本地分支上。 */
  type SwitchTarget = { detachedAt: string } | { branch: string };

  /** headers 为 git status 中以 # 开头的行。 */
  async function isAtTarget(deskRepo: string, target: SwitchTarget, headers: readonly string[]): Promise<boolean> {
    if ("branch" in target) return headers.includes(`# branch.head ${target.branch}`);
    if (!headers.includes("# branch.head (detached)")) return false;
    const commit = await resolveCommit(deskRepo, target.detachedAt);
    return commit.ok && commit.value !== null && headers.includes(`# branch.oid ${commit.value}`);
  }

  /**
   * post-checkout hook 在切换之后才执行，它的失败会成为 git switch 的退出码 1（Git 2.43.0 实测）。
   * 再切换一次仍会失败，所以 HEAD 已在目标、又没有改动的算切换完成。不是这种情况时为 null。
   */
  async function hookErrorAfter({ code, stderr }: GitResult, deskRepo: string, target: SwitchTarget, status: string): Promise<string | null> {
    const lines = status.split("\n").filter((line) => line !== "");
    if (code !== 1 || !lines.every((line) => line.startsWith("#")) || !(await isAtTarget(deskRepo, target, lines))) return null;
    const output = stderr.split(/\r?\n/).filter((line) => !SWITCH_REPORT.test(line)).join("\n").trim();
    return output.slice(-500) || "没有输出";
  }

  /** 切换到已有的 target，args 为 git switch 的其余参数。 */
  async function switchTo(deskRepo: string, target: SwitchTarget, args: readonly string[], beforeStart?: BeforeStart): Promise<Checked<Switched>> {
    const outcome: Switched = { hookError: null };
    const switched = await runSwitch(deskRepo, ["switch", "--no-overwrite-ignore", ...args], beforeStart, async (result, status) => {
      outcome.hookError = await hookErrorAfter(result, deskRepo, target, status);
      return outcome.hookError !== null;
    });
    return switched.ok ? pass(outcome) : switched;
  }

  const switchDetach = (deskRepo: string, ref: string, beforeStart?: BeforeStart): Promise<Checked<Switched>> =>
    switchTo(deskRepo, { detachedAt: ref }, ["--detach", ref], beforeStart);

  /** --no-guess：本地没有该分支时失败，不由 git 自己从远端建立。 */
  const switchBranch = (deskRepo: string, branch: string, beforeStart?: BeforeStart): Promise<Checked<Switched>> =>
    switchTo(deskRepo, { branch }, ["--no-guess", branch], beforeStart);

  const switchTrack = (deskRepo: string, branch: string, remote: string, beforeStart?: BeforeStart): Promise<Checked<Switched>> =>
    withRepoLock(deskRepo, async () => {
      // 分两步：switch -c 遇到不能跟踪的远端分支时，文件已经更新之后才失败
      const created = await change(deskRepo, ["branch", "--track", branch, `refs/remotes/${remote}/${branch}`], { beforeStart });
      if (!created.ok) return created;
      const switched = await switchBranch(deskRepo, branch, beforeStart);
      return switched.ok ? switched : fail(`${switched.message}。本地分支 ${branch} 已经建立`);
    });

  /** isDone 判断命令虽然失败，切换是不是已经完成；status 为失败之后的状态。 */
  async function runSwitch(
    deskRepo: string,
    args: readonly string[],
    beforeStart?: BeforeStart,
    isDone?: (result: GitResult, status: string) => Promise<boolean>,
  ): Promise<Done> {
    // 不能用 code 为 null 判断检查没有通过：超时或被信号终止时也是 null，而那时工作区可能不完整
    const gate = { passed: beforeStart === undefined };
    const guarded = beforeStart && (async (): Promise<Done> => {
      const checked = await beforeStart();
      gate.passed = checked.ok;
      return checked;
    });
    const result = await runner.run(args, { cwd: deskRepo, class: "mutate", beforeStart: guarded });
    if (result.ok) return checkWritten(deskRepo, result.stderr);
    // Aborting 表示 git 在改动工作区之前就拒绝了：文件都在，提示 git restore 反而会让用户丢掉未提交的改动
    if (!gate.passed || /^Aborting$/m.test(result.stderr)) return fail(result.message);
    const status = await readStatus(deskRepo, STATUS_ARGS);
    if (status.ok && (await isDone?.(result, status.value))) return DONE;
    const isIntact = status.ok && status.value.split("\n").every((line) => line === "" || line.startsWith("#"));
    return fail(isIntact ? result.message : `${result.message}。${INTERRUPTED_SWITCH_HINT}`);
  }

  return {
    commonDir: (repoPath) => commonDir(repoPath),
    checkToplevel,
    probeDefaultRef,
    listCandidateRefs,
    validateDefaultRef,
    hasInitializedSubmodule,
    checkBranchName,
    checkDeskNameAsRef,
    findBranchConflict,
    findRemoteBranchConflict,
    listBranchHolders,
    listBranchRefs,
    countDivergence,
    listWorktrees,
    classifyMount,
    inspect,
    resolveCommit: (repoPath, rev) => resolveCommit(repoPath, rev),
    isAncestor: (repoPath, ancestor, descendant) => test(repoPath, ["merge-base", "--is-ancestor", ancestor, descendant]),
    isIgnored: (repoPath, relativePath) => test(repoPath, ["check-ignore", "-q", "--", relativePath]),
    listTrackedDirs,
    listIgnored,

    addWorktree: (mainRepo, deskRepo, defaultRef) =>
      withRepoLock(mainRepo, () => change(mainRepo, ["worktree", "add", "--detach", deskRepo, defaultRef])),
    unlockWorktree: (mainRepo, deskRepo) => changeRegistration(mainRepo, deskRepo, "unlock", { class: "mutate" }),
    removeWorktree: (mainRepo, deskRepo, beforeStart) => changeRegistration(mainRepo, deskRepo, "remove", { class: "remove", beforeStart }),
    switchDetach,
    switchExisting: (deskRepo, branch, beforeStart) => withRepoLock(deskRepo, () => switchBranch(deskRepo, branch, beforeStart)),
    switchTrack,
    fastForwardBranch,
    switchCreate: (deskRepo, branch, startSha, beforeStart) =>
      withRepoLock(deskRepo, () => runSwitch(deskRepo, ["switch", "--no-overwrite-ignore", "--no-track", "-c", branch, startSha], beforeStart)),

    async writeRescueRef(repoPath, desk, stamp, sha) {
      if (!isObjectName(sha)) return fail(`不是完整的提交 sha：${sha}`);
      // 最后的空串要求该 ref 此前不存在，不会覆盖已保管的提交
      return change(repoPath, ["update-ref", `${RESCUE_PREFIX}${desk}/${stamp}`, sha, ""]);
    },
    async listRescueRefs(mainRepo) {
      const refs = await readRefs(mainRepo, "%(refname)%00%(objectname)%00%(subject)", [RESCUE_PREFIX]);
      if (!refs.ok) return refs;
      return pass(refs.value.map((line) => {
        const [ref, sha, subject] = line.split("\0");
        const [stamp, ...desk] = ref.slice(RESCUE_PREFIX.length).split("/").reverse();
        return { ref, sha, desk: desk.reverse().join("/"), createdAt: stampToIso(stamp), subject };
      }));
    },
    async isRescueRedundant(mainRepo, sha, defaultRef, deadline) {
      if (!/^refs\/(heads|remotes)\//.test(defaultRef)) return false;
      // 不计入其他远端分支：远端删除分支后，fetch 会移除对应的 ref
      const count = await countCommits(mainRepo, [sha, "--not", "--branches", "--tags", defaultRef], deadline);
      return count.ok && count.value === 0;
    },
    async deleteRescueRef(mainRepo, ref, sha, beforeStart, deadline) {
      if (!ref.startsWith(RESCUE_PREFIX)) return fail(`只能删除 ${RESCUE_PREFIX} 下的 ref：${ref}`);
      if (!isObjectName(sha)) return fail(`不是完整的提交 sha：${sha}`);
      // 不加 --no-deref 时，指向分支的符号引用会让 git 删掉那个分支
      return change(mainRepo, ["update-ref", "-d", "--no-deref", ref, sha], { beforeStart, deadline });
    },
    createBranch: (mainRepo, name, sha, deadline) =>
      withRepoLock(mainRepo, () => change(mainRepo, ["branch", name, sha], { deadline })),
  };
}
