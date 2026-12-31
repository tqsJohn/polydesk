import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createGitFixture, type GitFixture } from "../../test/support/git-fixture";
import type { GitCommandClass, GitRunner } from "../types";
import { createGitRunner, createMaestroRunner, GIT_GLOBAL_ARGS, GitCommandNotAllowedError, MaestroCommandNotAllowedError } from "./run";

let dir: string;
const at = (name: string): string => path.join(dir, name);
const lines = async (name: string): Promise<string[]> =>
  existsSync(at(name)) ? (await readFile(at(name), "utf8")).split("\n").filter(Boolean) : [];
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/**
 * 用 sh 脚本代替 git。脚本开始时先把子命令记入 calls；$DIR 是本用例的临时目录，
 * $1、$2… 是去掉 -C <cwd> 与各组 -c 之后的参数。
 */
async function fakeGit(body: string): Promise<string> {
  const file = at("git");
  await writeFile(file, `#!/bin/sh\nDIR='${dir}'\nwhile [ "$1" = -C ] || [ "$1" = -c ]; do shift 2; done\necho "$1" >> "$DIR/calls"\n${body}\n`, { mode: 0o755 });
  return file;
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-run-")));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const STATUS = ["status", "--porcelain"];
const BRANCH = ["branch", "topic", "0123abc"];
const LONG_COMMANDS: Array<{ args: string[]; class: GitCommandClass }> = [
  { args: ["fetch", "origin"], class: "network" },
  { args: BRANCH, class: "mutate" },
  { args: ["worktree", "remove", "/desk"], class: "remove" },
];

describe("参数与环境变量", () => {
  it("R392 参数以数组传入，不经 shell，-C 指定目录", async () => {
    const file = at("git");
    await writeFile(file, `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done\n`, { mode: 0o755 });
    const name = `a;touch ${at("pwned")} $(touch ${at("pwned")}) \`touch ${at("pwned")}\` *`;
    const result = await createGitRunner({ gitPath: file }).run(["branch", name, "abc"], { cwd: dir, class: "mutate" });
    expect(result.stdout.trimEnd().split("\n")).toEqual(["-C", dir, ...GIT_GLOBAL_ARGS, "branch", name, "abc"]);
    expect(existsSync(at("pwned"))).toBe(false);
  });

  it("R404 破坏性命令与 --force 的各种写法都被拒绝，没有启动进程", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("exit 0") });
    const rejected = [
      ["worktree", "prune"], ["worktree", "move", "a", "b"], ["worktree", "repair"], ["worktree"],
      ["reset", "--hard"], ["clean", "-fd"], ["checkout", "main"], ["stash"], ["gc"], ["push"], [],
      ["-c", "alias.x=!sh", "x"],
      ["worktree", "remove", "--force", "/desk"], ["worktree", "remove", "-f", "/desk"], ["worktree", "add", "--force", "/desk", "main"],
      ["worktree", "remove", "-ff", "/desk"], ["worktree", "remove", "--forc", "/desk"], ["worktree", "remove", "--fo", "/desk"],
      ["fetch", "--force", "origin"], ["fetch", "-qf", "origin"], ["fetch", "--force=true"], ["status", "--force-x"],
      ["branch", "-D", "topic"], ["branch", "-M", "a", "b"], ["branch", "-D", "a"], ["branch", "topic"], ["branch", "topic", "-f"], ["branch", "--list"],
      ["switch", "--detach", "main"],
      ["switch", "--no-overwrite-ignore", "--discard-changes", "main"], ["switch", "--no-overwrite-ignore", "--disc", "main"],
      ["switch", "--no-overwrite-ignore", "--merge", "main"], ["switch", "--no-overwrite-ignore", "-m", "main"],
      ["switch", "--no-overwrite-ignore", "-qm", "main"], ["switch", "--no-overwrite-ignore", "--conflict=diff3", "main"],
      ["switch", "--no-overwrite-ignore", "-C", "topic", "main"], ["switch", "--no-overwrite-ignore", "-Ctopic", "main"],
      ["switch", "--no-overwrite-ignore", "--force-create", "topic", "main"],
      ["switch", "--no-overwrite-ignore", "--overwrite-ignore", "main"],
      ["switch", "--no-overwrite-ignore", "--ignore-other-worktrees", "main"], ["switch", "--no-overwrite-ignore", "--ignore-o", "main"],
      ["branch", "--track", "topic", "refs/heads/main"], ["branch", "--track", "topic", "origin/main"], ["branch", "--track", "topic"],
      ["branch", "--track", "-f", "refs/remotes/origin/topic"], ["branch", "--track", "a", "refs/remotes/origin/a", "b"],
      ["config", "user.name", "x"], ["config", "--unset", "user.name"], ["config", "--global", "--get", "user.name"],
      ["remote", "remove", "origin"], ["remote", "-v"],
    ];
    for (const args of rejected) {
      const error = await runner.run(args, { cwd: dir, class: "mutate" }).catch((reason: unknown) => reason);
      expect(error, args.join(" ")).toBeInstanceOf(GitCommandNotAllowedError);
      expect((error as Error).message).toContain(`git ${args.join(" ")}`);
    }
    expect(await lines("calls")).toEqual([]);
  });

  it("R404 首版用到的命令都不会被误拒", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("exit 0") });
    const allowed = [
      ["rev-parse", "--path-format=absolute", "--git-common-dir"], ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      ["for-each-ref", "--format=%(refname)", "refs/heads/"], ["show-ref", "--verify", "--quiet", "refs/heads/main"],
      ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--ignore-submodules=none"],
      ["ls-files", "-v", "-z"], ["rev-list", "--count", "HEAD", "--not", "--branches", "--tags", "--remotes"],
      ["merge-base", "--is-ancestor", "a", "b"], ["check-ref-format", "refs/heads/feat/x"],
      ["check-ignore", "-q", "--", "-foo.local"],
      ["config", "--get-all", "remote.origin.fetch"], ["config", "--get", "user.name"], ["remote"], ["--version"],
      ["fetch", "--prune", "--no-prune-tags", "--no-tags", "--no-recurse-submodules", "--refmap=", "origin", "+refs/heads/*:refs/remotes/origin/*", "^refs/heads/pr/*"],
      ["worktree", "list", "--porcelain", "-z"], ["worktree", "add", "--detach", "/desk", "refs/remotes/origin/main"],
      ["worktree", "unlock", "/desk"], ["worktree", "remove", "/desk"],
      ["switch", "--no-overwrite-ignore", "--detach", "refs/remotes/origin/main"],
      ["switch", "--no-overwrite-ignore", "--no-track", "-c", "feat/fix-Cm", "abc"],
      ["switch", "--no-overwrite-ignore", "--no-guess", "feat/a"], ["branch", "--track", "feat/a", "refs/remotes/origin/feat/a"],
      ["update-ref", "refs/polydesk/rescue/work2/x", "abc", ""], ["update-ref", "-d", "refs/polydesk/rescue/work2/x", "abc"],
      BRANCH,
    ];
    for (const args of allowed) {
      expect((await runner.run(args, { cwd: dir, class: "mutate" })).ok, args.join(" ")).toBe(true);
    }
    expect(await lines("calls")).toHaveLength(allowed.length);
  });

  it("R401 每一类命令都带 GIT_GLOBAL_ARGS 的 4 组 -c 参数", async () => {
    expect(GIT_GLOBAL_ARGS).toEqual([
      "-c", "submodule.recurse=false", "-c", "maintenance.auto=false",
      "-c", "gc.worktreePruneExpire=never", "-c", "status.showUntrackedFiles=all",
    ]);
    const file = at("git");
    await writeFile(file, `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done\n`, { mode: 0o755 });
    const runner = createGitRunner({ gitPath: file });
    for (const command of [{ args: STATUS, class: "query" as const }, ...LONG_COMMANDS]) {
      const result = await runner.run(command.args, { cwd: dir, class: command.class });
      const extra = /^(status|worktree remove) /.test(command.args.join(" "));
      expect(result.stdout.trimEnd().split("\n")).toEqual(["-C", dir, ...GIT_GLOBAL_ARGS, ...(extra ? ["-c", "core.ignorecase=false", "-c", "core.untrackedCache=false"] : []), ...command.args]);
    }
  });

  it("R401 只有 status 与 worktree list、remove、unlock 另带 core.ignorecase=false 与 core.untrackedCache=false", async () => {
    const file = at("git");
    await writeFile(file, `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done\n`, { mode: 0o755 });
    const runner = createGitRunner({ gitPath: file });
    const hasFlag = async (...args: string[]): Promise<boolean> =>
      (await runner.run(args, { cwd: dir, class: "query" })).stdout.includes("core.ignorecase=false\n-c\ncore.untrackedCache=false\n");
    for (const args of [["status"], ["worktree", "list"], ["worktree", "remove", "/desk"], ["worktree", "unlock", "/desk"]]) {
      expect(await hasFlag(...args), args.join(" ")).toBe(true);
    }
    for (const args of [["worktree", "add", "--detach", "/desk", "main"], ["switch", "--no-overwrite-ignore", "--detach", "main"], ["ls-files"]]) {
      expect(await hasFlag(...args), args.join(" ")).toBe(false);
    }
  });

  it("R400 不传入会改变仓库定位或注入配置的变量，设置 GIT_CEILING_DIRECTORIES 等变量", async () => {
    const file = at("git");
    await writeFile(file, "#!/bin/sh\nenv\n", { mode: 0o755 });
    const removed = [
      "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_12", "GIT_CONFIG_VALUE_12",
    ];
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, KEEP_ME: "yes", GIT_SSH_COMMAND: "ssh -v", LC_ALL: "zh_CN.UTF-8" };
    for (const name of removed) env[name] = "x";
    const runner = createGitRunner({ gitPath: file, env });
    const readEnv = async (commandClass: GitCommandClass, args: string[]): Promise<Record<string, string>> => {
      const { stdout } = await runner.run(args, { cwd: path.join(dir, "desk", "frontend"), class: commandClass });
      return Object.fromEntries(stdout.trimEnd().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));
    };
    const query = await readEnv("query", STATUS);
    for (const name of removed) expect(query, name).not.toHaveProperty(name);
    expect(query).toMatchObject({
      KEEP_ME: "yes", GIT_SSH_COMMAND: "ssh -v", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
      GIT_CEILING_DIRECTORIES: at("desk"),
    });
    const mutate = await readEnv("mutate", BRANCH);
    for (const name of [...removed, "GIT_OPTIONAL_LOCKS"]) expect(mutate, name).not.toHaveProperty(name);
    expect(mutate.GIT_CEILING_DIRECTORIES).toBe(at("desk"));
    expect(env.GIT_DIR).toBe("x");
  });
});

