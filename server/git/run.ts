// 唯一的子进程出口：白名单、环境变量清理、超时、限流、进程组终止与错误翻译都在这里。
// 加锁顺序与 beforeStart 回调的限制见 server/types.ts 中 BeforeStart 的注释：
// 回调占着长命令名额执行，其中只能读取文件和执行 query 类命令，否则会死锁。
import { type ChildProcess, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  BeforeStart, Done, GitCommandClass, GitResult, GitRunner, GitRunOptions, MaestroResult, MaestroRunner,
} from "../types";

/** 附加在每条命令上。最后一项让 git worktree remove 自己的检查不受用户的 status.showUntrackedFiles=no 影响。 */
export const GIT_GLOBAL_ARGS: readonly string[] = [
  "-c", "submodule.recurse=false",
  "-c", "maintenance.auto=false",
  "-c", "gc.worktreePruneExpire=never",
  "-c", "status.showUntrackedFiles=all",
];

/**
 * 磁盘区分大小写而主仓误设 core.ignorecase=true 时（常见于从 Windows 复制来的仓），status 会漏掉只差大小写的文件，
 * worktree remove 会移除路径只差大小写的另一个 worktree。检出类命令不加：磁盘不区分大小写时会受影响。
 * 用户开启 untracked cache 时，status 会复用按 core.ignorecase=true 得到的结果，所以同时关闭。
 */
const EXACT_ARGS = ["-c", "core.ignorecase=false", "-c", "core.untrackedCache=false"];

function globalArgs([command, action]: readonly string[]): readonly string[] {
  const isExact = command === "status" || (command === "worktree" && action !== "add");
  return isExact ? [...GIT_GLOBAL_ARGS, ...EXACT_ARGS] : GIT_GLOBAL_ARGS;
}

const DEFAULT_TIMEOUTS: Record<GitCommandClass, number | null> = {
  query: 5_000,
  network: 60_000,
  mutate: 600_000,
  remove: null, // 中途终止会留下删除一半的目录
};
const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 5_000;
/** 进程退出后，最多再等这么久让管道关闭（hook 启动的后台进程可能一直占着管道）。 */
const PIPE_DRAIN_MS = 2_000;
/** SIGKILL 之后等待进程组消失的上限。 */
const KILL_SETTLE_MS = 1_000;
const GROUP_POLL_MS = 20;

const ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  "status", "rev-parse", "worktree", "fetch", "switch", "update-ref", "for-each-ref", "rev-list", "merge-base",
  "show-ref", "check-ref-format", "check-ignore", "ls-files", "config", "remote", "branch", "--version",
]);
const ALLOWED_WORKTREE_ACTIONS: ReadonlySet<string> = new Set(["list", "add", "remove", "unlock"]);
const ALLOWED_CONFIG_ACTIONS: ReadonlySet<string> = new Set(["--get", "--get-all"]);
/** --conflict 等同于 --merge；--overwrite-ignore 会抵消 --no-overwrite-ignore；--ignore-other-worktrees 让两个工作区检出同一分支。 */
const FORBIDDEN_SWITCH_OPTIONS = ["--discard-changes", "--merge", "--conflict", "--overwrite-ignore", "--ignore-other-worktrees"];

/** 会改变仓库定位或注入配置的变量。 */
const REMOVED_ENV: ReadonlySet<string> = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
]);
const REMOVED_ENV_PREFIXES = ["GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"];

export class GitCommandNotAllowedError extends Error {
  constructor(reason: string, args: readonly string[]) {
    super(`不允许执行的 git 命令（${reason}）：git ${args.join(" ")}`);
    this.name = "GitCommandNotAllowedError";
  }
}

/** Git 接受长选项的缩写（--forc）与合并的短选项（-ff），按字面比较会漏掉它们。 */
const matchesLong = (arg: string, option: string): boolean => {
  const name = arg.split("=", 1)[0];
  return name.length > 2 && name.startsWith("--") && option.startsWith(name);
};
const matchesShort = (arg: string, letters: string): boolean => new RegExp(`^-[A-Za-z]*[${letters}]`).test(arg);