describe("真实 Git", () => {
  let fixture: GitFixture;
  beforeAll(async () => {
    fixture = await createGitFixture();
  });
  afterAll(() => fixture.cleanup());

  it("夹具：三个仓的 origin/HEAD 指向各自主干，commitRemote 不改动主仓", async () => {
    const heads = ["frontend", "backend", "middleware"].map((name) => fixture.git(fixture.mainRepo(name), "symbolic-ref", "refs/remotes/origin/HEAD"));
    expect(await Promise.all(heads)).toEqual(["refs/remotes/origin/main", "refs/remotes/origin/master", "refs/remotes/origin/main"]);
    const before = await fixture.git(fixture.mainRepo("backend"), "rev-parse", "HEAD");
    const first = await fixture.commitRemote("backend");
    const second = await fixture.commitRemote("backend");
    const side = await fixture.commitRemote("backend", "feat/side");
    expect(await fixture.git(fixture.bare("backend"), "rev-parse", "master", "master~1", "master~2", "feat/side", "feat/side~1")).toBe(
      [second, first, before, side, second].join("\n"),
    );
    expect(await fixture.git(fixture.mainRepo("backend"), "rev-parse", "HEAD", "refs/remotes/origin/master")).toBe(`${before}\n${before}`);
    await expect(fixture.git(fixture.mainRepo("backend"), "rev-parse", "--verify", "nope")).rejects.toThrow("Needed a single revision");
  });

  it("P7f 进程环境带 GIT_DIR 指向主仓时，仍查询 cwd 的仓", async () => {
    const other = fixture.mainRepo("backend");
    const env = { ...fixture.env, GIT_DIR: path.join(fixture.mainRepo("frontend"), ".git"), GIT_WORK_TREE: fixture.mainRepo("frontend") };
    const result = await createGitRunner({ env }).run(["rev-parse", "--show-toplevel", "--absolute-git-dir"], { cwd: other, class: "query" });
    expect(result).toMatchObject({ ok: true, code: 0, message: "" });
    expect(result.stdout).toBe(`${other}\n${path.join(other, ".git")}\n`);
  });

  it("P7f cwd 不是仓时不向上找到外层的仓", async () => {
    const inner = path.join(fixture.mainRepo("frontend"), "README.d");
    await fixture.commit(fixture.mainRepo("frontend"), "README.d/a.md", "a");
    const result = await createGitRunner({ env: fixture.env }).run(["rev-parse", "--show-toplevel"], { cwd: inner, class: "query" });
    expect(result).toMatchObject({ ok: false, code: 128 });
    expect(result.message).toMatch(/^git rev-parse 失败（退出码 128）：fatal: not a git repository/);
  });

  it("R430 遇到 index.lock 时说明锁文件还在，不删除 index.lock", async () => {
    const repo = fixture.mainRepo("middleware");
    const lock = path.join(repo, ".git", "index.lock");
    await writeFile(lock, "");
    const result = await createGitRunner({ env: fixture.env }).run(["switch", "--no-overwrite-ignore", "--detach", "main"], { cwd: repo, class: "mutate" });
    expect(result.ok).toBe(false);
    expect(result.message).toBe(`Git 锁文件还在：可能有其他 Git 操作正在进行，请等它结束后重试；确认没有后，请删除该 .lock 文件再重试（git 输出：fatal: Unable to create '${lock}': File exists.）`);
    expect(existsSync(lock)).toBe(true);
    await rm(lock);
  });
});

describe("中文说明", () => {
  const messageOf = async (body: string, commandClass: GitCommandClass = "query", args = STATUS): Promise<string> =>
    (await createGitRunner({ gitPath: await fakeGit(body) }).run(args, { cwd: dir, class: commandClass })).message;

  it.each([
    ["error: x: EBUSY", "文件被占用：请先停止运行中的服务或关闭占用的 IDE 后重试"],
    ["error: x: Device or resource busy", "文件被占用：请先停止运行中的服务或关闭占用的 IDE 后重试"],
    ["error: x: EPERM: operation not permitted", "没有权限：请检查该文件或目录的所有者与权限后重试"],
    ["error: x: Operation not permitted", "没有权限：请检查该文件或目录的所有者与权限后重试"],
    ["fatal: Unable to create /a/.git/index.lock: Permission denied", "没有权限：请检查该文件或目录的所有者与权限后重试"],
    ["error: unable to write file f2: No space left on device", "磁盘空间不足：请先清理磁盘空间后重试"],
    ["fatal: sha1 file /a/.git/index.lock write error. Out of diskspace", "磁盘空间不足：请先清理磁盘空间后重试"],
  ])("R430 stderr 为「%s」时按原因说明", async (line, advice) => {
    expect(await messageOf(`echo '${line}' >&2; exit 1`)).toBe(`${advice}（git 输出：${line}）`);
  });

  it("R430 匹配的内容不在第一行时，提示中给出匹配的那一行", async () => {
    expect(await messageOf("echo 'Preparing worktree' >&2; echo 'fatal: a: Permission denied' >&2; exit 128", "mutate", BRANCH)).toContain(
      "（git 输出：fatal: a: Permission denied）",
    );
  });

  it("R430 network 类命令的 Permission denied 提示检查凭据，index.lock 仍说明锁文件还在", async () => {
    const fetchArgs = ["fetch", "origin"];
    expect(await messageOf("echo 'git@host: Permission denied (publickey).' >&2; exit 128", "network", fetchArgs)).toBe(
      "远端拒绝访问：请检查该远端的凭据（git 输出：git@host: Permission denied (publickey).）",
    );
    expect(await messageOf(`echo "fatal: Unable to create '/a/index.lock': File exists." >&2; exit 128`, "network", fetchArgs)).toMatch(/^Git 锁文件还在/);
    expect(await messageOf(`echo "error: cannot open '.git/FETCH_HEAD': Permission denied" >&2; exit 255`, "network", fetchArgs)).toMatch(/^没有权限/);
  });

  it("R430 HEAD.lock 等其他锁文件同样说明", async () => {
    expect(await messageOf(`echo "fatal: Unable to create '/a/HEAD.lock': File exists." >&2; exit 128`, "mutate", BRANCH)).toMatch(/^Git 锁文件还在/);
  });

  it("其余失败给出退出码与 stderr 末尾 500 字符，okExitCodes 中的退出码算成功", async () => {
    expect(await messageOf(`printf '%0600d' 0 >&2; echo end >&2; exit 3`)).toBe(`git status 失败（退出码 3）：${"0".repeat(497)}end`);
    const runner = createGitRunner({ gitPath: await fakeGit("exit 1") });
    const ignored = ["check-ignore", "-q", "--", "a"];
    expect(await runner.run(ignored, { cwd: dir, class: "query", okExitCodes: [1] })).toMatchObject({ ok: true, code: 1, message: "" });
    expect(await runner.run(ignored, { cwd: dir, class: "query" })).toMatchObject({ ok: false, code: 1 });
  });

  it("被信号终止时 code 为 null，不算成功", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("kill -9 $$") });
    const result = await runner.run(STATUS, { cwd: dir, class: "query", okExitCodes: [1] });
    expect(result).toMatchObject({ ok: false, code: null, timedOut: false, message: "git status 失败（退出码 无，被 SIGKILL 终止）：" });
  });

  it("找不到 git 时给出说明，并释放名额", async () => {
    const runner = createGitRunner({ gitPath: at("missing"), totalSlots: 2, longSlots: 1 });
    for (let i = 0; i < 3; i += 1) {
      expect(await runner.run(BRANCH, { cwd: dir, class: "mutate" })).toMatchObject({ ok: false, code: null, message: "找不到 git 可执行文件" });
    }
  });
});