function assertAllowed(args: readonly string[], options: GitRunOptions): void {
  const reject = (reason: string): never => {
    throw new GitCommandNotAllowedError(reason, args);
  };
  const [command, action] = args;
  // "--" 之后是路径，不是选项
  const separator = args.indexOf("--");
  const flags = separator < 0 ? args : args.slice(0, separator);

  if (!ALLOWED_COMMANDS.has(command)) reject(`子命令 ${command} 不在白名单中`);
  const force = args.find((arg) => arg === "-f" || arg === "--force" || arg.startsWith("--force=") || arg.startsWith("--force-"))
    ?? flags.find((arg) => matchesLong(arg, "--force") || matchesShort(arg, "f"));
  if (force !== undefined) reject(`禁止 ${force}`);
  if (command === "worktree" && !ALLOWED_WORKTREE_ACTIONS.has(action)) reject(`禁止 worktree ${action}`);
  if (command === "config" && !ALLOWED_CONFIG_ACTIONS.has(action)) reject("config 只能读取");
  if (command === "remote" && args.length !== 1) reject("remote 只能列出名称");
  if (command === "branch") {
    const isTracking = action === "--track" && args[3]?.startsWith("refs/remotes/");
    const operands = args.slice(isTracking ? 2 : 1);
    if (operands.length !== 2 || operands.some((arg) => arg.startsWith("-"))) {
      reject("branch 只能用于 git branch <name> <sha> 与 git branch --track <name> <refs/remotes/…>");
    }
  }
  if (command === "switch") {
    if (!flags.includes("--no-overwrite-ignore")) reject("switch 必须带 --no-overwrite-ignore");
    const forbidden = flags.find(
      (arg) => FORBIDDEN_SWITCH_OPTIONS.some((option) => matchesLong(arg, option)) || matchesShort(arg, "mC"),
    );
    if (forbidden !== undefined) reject(`switch 禁止 ${forbidden}`);
  }
  if (options.class === "query" && options.beforeStart) reject("query 类命令不得带 beforeStart");
}

const withoutGitEnv = (source: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(source).filter(
  ([name]) => !REMOVED_ENV.has(name) && !REMOVED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix)),
));

function childEnv(source: NodeJS.ProcessEnv, options: GitRunOptions): NodeJS.ProcessEnv {
  return {
    ...withoutGitEnv(source),
    GIT_CEILING_DIRECTORIES: path.dirname(options.cwd),
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    ...(options.class === "query" ? { GIT_OPTIONAL_LOCKS: "0" } : {}),
  };
}

// ---- 名额 ----

interface Waiter { long: boolean; deadline: number | undefined; settle(granted: boolean): void }

/** 名额分两类：长命令最多占 longSlots 个，其余留给查询。 */
function createSlots(totalSlots: number, longSlots: number) {
  if (!(longSlots >= 1 && longSlots < totalSlots)) {
    throw new Error(`longSlots（${longSlots}）必须不小于 1 且小于 totalSlots（${totalSlots}）`);
  }
  const queue: Waiter[] = [];
  let active = 0;
  let activeLong = 0;

  /**
   * 从队首起逐个启动能启动的，直到没有为止。入队时也必须调用：
   * 只在释放时调度，排在长命令后面的查询拿不到空闲名额，而占着名额的 beforeStart 正在等它，会死锁。
   */
  function dispatch(): void {
    for (;;) {
      const now = Date.now();
      const index = queue.findIndex(
        (waiter) => isExpired(waiter.deadline, now) || (active < totalSlots && (!waiter.long || activeLong < longSlots)),
      );
      if (index < 0) return;
      const [waiter] = queue.splice(index, 1);
      if (isExpired(waiter.deadline, now)) {
        waiter.settle(false);
        continue;
      }
      active += 1;
      if (waiter.long) activeLong += 1;
      waiter.settle(true);
    }
  }

  return {
    /** 到 deadline 仍未取得名额时为 false。 */
    acquire(long: boolean, deadline: number | undefined): Promise<boolean> {
      return new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waiter: Waiter = {
          long,
          deadline,
          settle(granted) {
            clearTimeout(timer);
            resolve(granted);
          },
        };
        queue.push(waiter);
        dispatch();
        if (deadline === undefined || !queue.includes(waiter)) return;
        timer = setTimeout(() => {
          queue.splice(queue.indexOf(waiter), 1);
          waiter.settle(false);
        }, deadline - Date.now());
      });
    },
    release(long: boolean): void {
      active -= 1;
      if (long) activeLong -= 1;
      dispatch();
    },
  };
}