describe("超时、截断与终止", () => {
  it("P7a 超时返回 timedOut，code 为 null，不算成功", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("echo partial; exec sleep 60"), timeouts: { query: 500 } });
    const startedAt = Date.now();
    const result = await runner.run(STATUS, { cwd: dir, class: "query" });
    expect(result).toMatchObject({ ok: false, code: null, timedOut: true, truncated: false, message: "git status 超时" });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it.each(["stdout", "stderr"])("P7b %s 超过 maxBuffer 时终止并返回 truncated，不算成功", async (stream) => {
    const redirect = stream === "stderr" ? " >&2" : "";
    const runner = createGitRunner({ gitPath: await fakeGit(`exec yes${redirect}`), maxBuffer: 64 * 1024 });
    const result = await runner.run(STATUS, { cwd: dir, class: "query" });
    expect(result).toMatchObject({ ok: false, truncated: true, timedOut: false, message: "git status 的输出超过上限，结果不完整" });
    expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(64 * 1024);
  });

  it("P7b 输出恰好等于 maxBuffer 时不算截断；进程已正常退出但输出超过上限时仍算截断", async () => {
    const gitPath = await fakeGit("head -c 5000 /dev/zero");
    const run = (maxBuffer: number) => createGitRunner({ gitPath, maxBuffer }).run(STATUS, { cwd: dir, class: "query" });
    expect(await run(5000)).toMatchObject({ ok: true, truncated: false });
    expect(await run(4999)).toMatchObject({ ok: false, truncated: true });
  });

  it("R435 超时后先发 SIGTERM，处理完即返回，不等满宽限时间", async () => {
    const runner = createGitRunner({
      gitPath: await fakeGit(`trap 'echo TERM >> "$DIR/signals"; exit 0' TERM\nwhile :; do sleep 0.05; done`),
      timeouts: { query: 1_000 },
      killGraceMs: 30_000,
    });
    const startedAt = Date.now();
    const result = await runner.run(STATUS, { cwd: dir, class: "query" });
    expect(result).toMatchObject({ ok: false, code: null, timedOut: true });
    expect(await lines("signals")).toEqual(["TERM"]);
    expect(Date.now() - startedAt).toBeLessThan(15_000);
  });

  it("R435 忽略 SIGTERM 时，宽限后发 SIGKILL，返回时子进程与孙进程都已结束", async () => {
    const runner = createGitRunner({
      gitPath: await fakeGit(`trap '' TERM\nsleep 60 &\necho "$$" > "$DIR/pids"\necho "$!" >> "$DIR/pids"\nwait`),
      timeouts: { query: 1_000 },
      killGraceMs: 500,
    });
    const startedAt = Date.now();
    const result = await runner.run(STATUS, { cwd: dir, class: "query" });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_490);
    expect(result).toMatchObject({ ok: false, code: null, timedOut: true });
    const pids = (await lines("pids")).map(Number);
    expect(pids).toHaveLength(2);
    expect(pids.filter(isAlive)).toEqual([]);
  });

  it("R435 只有孙进程忽略 SIGTERM 时，也等到它结束才返回", async () => {
    const runner = createGitRunner({
      gitPath: await fakeGit(`(trap '' TERM; exec sleep 60 >/dev/null 2>&1) &\necho "$!" > "$DIR/pids"\nwait`),
      timeouts: { query: 1_000 },
      killGraceMs: 500,
    });
    const result = await runner.run(STATUS, { cwd: dir, class: "query" });
    expect(result.timedOut).toBe(true);
    const pids = (await lines("pids")).map(Number);
    expect(pids).toHaveLength(1);
    expect(pids.filter(isAlive)).toEqual([]);
  });

  it("R435 进程已退出而后台进程占着管道：2 秒后按退出码结束，query 按输出不完整处理，后台进程不受影响", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit(`sleep 60 &\necho "$!" >> "$DIR/pids"\necho done`) });
    const startedAt = Date.now();
    const [query, mutate] = await Promise.all([
      runner.run(STATUS, { cwd: dir, class: "query" }),
      runner.run(BRANCH, { cwd: dir, class: "mutate" }),
    ]);
    const elapsed = Date.now() - startedAt;
    const pids = (await lines("pids")).map(Number);
    const alive = pids.filter(isAlive);
    for (const pid of alive) process.kill(pid, "SIGKILL");
    expect(query).toMatchObject({ ok: false, code: 0, truncated: true, timedOut: false, stdout: "done\n" });
    expect(mutate).toMatchObject({ ok: true, code: 0, truncated: false, stdout: "done\n" });
    expect(elapsed).toBeGreaterThanOrEqual(1_990);
    expect(alive).toHaveLength(2);
  });

  it("R434 查询的有效超时取配置与 deadline 的较小者，已过 deadline 的命令不启动进程", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("exec sleep 60"), timeouts: { query: 30_000 } });
    const startedAt = Date.now();
    const running = await runner.run(STATUS, { cwd: dir, class: "query", deadline: startedAt + 500 });
    expect(running).toMatchObject({ ok: false, timedOut: true, message: "git status 超时" });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(await lines("calls")).toEqual(["status"]);

    const expired = { ok: false, code: null, stdout: "", stderr: "", timedOut: true, truncated: false };
    expect(await runner.run(STATUS, { cwd: dir, class: "query", deadline: Date.now() })).toEqual({
      ...expired, message: "查询超时，请稍后重试",
    });
    for (const command of LONG_COMMANDS) {
      expect(await runner.run(command.args, { cwd: dir, class: command.class, deadline: Date.now() - 1 })).toEqual({
        ...expired, message: "等待执行的时间过长，命令未执行，请稍后重试",
      });
    }
    expect(await lines("calls")).toEqual(["status"]);
  });

  it("解码 多字节字符跨数据块时 stdout 不含 U+FFFD", async () => {
    // 「配」的 UTF-8 编码为 E9 85 8D
    const body = String.raw`printf '\351'; sleep 0.2; printf '\205\215'; printf '\351' >&2; sleep 0.2; printf '\205\215' >&2`;
    const result = await createGitRunner({ gitPath: await fakeGit(body) }).run(STATUS, { cwd: dir, class: "query" });
    expect(result).toMatchObject({ ok: true, stdout: "配", stderr: "配" });
  });
});

describe("限流", () => {
  /** 开始与结束各记一行；$DIR/go 出现之前不结束。 */
  const GATED = `echo "start $1 $$" >> "$DIR/log"\nwhile [ ! -e "$DIR/go" ]; do sleep 0.02; done\necho "end $1 $$" >> "$DIR/log"`;
  const openGate = (): Promise<void> => writeFile(at("go"), "");

  it("R433 同时运行的进程不超过 5 个，network、mutate、remove 合计不超过 3 个", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit(GATED), timeouts: { query: 30_000 } });
    const long = [...LONG_COMMANDS, ...LONG_COMMANDS].map((command) => runner.run(command.args, { cwd: dir, class: command.class }));
    const queries = Array.from({ length: 6 }, () => runner.run(STATUS, { cwd: dir, class: "query" }));
    await vi.waitFor(async () => expect(await lines("log")).toHaveLength(5), { timeout: 10_000 });
    await sleep(300);
    const running = (await lines("log")).map((line) => line.split(" ")[1]);
    expect(running.filter((command) => command !== "status").sort()).toEqual(["branch", "fetch", "worktree"]);
    expect(running.filter((command) => command === "status")).toHaveLength(2);

    await openGate();
    for (const result of await Promise.all([...long, ...queries])) expect(result.ok).toBe(true);
    let active = 0;
    let activeLong = 0;
    const log = await lines("log");
    expect(log).toHaveLength(24);
    for (const line of log) {
      const [event, command] = line.split(" ");
      const step = event === "start" ? 1 : -1;
      active += step;
      if (command !== "status") activeLong += step;
      expect(active).toBeLessThanOrEqual(5);
      expect(activeLong).toBeLessThanOrEqual(3);
    }
  });

  it("R433 同类命令先进先出；longSlots 不小于 totalSlots 时抛错", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit(`echo "$2" >> "$DIR/order"`), totalSlots: 2, longSlots: 1 });
    const names = ["a", "b", "c", "d"];
    await Promise.all(names.map((name) => runner.run(["branch", name, "abc"], { cwd: dir, class: "mutate" })));
    expect(await lines("order")).toEqual(names);
    expect(() => createGitRunner({ totalSlots: 3, longSlots: 3 })).toThrow("longSlots");
    expect(() => createGitRunner({ totalSlots: 3, longSlots: 0 })).toThrow("longSlots");
  });

  it("R433 查询排队到 deadline 时按时返回，不启动进程，也不影响后面的命令", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit(GATED), totalSlots: 2, longSlots: 1, timeouts: { query: 30_000 } });
    const holding = [runner.run(STATUS, { cwd: dir, class: "query" }), runner.run(BRANCH, { cwd: dir, class: "mutate" })];
    await vi.waitFor(async () => expect(await lines("log")).toHaveLength(2), { timeout: 10_000 });
    const startedAt = Date.now();
    const expired = runner.run(STATUS, { cwd: dir, class: "query", deadline: startedAt + 300 });
    const next = runner.run(STATUS, { cwd: dir, class: "query" });
    expect(await expired).toMatchObject({ ok: false, code: null, timedOut: true, message: "查询超时，请稍后重试" });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(await lines("calls")).toHaveLength(2);
    await openGate();
    for (const result of await Promise.all([...holding, next])) expect(result.ok).toBe(true);
    expect(await lines("calls")).toHaveLength(3);
  });
});

describe("beforeStart", () => {
  const PASS = async () => ({ ok: true }) as const;
  const mutate = (runner: GitRunner, beforeStart?: () => Promise<{ ok: true } | { ok: false; message: string }>, deadline?: number) =>
    runner.run(BRANCH, { cwd: dir, class: "mutate", beforeStart, deadline });

  /** 3 条长命令的回调停在同一个 Promise 上，占满长命令名额。 */
  async function holdLongSlots(runner: GitRunner) {
    const { open, opened } = gate();
    let entered = 0;
    const holders = Array.from({ length: 3 }, () =>
      mutate(runner, async () => {
        entered += 1;
        await opened;
        return { ok: true };
      }),
    );
    await vi.waitFor(() => expect(entered).toBe(3));
    return { open, holders };
  }

  it("K-26 beforeStart 在取得名额之后才调用", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("exit 0") });
    const { open, holders } = await holdLongSlots(runner);
    const fourth = vi.fn(PASS);
    const result = mutate(runner, fourth);
    await sleep(300);
    expect(fourth).not.toHaveBeenCalled();
    expect(await lines("calls")).toEqual([]);
    open();
    expect((await result).ok).toBe(true);
    expect(fourth).toHaveBeenCalledTimes(1);
    for (const holder of await Promise.all(holders)) expect(holder.ok).toBe(true);
    expect(await lines("calls")).toHaveLength(4);
  });

  /** 名额都已释放时，3 条长命令能同时启动。 */
  async function expectLongSlotsFree(runner: GitRunner): Promise<void> {
    const { open, holders } = await holdLongSlots(runner);
    open();
    for (const holder of await Promise.all(holders)) expect(holder.ok).toBe(true);
    expect(await lines("calls")).toHaveLength(3);
  }

  it("K-26 beforeStart 返回 ok:false 时没有启动进程，名额已释放", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("exit 0") });
    for (let i = 0; i < 3; i += 1) {
      expect(await mutate(runner, async () => ({ ok: false, message: "删除前出现没有备份的内容" }))).toEqual({
        ok: false, code: null, stdout: "", stderr: "", timedOut: false, truncated: false, message: "删除前出现没有备份的内容",
      });
    }
    expect(await lines("calls")).toEqual([]);
    await expectLongSlotsFree(runner);
  });

  it("K-26 beforeStart 抛错时没有启动进程，名额已释放", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("exit 0") });
    const failing = [
      async () => {
        throw new Error("boom");
      },
      () => {
        throw new Error("boom");
      },
      async () => {
        throw new Error("boom");
      },
    ];
    for (const beforeStart of failing) {
      expect(await mutate(runner, beforeStart)).toEqual({
        ok: false, code: null, stdout: "", stderr: "", timedOut: false, truncated: false, message: "启动前的检查出错：boom",
      });
    }
    expect(await lines("calls")).toEqual([]);
    await expectLongSlotsFree(runner);
  });

  it("K-26 3 条长命令都在回调中各并行执行 8 条查询，另有 2 条长命令排队，全部结束", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("exit 0") });
    const { open, opened } = gate();
    let entered = 0;
    const beforeStart = async () => {
      entered += 1;
      if (entered === 3) open();
      await opened;
      const results = await Promise.all(Array.from({ length: 8 }, () => runner.run(STATUS, { cwd: dir, class: "query" })));
      return results.every((result) => result.ok) ? ({ ok: true } as const) : { ok: false as const, message: "查询失败" };
    };
    const startedAt = Date.now();
    const results = await Promise.all(Array.from({ length: 5 }, () => mutate(runner, beforeStart)));
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    for (const result of results) expect(result).toMatchObject({ ok: true, message: "" });
    const calls = await lines("calls");
    expect(calls.filter((command) => command === "branch")).toHaveLength(5);
    expect(calls.filter((command) => command === "status")).toHaveLength(40);
  });

  it("K-26 query 类命令带 beforeStart 时抛 GitCommandNotAllowedError", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("exit 0") });
    const beforeStart = vi.fn(PASS);
    await expect(runner.run(STATUS, { cwd: dir, class: "query", beforeStart })).rejects.toThrow(GitCommandNotAllowedError);
    expect(beforeStart).not.toHaveBeenCalled();
    expect(await lines("calls")).toEqual([]);
  });

  it("K-26 mutate 命令的 deadline 只限制排队", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("sleep 1") });
    const { open, holders } = await holdLongSlots(runner);
    const beforeStart = vi.fn(PASS);
    const startedAt = Date.now();
    const queued = await mutate(runner, beforeStart, startedAt + 300);
    const waited = Date.now() - startedAt;
    expect(queued).toEqual({
      ok: false, code: null, stdout: "", stderr: "", timedOut: true, truncated: false,
      message: "等待执行的时间过长，命令未执行，请稍后重试",
    });
    expect(waited).toBeGreaterThanOrEqual(290);
    expect(waited).toBeLessThan(5_000);
    expect(beforeStart).not.toHaveBeenCalled();
    expect(await lines("calls")).toEqual([]);
    open();
    await Promise.all(holders);

    const deadline = Date.now() + 500;
    const started = await mutate(runner, beforeStart, deadline);
    expect(started).toMatchObject({ ok: true, code: 0, timedOut: false });
    expect(Date.now()).toBeGreaterThan(deadline);
    expect(beforeStart).toHaveBeenCalledTimes(1);
  });

  it("K-26 占满长命令名额时，查询仍能执行", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("exit 0") });
    const { open, holders } = await holdLongSlots(runner);
    const queued = mutate(runner);
    expect((await runner.run(STATUS, { cwd: dir, class: "query" })).ok).toBe(true);
    expect(await lines("calls")).toEqual(["status"]);
    open();
    await Promise.all([...holders, queued]);
  });
});