const isExpired = (deadline: number | undefined, now: number): boolean => deadline !== undefined && now >= deadline;

// ---- 进程 ----

const isWindows = process.platform === "win32";

function signalTree(child: ChildProcess, pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  if (isWindows) {
    const force = signal === "SIGKILL" ? ["/F"] : [];
    // 未在 Windows 上实测。taskkill 无法启动时，至少结束 git 本身
    spawn("taskkill", ["/PID", String(pid), "/T", ...force], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    return;
  }
  sendToGroup(pid, signal);
}

/** 信号发不出去时返回 false：进程组已消失（ESRCH），或组内没有可以发信号的进程（EPERM）。signal 为 0 时只查询。 */
function sendToGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(-pid, signal);
  } catch {
    return false;
  }
}

/** 等整个进程组消失，而不只是组长：忽略 SIGTERM 的孙进程可能比它活得久。 */
async function waitTreeGone(child: ChildProcess, pid: number, limitMs: number): Promise<boolean> {
  const isAlive = (): boolean => (isWindows ? child.exitCode === null && child.signalCode === null : sendToGroup(pid, 0));
  const until = Date.now() + limitMs;
  while (isAlive()) {
    if (Date.now() >= until) return false;
    await sleep(GROUP_POLL_MS);
  }
  return true;
}

async function terminateTree(child: ChildProcess, pid: number, graceMs: number): Promise<void> {
  signalTree(child, pid, "SIGTERM");
  if (await waitTreeGone(child, pid, graceMs)) return;
  signalTree(child, pid, "SIGKILL");
  await waitTreeGone(child, pid, KILL_SETTLE_MS);
}

/** 全部数据块合并后再解码：一个字符可能被拆在两个数据块中，逐块解码会得到 U+FFFD。 */
function collect(stream: Readable, maxBuffer: number, onIncomplete: () => void): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on("error", onIncomplete);
  stream.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBuffer) onIncomplete();
    else chunks.push(chunk);
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

interface ProcessOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  spawnError: NodeJS.ErrnoException | null;
}

interface ProcessSpec {
  file: string;
  args: readonly string[];
  /** 省略时沿用插件进程的目录；git 用 -C 指定。 */
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number | null;
  killGraceMs: number;
  maxBuffer: number;
  /** 管道没有正常关闭时，输出是否按不完整处理。 */
  needsFullOutput: boolean;
  /** 触发时终止整个进程组，与超时相同。 */
  signal?: AbortSignal;
}

function runProcess(spec: ProcessSpec): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    const child = spawn(spec.file, spec.args, {
      cwd: spec.cwd,
      detached: !isWindows, // 独立进程组，超时后才能连同子孙进程一起结束
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: spec.env,
    });
    // 先监听再做别的：没有监听者的 error 事件会结束整个插件进程；文件描述符耗尽时连管道也没有创建
    child.on("error", (spawnError) => {
      resolve({ code: null, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false, spawnError });
    });
    const { pid } = child;
    if (pid === undefined) return;

    let timedOut = false;
    let truncated = false;
    let exited = false;
    let termination: Promise<void> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;

    const terminate = (): void => {
      clearTimeout(timeoutTimer);
      if (exited || termination) return;
      termination = terminateTree(child, pid, spec.killGraceMs);
    };
    const markTruncated = (): void => {
      truncated = true;
      terminate();
    };
    const readStdout = collect(child.stdout, spec.maxBuffer, markTruncated);
    const readStderr = collect(child.stderr, spec.maxBuffer, markTruncated);

    const finish = async (code: number | null, signal: NodeJS.Signals | null): Promise<void> => {
      clearTimeout(timeoutTimer);
      clearTimeout(drainTimer);
      spec.signal?.removeEventListener("abort", terminate);
      await termination; // 返回时进程组已经结束，调用方可以放心继续改动同一目录
      resolve({ code, signal, stdout: readStdout(), stderr: readStderr(), timedOut, truncated, spawnError: null });
    };

    child.on("exit", (code, signal) => {
      exited = true;
      clearTimeout(timeoutTimer);
      drainTimer = setTimeout(() => {
        if (spec.needsFullOutput) truncated = true;
        child.stdout.destroy();
        child.stderr.destroy();
        void finish(code, signal);
      }, PIPE_DRAIN_MS);
    });
    child.on("close", (code, signal) => void finish(code, signal));
    spec.signal?.addEventListener("abort", terminate);

    if (spec.timeoutMs !== null) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, spec.timeoutMs);
    }
  });
}