describe("version", () => {
  it.each([
    ["git version 2.37.0", false],
    ["git version 1.99.0", false],
    ["not git at all", false],
    ["", false],
    ["git version 2.38.0", true],
    ["git version 2.43.0", true],
    ["git version 2.39.5 (Apple Git-154)", true],
    ["git version 3.0.0", true],
  ])("R422 「%s」的 supported 为 %s，text 为原文", async (text, supported) => {
    const runner = createGitRunner({ gitPath: await fakeGit(`echo '${text}'`) });
    expect(await runner.version()).toEqual({ supported, text });
  });

  it("R422 并发调用只执行一次，成功的结果被缓存", async () => {
    const runner = createGitRunner({ gitPath: await fakeGit("sleep 0.1; echo 'git version 2.43.0'") });
    const results = await Promise.all([runner.version(), runner.version(), runner.version()]);
    expect(new Set(results.map((result) => result.supported))).toEqual(new Set([true]));
    await runner.version();
    expect(await lines("calls")).toEqual(["--version"]);
  });

  it("R422 执行失败时 supported 为 false 并给出原因，不缓存，下次再试", async () => {
    const runner = createGitRunner({ gitPath: at("git") });
    expect(await runner.version()).toEqual({ supported: false, text: "找不到 git 可执行文件" });
    await fakeGit("echo broken >&2; exit 1");
    expect(await runner.version()).toEqual({ supported: false, text: "git --version 失败（退出码 1）：broken" });
    await fakeGit("echo 'git version 2.43.0'");
    expect(await runner.version()).toEqual({ supported: true, text: "git version 2.43.0" });
  });
});

describe("maestro", () => {
  const EVIDENCE = `.workflow/polydesk-inbox/${"a".repeat(64)}.md`;
  const LINK_MAIN = ["workspace", "link", "/srv/work1", "--name", "main", "--share", "spec,knowhow,domain"];
  const LINK_SOURCE = ["workspace", "link", "/srv/old", "--name", "old", "--share", "knowhow,domain"];
  const OPEN = ["session", "open", "PolyDesk 待审区", "--id", "polydesk-inbox", "--participant", "polydesk", "--json"];
  const REVIEW = ["knowledge", "review", "20261225-plan", "--json"];
  const STAGE_HEAD = ["knowledge", "stage", "--session", "polydesk-inbox", "--content-file", EVIDENCE, "--evidence", `${EVIDENCE}:1`, "--action", "propose"];
  const STAGE_TAIL = ["--json", "knowhow", "--", "标题"];
  const STAGE = [...STAGE_HEAD, ...STAGE_TAIL];
  const LIST = ["workspace", "list", "--json"];

  /** 每次启动在 calls 中记一行参数。 */
  async function fakeMaestro(body: string): Promise<string> {
    const file = at("maestro");
    await writeFile(file, `#!/bin/sh\nDIR='${dir}'\necho "$*" >> "$DIR/calls"\n${body}\n`, { mode: 0o755 });
    return file;
  }

  it("R392 白名单内的命令原样传入参数，在 cwd 中执行", async () => {
    const maestroPath = await fakeMaestro(`pwd; for arg in "$@"; do printf '%s\\n' "$arg"; done`);
    const runner = createMaestroRunner({ maestroPath });
    const allowed = [
      ["--version"], ["workspace", "identity", "init"], LIST, LINK_MAIN, LINK_SOURCE, ["search-daemon", "stop"],
      ["session", "list", "--json"], REVIEW, ["kg", "sync"],
      OPEN, ...["polydesk-inbox-auto", "polydesk-inbox-2", "polydesk-inbox-auto-10"].map((id) => OPEN.with(4, id)),
      STAGE, [...STAGE_HEAD, "--type", "tip", ...STAGE_TAIL],
      [...STAGE_HEAD, "--category", "coding", "--type", "tip", "--keywords", "a,b", "--json", "spec", "--", "--write"],
    ];
    for (const args of allowed) {
      const result = await runner.run(args, { cwd: dir });
      expect(result, args.join(" ")).toMatchObject({ ok: true, code: 0, message: "" });
      expect(result.stdout.trimEnd().split("\n")).toEqual([dir, ...args]);
    }
  });

  it("R392 白名单之外的命令与参数都被拒绝，没有启动进程", async () => {
    const runner = createMaestroRunner({ maestroPath: await fakeMaestro("exit 0") });
    const rejected = [
      [], ["search", "x", "--json"], ["search-daemon", "start"], ["--help"], ["--version", "--json"],
      ["kg"], ["kg", "sync", "--force"], ["kg", "sync", "/srv/other"], ["kg", "rebuild"],
      ["issue", "create", "x"], ["issue", "list", "--json"], ["issue", "list", "--json", "--status", "open,in_progress"], ["issue", "list", "--json", "--status", "closed"],
      ["knowledge", "promote", "polydesk-inbox", "--candidate", "x"], ["knowledge", "review", "polydesk-inbox", "--refresh", "--json"],
      [...REVIEW, "--refresh"], REVIEW.with(2, "--refresh"), REVIEW.with(2, "../x"),
      // 链接：带写权限、共享范围不符、相对路径、名称不合法
      [...LINK_MAIN, "--write", "knowhow"], [...LINK_SOURCE, "--write", "knowhow"], LINK_SOURCE.with(6, "spec,knowhow,domain"),
      LINK_MAIN.with(6, "knowhow,domain"), LINK_MAIN.with(2, "work1"), LINK_SOURCE.with(4, "-x"), LINK_SOURCE.with(4, "a b"),
      ["workspace", "unlink", "old"], ["workspace", "identity", "reseed"], ["workspace", "list"],
      // 待审 Session：编号、执行者、说明
      ...["polydesk-inbox-1", "polydesk-inbox-02", "polydesk-inbox-x", "other"].flatMap((id) => [OPEN.with(4, id), STAGE.with(3, id)]),
      OPEN.with(2, "--resume"), OPEN.with(2, ""), OPEN.with(6, "other"), OPEN.toSpliced(5, 2),
      // 暂存：action、证据、目标、可选参数的顺序
      STAGE.with(9, "supersede"), STAGE.toSpliced(8, 2), STAGE.with(5, "/etc/passwd"), STAGE.with(7, EVIDENCE),
      STAGE.with(7, `.workflow/polydesk-inbox/${"b".repeat(64)}.md:1`), STAGE.with(11, "domain"), STAGE.toSpliced(12, 1), [...STAGE, "正文"],
      [...STAGE_HEAD, "--type", "tip", "--category", "coding", ...STAGE_TAIL], [...STAGE_HEAD, "--repo", "main", ...STAGE_TAIL],
      [...STAGE_HEAD, "--type", ...STAGE_TAIL],
    ];
    for (const args of rejected) {
      const error = await runner.run(args, { cwd: dir }).catch((reason: unknown) => reason);
      expect(error, args.join(" ")).toBeInstanceOf(MaestroCommandNotAllowedError);
    }
    expect(await lines("calls")).toEqual([]);
  });

  it("R392 不传入会改变项目或仓库定位的变量，保留 MAESTRO_HOME", async () => {
    const env = { ...process.env, MAESTRO_PROJECT_ROOT: "/a", MAESTRO_ROOT: "/b", MAESTRO_HOME: "/home-m", GIT_DIR: "/c", GIT_CONFIG_KEY_0: "x", LC_ALL: "zh_CN.UTF-8" };
    const { stdout } = await createMaestroRunner({ maestroPath: await fakeMaestro("env"), env }).run(LIST, { cwd: dir });
    const names = stdout.split("\n").map((text) => text.split("=", 1)[0]);
    for (const name of ["MAESTRO_PROJECT_ROOT", "MAESTRO_ROOT", "GIT_DIR", "GIT_CONFIG_KEY_0"]) expect(names).not.toContain(name);
    expect(stdout).toContain("MAESTRO_HOME=/home-m\n");
    expect(stdout).toContain("LC_ALL=C\n");
  });

  it("kg sync 写明项目目录就是 cwd，不让 git 向上找外层仓库，都不用环境中的；其他命令仍不传入", async () => {
    const env = { ...process.env, MAESTRO_PROJECT_ROOT: "/a", MAESTRO_ROOT: "/b", GIT_CEILING_DIRECTORIES: "/c" };
    const pattern = /^(MAESTRO_(PROJECT_)?ROOT|GIT_CEILING_DIRECTORIES)=/m;
    const runner = createMaestroRunner({ maestroPath: await fakeMaestro("env"), env });
    const { stdout } = await runner.run(["kg", "sync"], { cwd: dir });
    expect(stdout.split("\n").filter((text) => pattern.test(text)).sort()).toEqual([`GIT_CEILING_DIRECTORIES=${path.dirname(dir)}`, `MAESTRO_PROJECT_ROOT=${dir}`]);
    expect((await runner.run(LIST, { cwd: dir })).stdout).not.toMatch(/^MAESTRO_(PROJECT_)?ROOT=/m);
  });

  it("kg sync 不受 15 秒的上限，也不占用查询的 2 个名额", async () => {
    const maestroPath = await fakeMaestro(`until [ -e "$DIR/release" ]; do sleep 0.02; done`);
    const runner = createMaestroRunner({ maestroPath, timeoutMs: 5_000 });
    const sync = runner.run(["kg", "sync"], { cwd: dir });
    const lists = [runner.run(LIST, { cwd: dir }), runner.run(LIST, { cwd: dir }), runner.run(LIST, { cwd: dir, deadline: Date.now() + 600 })];
    expect(await lists[2]).toMatchObject({ ok: false, timedOut: true });
    expect((await lines("calls")).sort()).toEqual(["kg sync", "workspace list --json", "workspace list --json"]);
    await writeFile(at("release"), "");
    expect((await Promise.all([sync, ...lists.slice(0, 2)])).map(({ ok }) => ok)).toEqual([true, true, true]);
  });

  it("signal 触发时终止整个进程组后才返回；已经触发的不启动进程", async () => {
    const runner = createMaestroRunner({ maestroPath: await fakeMaestro(`sleep 60 & echo $! > "$DIR/child"; wait`) });
    const control = new AbortController();
    const result = runner.run(["kg", "sync"], { cwd: dir, signal: control.signal });
    await vi.waitFor(async () => expect(await lines("child")).toHaveLength(1), 10_000);
    control.abort();
    expect(await result).toMatchObject({ ok: false, code: null, timedOut: false });
    expect(isAlive(Number((await lines("child"))[0]))).toBe(false);
    expect(await runner.run(["kg", "sync"], { cwd: dir, signal: control.signal })).toMatchObject({ ok: false, code: null, message: "已取消，maestro 命令未执行" });
    expect(await lines("calls")).toHaveLength(1);
  });

  it("R392 没有设置 timeoutMs 时，deadline 先于 15 秒到达即终止整个进程组", async () => {
    const runner = createMaestroRunner({ maestroPath: await fakeMaestro(`sleep 60 & echo $! > "$DIR/child"; wait`) });
    const started = Date.now();
    const result = await runner.run(LIST, { cwd: dir, deadline: started + 800 });
    expect(result).toMatchObject({ ok: false, code: null, timedOut: true, message: "maestro workspace list 超时" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(800);
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(isAlive(Number((await lines("child"))[0]))).toBe(false);
  });

  it("R392 timeoutMs 先到时按它结束；已过 deadline 的不启动进程", async () => {
    const runner = createMaestroRunner({ maestroPath: await fakeMaestro("exec sleep 60"), timeoutMs: 200 });
    const started = Date.now();
    expect(await runner.run(LIST, { cwd: dir, deadline: started + 30_000 })).toMatchObject({ ok: false, timedOut: true });
    expect(Date.now() - started).toBeLessThan(8_000);
    const calls = await lines("calls");
    expect(await runner.run(LIST, { cwd: dir, deadline: Date.now() - 1 })).toMatchObject({ ok: false, code: null, timedOut: true });
    expect(await lines("calls")).toEqual(calls);
  });

  it("R392 最多 2 个并发，第 3 个等到 deadline 时不启动", async () => {
    const maestroPath = await fakeMaestro(`until [ -e "$DIR/release" ]; do sleep 0.02; done`);
    const runner = createMaestroRunner({ maestroPath });
    const running = [runner.run(LIST, { cwd: dir }), runner.run(LIST, { cwd: dir })];
    await vi.waitFor(async () => expect(await lines("calls")).toHaveLength(2), 10_000);
    expect(await runner.run(LIST, { cwd: dir, deadline: Date.now() + 300 })).toMatchObject({ ok: false, timedOut: true });
    expect(await lines("calls")).toHaveLength(2);
    const waiting = runner.run(LIST, { cwd: dir });
    await writeFile(at("release"), "");
    expect((await Promise.all([...running, waiting])).map(({ ok }) => ok)).toEqual([true, true, true]);
  });

  it("失败时给出退出码与输出；目录不存在时不当作找不到 maestro", async () => {
    const runner = createMaestroRunner({ maestroPath: await fakeMaestro("echo 'Error: already linked' >&2; exit 1") });
    expect(await runner.run(LINK_MAIN, { cwd: dir })).toMatchObject({
      ok: false, code: 1, timedOut: false, message: "maestro workspace link 失败（退出码 1）：Error: already linked",
    });
    expect(await runner.run(LIST, { cwd: at("gone") })).toMatchObject({ ok: false, code: null, message: `目录不存在：${at("gone")}` });
    expect(await lines("calls")).toHaveLength(1);
  });

  it("available 找不到时说明查找的是 daemon 的 PATH，失败结果保留 30 秒；成功后一直缓存", async () => {
    const runner = createMaestroRunner({ maestroPath: at("maestro") });
    const missing = { ok: false, message: "Paseo daemon 的 PATH 中找不到 maestro（可能与终端中的 PATH 不同）" };
    expect(await runner.available()).toEqual(missing);
    await fakeMaestro("echo 0.5.91");
    expect(await runner.available()).toEqual(missing);
    expect(await lines("calls")).toEqual([]);
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + 31_000);
    try {
      expect(await Promise.all([runner.available(), runner.available()])).toEqual([{ ok: true }, { ok: true }]);
    } finally {
      vi.restoreAllMocks();
    }
    expect(await runner.available()).toEqual({ ok: true });
    expect(await lines("calls")).toEqual(["--version"]);
  });

  it("available 的失败结果只保留 30 秒，期间不再启动进程", async () => {
    const runner = createMaestroRunner({ maestroPath: await fakeMaestro("exit 1") });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      for (const [elapsed, started] of [[0, 1], [29_000, 1], [31_000, 2]]) {
        clock.mockReturnValue(now + elapsed);
        expect((await runner.available()).ok).toBe(false);
        expect(await lines("calls"), `${elapsed} 毫秒后`).toHaveLength(started);
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("未捕获的异常只取写明原因的一行，不取末尾的堆栈；没有这样的行时取末尾", async () => {
    const stack = "    at Command._parseCommand (/opt/maestro-flow/node_modules/commander/lib/command.js:1:27)\n".repeat(20);
    await writeFile(at("stderr"), `file:///opt/context.js:337\n            throw new Error(text);\n\nError: Duplicate repository identity\n${stack}\nNode.js v22\n`);
    const runner = createMaestroRunner({ maestroPath: await fakeMaestro(`cat "$DIR/stderr" >&2; exit 1`) });
    expect((await runner.run(LIST, { cwd: dir })).message).toBe("maestro workspace list 失败（退出码 1）：Error: Duplicate repository identity");
    await writeFile(at("stderr"), `${"x".repeat(600)}末尾\n`);
    expect((await runner.run(LIST, { cwd: dir })).message).toBe(`maestro workspace list 失败（退出码 1）：${"x".repeat(498)}末尾`);
  });

  it("spawn 直接抛错时返回 ok: false，不抛出；available 的这次失败也只保留 30 秒", async () => {
    await symlink(at("maestro"), at("maestro"));
    const looped = createMaestroRunner({ maestroPath: at("maestro") });
    const notDirectory = createMaestroRunner({ maestroPath: path.join(process.execPath, "maestro") });
    expect(await looped.run(LIST, { cwd: dir })).toMatchObject({ ok: false, code: null, timedOut: false, message: expect.stringMatching(/^maestro workspace list 无法启动：.*ELOOP/) });
    expect(await notDirectory.run(LIST, { cwd: dir })).toMatchObject({ ok: false, message: expect.stringContaining("ENOTDIR") });
    expect(await looped.available()).toEqual({ ok: false, message: expect.stringContaining("ELOOP") });

    await rm(at("maestro"));
    const runner = createMaestroRunner({ maestroPath: await fakeMaestro("exit 0") });
    const tooLong = await runner.run([...STAGE.slice(0, -1), "长".repeat(100_000)], { cwd: dir });
    expect(tooLong).toMatchObject({ ok: false, code: null, message: expect.stringMatching(/^maestro knowledge stage 无法启动：.*E2BIG/) });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
    try {
      expect(await looped.available()).toEqual({ ok: true });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("Windows 上不启动进程", async () => {
    const runner = createMaestroRunner({ maestroPath: await fakeMaestro("exit 0"), platform: "win32" });
    const message = "Windows 上暂不支持对接 Maestro";
    expect(await runner.available()).toEqual({ ok: false, message });
    expect(await runner.run(LIST, { cwd: dir })).toMatchObject({ ok: false, code: null, message });
    expect(await lines("calls")).toEqual([]);
  });
});