// ---- 中文说明 ----

const DENIED = /EPERM|Operation not permitted|Permission denied/;
/** 从上到下取第一个匹配的：磁盘写满与没有权限时，git 的说明中也会出现 index.lock。 */
const FILE_PROBLEMS: ReadonlyArray<[RegExp, string]> = [
  [/ENOSPC|No space left on device|Out of diskspace|Disk quota exceeded/, "磁盘空间不足：请先清理磁盘空间后重试"],
  [/\.lock': File exists/, "Git 锁文件还在：可能有其他 Git 操作正在进行，请等它结束后重试；确认没有后，请删除该 .lock 文件再重试"],
  // Windows 上文件被占用时也报没有权限
  ...(process.platform === "win32" ? [] : [[DENIED, "没有权限：请检查该文件或目录的所有者与权限后重试"] as [RegExp, string]]),
  [new RegExp(`index\\.lock|EBUSY|Device or resource busy|${DENIED.source}`), "文件被占用：请先停止运行中的服务或关闭占用的 IDE 后重试"],
];

function describeFailure(command: string, commandClass: GitCommandClass, outcome: ProcessOutcome): string {
  if (outcome.spawnError) {
    if (outcome.spawnError.code === "ENOENT") return "找不到 git 可执行文件";
    return `git ${command} 无法启动：${outcome.spawnError.message}`;
  }
  if (outcome.timedOut) return `git ${command} 超时`;
  if (outcome.truncated) return `git ${command} 的输出超过上限，结果不完整`;
  // 取匹配的那一行：第一行可能只是进度，如 worktree add 的 Preparing worktree
  const lines = outcome.stderr.split(/\r?\n/);
  for (const [pattern, advice] of FILE_PROBLEMS) {
    const line = lines.find((text) => pattern.test(text));
    if (line === undefined) continue;
    // ssh 认证失败时后面还有内容，如 Permission denied (publickey)；本机文件没有权限时到此为止
    const isRefused = commandClass === "network" && /Permission denied(?!\s*$)/.test(line);
    return `${isRefused ? "远端拒绝访问：请检查该远端的凭据" : advice}（git 输出：${line}）`;
  }
  const code = outcome.code ?? `无，被 ${outcome.signal} 终止`;
  return `git ${command} 失败（退出码 ${code}）：${outcome.stderr.trim().slice(-500)}`;
}

const notStarted = (message: string, timedOut: boolean): GitResult => ({
  ok: false, code: null, stdout: "", stderr: "", timedOut, truncated: false, message,
});

/** 返回不启动进程的原因；null 表示可以启动。 */
async function checkBeforeStart(beforeStart: BeforeStart): Promise<string | null> {
  try {
    const checked = await beforeStart();
    return checked.ok ? null : checked.message;
  } catch (error) {
    return `启动前的检查出错：${error instanceof Error ? error.message : String(error)}`;
  }
}

// ---- 入口 ----

export function createGitRunner(options: {
  gitPath?: string;
  env?: NodeJS.ProcessEnv;
  timeouts?: Partial<Record<GitCommandClass, number | null>>;
  maxBuffer?: number;
  totalSlots?: number;
  longSlots?: number;
  killGraceMs?: number;
} = {}): GitRunner {
  const slots = createSlots(options.totalSlots ?? 5, options.longSlots ?? 3);

  /** 从进程启动时开始计时；只有查询受 deadline 限制，改动类命令一旦启动就不因 deadline 终止。 */
  function timeoutFor(runOptions: GitRunOptions): number | null {
    const configured = options.timeouts?.[runOptions.class];
    const timeout = configured === undefined ? DEFAULT_TIMEOUTS[runOptions.class] : configured;
    if (runOptions.class !== "query" || runOptions.deadline === undefined) return timeout;
    return Math.min(timeout ?? Infinity, Math.max(0, runOptions.deadline - Date.now()));
  }

  async function execute(args: readonly string[], runOptions: GitRunOptions): Promise<GitResult> {
    const outcome = await runProcess({
      file: options.gitPath ?? "git",
      args: ["-C", runOptions.cwd, ...globalArgs(args), ...args],
      env: childEnv(options.env ?? process.env, runOptions),
      timeoutMs: timeoutFor(runOptions),
      killGraceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
      needsFullOutput: runOptions.class === "query",
    });
    const { stdout, stderr, timedOut, truncated } = outcome;
    const code = timedOut ? null : outcome.code;
    const ok = !timedOut && !truncated && code !== null && (code === 0 || (runOptions.okExitCodes ?? []).includes(code));
    return { ok, code, stdout, stderr, timedOut, truncated, message: ok ? "" : describeFailure(args[0], runOptions.class, outcome) };
  }

  async function run(args: readonly string[], runOptions: GitRunOptions): Promise<GitResult> {
    assertAllowed(args, runOptions);
    const long = runOptions.class !== "query";
    if (!(await slots.acquire(long, runOptions.deadline))) {
      return notStarted(long ? "等待执行的时间过长，命令未执行，请稍后重试" : "查询超时，请稍后重试", true);
    }
    try {
      const refusal = runOptions.beforeStart ? await checkBeforeStart(runOptions.beforeStart) : null;
      return refusal === null ? await execute(args, runOptions) : notStarted(refusal, false);
    } finally {
      slots.release(long);
    }
  }

  let versionProbe: ReturnType<GitRunner["version"]> | null = null;

  async function probeVersion(): ReturnType<GitRunner["version"]> {
    let parsed: RegExpExecArray | null = null;
    try {
      const result = await run(["--version"], { cwd: os.tmpdir(), class: "query" });
      if (!result.ok) return { supported: false, text: result.message };
      const text = result.stdout.trim();
      parsed = /git version (\d+)\.(\d+)/.exec(text);
      if (!parsed) return { supported: false, text };
      const [major, minor] = [Number(parsed[1]), Number(parsed[2])];
      return { supported: major > 2 || (major === 2 && minor >= 38), text };
    } finally {
      if (!parsed) versionProbe = null; // 没有得到版本号时不缓存，下次再试
    }
  }

  return {
    run,
    version: () => (versionProbe ??= probeVersion()),
  };
}

// ---- maestro ----

const MAESTRO_TIMEOUT_MS = 15_000;
/** 建立代码索引。中等大小的项目约 30～40 秒，留足余量。 */
const KG_SYNC_TIMEOUT_MS = 600_000;
/** 命令挂起时，一次建多张书桌不必逐张等到超时；之后安装或修好 maestro 也能很快被发现。 */
const MAESTRO_RETRY_MS = 30_000;
/** 它们会让 maestro 改用别的项目目录，而不是 cwd。 */
const REMOVED_MAESTRO_ENV: ReadonlySet<string> = new Set(["MAESTRO_PROJECT_ROOT", "MAESTRO_ROOT"]);

type ArgRule = string | RegExp | ((arg: string) => boolean);

const INBOX_ID = /^polydesk-inbox(-auto)?(-[2-9]|-[1-9][0-9]+)?$/;
const SESSION_ID = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const EVIDENCE = /^\.workflow\/polydesk-inbox\/[0-9a-f]{64}\.md$/;
const isSourceName = (arg: string): boolean => /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(arg) && arg !== "main";
const isAnyText = (): boolean => true;

/** 参数的个数、顺序与内容都要相符。链接只读，review 不带重算匹配的参数，也没有入库的命令：入库由主书桌的 Agent 在用户确认后执行。 */
const MAESTRO_SHAPES: ReadonlyArray<readonly ArgRule[]> = [
  ["--version"],
  ["workspace", "identity", "init"],
  ["workspace", "list", "--json"],
  ["workspace", "link", path.isAbsolute, "--name", "main", "--share", "spec,knowhow,domain"],
  ["workspace", "link", path.isAbsolute, "--name", isSourceName, "--share", "knowhow,domain"],
  ["search-daemon", "stop"],
  ["session", "list", "--json"],
  ["session", "open", /^[^-]/, "--id", INBOX_ID, "--participant", "polydesk", "--json"],
  ["knowledge", "review", SESSION_ID, "--json"],
  ["kg", "sync"],
];
const isKgSync = ([command]: readonly string[]): boolean => command === "kg";
const STAGE_HEAD: readonly ArgRule[] = [
  "knowledge", "stage", "--session", INBOX_ID, "--content-file", EVIDENCE, "--evidence", isAnyText, "--action", "propose",
];
const STAGE_TAIL: readonly ArgRule[] = ["--json", /^(spec|knowhow)$/, "--", isAnyText];

export class MaestroCommandNotAllowedError extends Error {
  constructor(args: readonly string[]) {
    super(`不允许执行的 maestro 命令：maestro ${args.join(" ")}`);
    this.name = "MaestroCommandNotAllowedError";
  }
}

const matchesShape = (args: readonly string[], shape: readonly ArgRule[]): boolean =>
  args.length === shape.length && shape.every((rule, index) => {
    if (typeof rule === "string") return args[index] === rule;
    return typeof rule === "function" ? rule(args[index]) : rule.test(args[index]);
  });

/** 分类、类型与关键词可以省略，顺序固定；证据必须就是正文文件的第 1 行。 */
function isStage(args: readonly string[]): boolean {
  const rest = args.slice(STAGE_HEAD.length);
  for (const option of ["--category", "--type", "--keywords"]) if (rest[0] === option) rest.splice(0, 2);
  return matchesShape(args.slice(0, STAGE_HEAD.length), STAGE_HEAD) && args[7] === `${args[5]}:1` && matchesShape(rest, STAGE_TAIL);
}

/**
 * 项目根目录外面还有 Git 仓库时，kg sync 会把索引写到那里，写明项目目录之后又按外层仓库列文件，一个子仓的代码都收不到，
 * 所以同时不让 git 向上找（0.5.91 实测）。
 */
const kgSyncEnv = (cwd: string): NodeJS.ProcessEnv => ({ MAESTRO_PROJECT_ROOT: cwd, GIT_CEILING_DIRECTORIES: path.dirname(cwd) });

function maestroEnv(source: NodeJS.ProcessEnv, args: readonly string[], cwd: string): NodeJS.ProcessEnv {
  const kept = Object.entries(withoutGitEnv(source)).filter(([name]) => !REMOVED_MAESTRO_ENV.has(name));
  return { ...Object.fromEntries(kept), LC_ALL: "C", ...(isKgSync(args) ? kgSyncEnv(cwd) : {}) };
}

/** 目录不存在时 spawn 也报 ENOENT，会被误认为找不到 maestro。 */
async function describeBadCwd(cwd: string): Promise<string | null> {
  try {
    return (await stat(cwd)).isDirectory() ? null : `不是目录：${cwd}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error);
    return code === "ENOENT" ? `目录不存在：${cwd}` : `无法访问目录 ${cwd}：${code}`;
  }
}

function describeMaestroFailure(args: readonly string[], outcome: ProcessOutcome): string {
  if (outcome.spawnError?.code === "ENOENT") return "Paseo daemon 的 PATH 中找不到 maestro（可能与终端中的 PATH 不同）";
  // 只写子命令，参数中的路径与标题可能很长
  const command = `maestro ${args.slice(0, 2).join(" ")}`;
  if (outcome.spawnError) return `${command} 无法启动：${outcome.spawnError.message}`;
  if (outcome.timedOut) return `${command} 超时`;
  if (outcome.truncated) return `${command} 的输出不完整`;
  const code = outcome.code ?? `无，被 ${outcome.signal} 终止`;
  // 未捕获的异常在原因之后还有很长的堆栈，只取末尾就看不到原因
  const errorLine = `${outcome.stderr}\n${outcome.stdout}`.split(/\r?\n/).find((text) => text.includes("Error:"));
  const reason = errorLine?.trim().slice(0, 500) ?? (outcome.stderr.trim() || outcome.stdout.trim()).slice(-500);
  return `${command} 失败（退出码 ${code}）：${reason}`;
}

/** ELOOP、ENOTDIR 与参数过长（E2BIG）等由 spawn 直接抛出，不经 error 事件；这里一并当作无法启动。 */
async function runMaestro(spec: ProcessSpec): Promise<ProcessOutcome> {
  try {
    return await runProcess(spec);
  } catch (error) {
    const spawnError: NodeJS.ErrnoException = error instanceof Error ? error : new Error(String(error));
    return { code: null, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false, spawnError };
  }
}

/** 名额与 GitRunner 完全独立，maestro 挂起时不影响 Git 操作。调用的限制见 server/types.ts 中 MaestroRunner 的注释。 */
export function createMaestroRunner(options: {
  maestroPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  kgSyncTimeoutMs?: number;
  killGraceMs?: number;
} = {}): MaestroRunner {
  const slots = createSlots(2, 1); // 全部按查询申请，即最多 2 个并发
  const isUnsupported = (options.platform ?? process.platform) === "win32";

  const refused = (message: string, timedOut = false): MaestroResult => ({ ok: false, code: null, stdout: "", stderr: "", timedOut, message });

  async function execute(args: readonly string[], { cwd, deadline, signal }: Parameters<MaestroRunner["run"]>[1]): Promise<MaestroResult> {
    const badCwd = await describeBadCwd(cwd);
    if (badCwd !== null) return refused(badCwd);
    if (signal?.aborted) return refused("已取消，maestro 命令未执行");
    const timeoutMs = isKgSync(args) ? (options.kgSyncTimeoutMs ?? KG_SYNC_TIMEOUT_MS) : (options.timeoutMs ?? MAESTRO_TIMEOUT_MS);
    const outcome = await runMaestro({
      file: options.maestroPath ?? "maestro",
      args,
      cwd,
      env: maestroEnv(options.env ?? process.env, args, cwd),
      timeoutMs: Math.min(timeoutMs, Math.max(0, (deadline ?? Infinity) - Date.now())),
      killGraceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      maxBuffer: DEFAULT_MAX_BUFFER,
      needsFullOutput: true,
      signal,
    });
    const { stdout, stderr, timedOut, truncated } = outcome;
    const code = timedOut ? null : outcome.code;
    const ok = code === 0 && !truncated;
    return { ok, code, stdout, stderr, timedOut, message: ok ? "" : describeMaestroFailure(args, outcome) };
  }

  const run: MaestroRunner["run"] = async (args, runOptions) => {
    if (!isStage(args) && !MAESTRO_SHAPES.some((shape) => matchesShape(args, shape))) throw new MaestroCommandNotAllowedError(args);
    if (isUnsupported) return refused("Windows 上暂不支持对接 Maestro");
    if (isKgSync(args)) return execute(args, runOptions); // 不占名额，否则状态查询要等它几十秒；由 server/code-index.ts 保证同时只有 1 个
    if (!(await slots.acquire(false, runOptions.deadline))) return refused("已到截止时间，maestro 命令未执行", true);
    try {
      return await execute(args, runOptions);
    } finally {
      slots.release(false);
    }
  };

  let probe: { result: Promise<Done>; expiresAt: number } | null = null;

  return {
    run,
    available() {
      if (probe !== null && Date.now() < probe.expiresAt) return probe.result;
      const current: NonNullable<typeof probe> = {
        expiresAt: Infinity,
        result: run(["--version"], { cwd: os.tmpdir() }).then(({ ok, message }): Done => {
          if (ok) return { ok };
          current.expiresAt = Date.now() + MAESTRO_RETRY_MS;
          return { ok, message };
        }),
      };
      probe = current;
      return current.result;
    },
  };
}
