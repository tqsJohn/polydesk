// 服务端各模块之间的契约：只放类型，不放实现。实现文件见每段标题。
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  BlockedReason, BlockedRepo, DeskState, DiscoveredRepo, HeadInfo, JobKind, JobSnapshot, JobStep, KnowledgeEngine, KnowledgeSource,
  NeedsConfirm, RepoConfig,
} from "../shared/rpc";

export type PaseoApi = PluginHandlerContext["paseo"];

/** 检查类函数的统一返回：只有命令 exit 0、未超时、输出未截断才是 ok: true。 */
export type Checked<T> = { ok: true; value: T } | { ok: false; message: string };
/** 改动类函数的统一返回；message 是给用户看的中文说明。 */
export type Done = { ok: true } | { ok: false; message: string };

// ==== server/registry.ts ====
export interface DeskRecord {
  index: number; // 主书桌固定为 1
  name: string;
  state: DeskState;
  paseoWorkspaceId?: string;
  paseoProjectId?: string; // 由插件归入的 Paseo 项目，恢复时据此核对；归组之前登记的没有
  startTask?: { branch: string; starts: Array<{ repo: string; sha: string }> };
  viewing?: string; // 只看不改时正在查看的分支；重置、新建分支或继续开发之后没有
  archivedDirs?: string[]; // Paseo 记录的目录原文（workspaceDirectory），不做 realpath 或规范化
}
export interface PoolConfig {
  id: string; // "pool-" + 8 位小写十六进制
  name: string;
  rootDir: string; // 用户输入经 path.resolve 后的绝对路径，不做 realpath
  mainDeskName: string;
  deskPrefix: string;
  repos: RepoConfig[];
  syncFiles: string[];
  copyIgnoredFiles: string[]; // "<repo>/<相对路径>"
  cacheDirNames: string[];
  knowledgeEngine?: KnowledgeEngine; // 缺失即 "none"
  knowledgeSources?: KnowledgeSource[]; // 额外的只读知识来源，path 为绝对路径
  desks: DeskRecord[];
  createdAt: string;
  updatedAt: string;
}
export interface RegistryFile { schemaVersion: 1; registryId: string; pools: PoolConfig[] }

export interface Registry {
  /** 插件启动时调用一次；文件不存在视为空数据，不可读时记住原因。 */
  load(): Promise<void>;
  /** null 表示可用；否则为不可读的文件路径与原因。 */
  error(): { path: string; message: string } | null;
  /** 当前已落盘内容的深拷贝；不可读时 pools 为空数组。 */
  read(): RegistryFile;
  /** 串行读改写：fn 修改草稿 → schema 校验 → 同目录 .tmp + fsync + rename → 成功后替换内存副本。不可读或写入失败时 reject，内存与文件都不变。fn 内不得运行 git。 */
  mutate<T>(fn: (draft: RegistryFile) => T): Promise<T>;
}

// ==== server/paths.ts ====
export type PathRelation = "equal" | "inside" | "outside";
export interface DeskPaths { root: string; desk: string; repo(name: string): string }

// ==== server/owner.ts ====
export type OwnerState =
  | { kind: "own" } | { kind: "other"; registryId: string } | { kind: "missing" } | { kind: "unreadable"; message: string };

// ==== server/git/run.ts ====
export type GitCommandClass =
  | "query" // 本地查询，超时 5s
  | "network" // fetch，超时 60s
  | "mutate" // switch、worktree add/unlock、update-ref、branch，超时 10 分钟
  | "remove"; // worktree remove，不设超时
/**
 * 不可恢复的改动之前的最后一次检查。runner 取得名额之后、启动进程之前调用一次；
 * 返回 ok: false 或抛错时不启动进程，释放名额，结果为 ok: false、code: null，message 取回调给出的说明。
 * 回调内只允许读取文件和执行 class 为 query 的命令；不得取主仓锁，不得执行 network、mutate、remove。
 * 检查通过之后可以做同一文件系统内的改名（不复制、不删除），仍不得取锁或执行其他命令。
 * 加锁顺序：书桌锁 → 主仓锁 → 长命令名额 → 查询名额。
 * 长命令（network、mutate、remove）最多占 3 个名额，总数 5 个，查询始终有名额可用，查询本身也不等待别的资源，
 * 所以占着长命令名额等查询不会死锁；在回调里再申请长命令名额或主仓锁就会死锁。
 */
export type BeforeStart = () => Promise<Done>;
export interface GitRunOptions {
  cwd: string; // 以 `git -C <cwd>` 传入
  class: GitCommandClass;
  /**
   * 截止时刻（Date.now() 毫秒）。到点仍未取得名额的命令不再启动，按超时返回，不论 class。
   * 已启动的查询到点也按超时结束；network、mutate、remove 一旦启动就不因 deadline 终止。
   * beforeStart 执行期间到点的由回调自己检查。
   */
  deadline?: number;
  /** 除 0 以外也算成功的退出码，如 check-ignore 与 merge-base --is-ancestor 的 1。 */
  okExitCodes?: readonly number[];
  /** 只用于 network、mutate、remove；class 为 query 时不得传，否则占着查询名额等查询也会死锁。 */
  beforeStart?: BeforeStart;
}
export interface GitResult {
  ok: boolean; // 退出码为 0 或在 okExitCodes 中，且未超时、未截断
  code: number | null; // 没有启动进程、超时或被信号终止时都为 null，不能用它判断 beforeStart 是否通过
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  message: string; // ok 为 false 时的中文说明，已翻译 index.lock / EPERM / EBUSY；beforeStart 没有通过时为它给出的说明
}
export interface GitRunner {
  run(args: readonly string[], options: GitRunOptions): Promise<GitResult>;
  /** 启动时执行一次 git --version 并缓存。supported 为 false 表示低于 2.38 或无法识别。 */
  version(): Promise<{ supported: boolean; text: string }>;
}

/**
 * maestro 与 git 共用进程执行代码，名额各自独立：最多 2 个并发，不占 GitRunner 的 5 个名额，也不提供 beforeStart。
 * kg sync 除外：它最长 10 分钟，不占名额，只由 server/code-index.ts 在后台逐个调用。
 * 加锁顺序：书桌锁 → knowledge 队列 → maestro 名额。其余单条最长 15 秒，所以不得在持有 git 名额、主仓锁，或在 registry.mutate、beforeStart 的回调中调用。
 */
export interface MaestroResult {
  ok: boolean; // 退出码为 0，且未超时、输出完整
  code: number | null; // 没有启动进程、超时或被信号终止时为 null
  stdout: string;
  stderr: string;
  timedOut: boolean; // 含到 deadline 仍未启动的
  message: string; // ok 为 false 时的中文说明
}
export interface MaestroRunner {
  /** 找得到并能执行。成功后一直缓存，失败的结果保留 30 秒。 */
  available(): Promise<Done>;
  /** args 不在白名单时 reject；其余失败都由返回值说明。deadline 为 Date.now() 毫秒，到点仍在运行的命令会被终止；signal 触发时也是，返回时进程组已经结束。 */
  run(args: readonly string[], options: { cwd: string; deadline?: number; signal?: AbortSignal }): Promise<MaestroResult>;
}

// ==== server/locks.ts ====
/** 同 key 的任务依次执行；用于主仓锁（key = git common dir）、同一池的 register-workspaces 与链接知识（key = knowledge:<poolId>）。 */
export interface KeyedQueue { run<T>(key: string, task: () => Promise<T>): Promise<T> }
export type DeskOperation = JobKind | "register-workspaces" | "unregister";
export interface DeskLockHolder { operation: DeskOperation; signature: string; jobId?: string }
export interface DeskLease { setJobId(jobId: string): void; release(): void } // release 可重复调用
export interface DeskLocks {
  /** 不等待：已被占用时返回 null。deskKey = `${poolId}/${deskName}` */
  tryAcquire(deskKey: string, holder: { operation: DeskOperation; signature: string }): DeskLease | null;
  holder(deskKey: string): DeskLockHolder | null;
}

// ==== server/jobs.ts ====
export interface JobAbort { blockedReason?: BlockedReason; needsConfirm?: NeedsConfirm[]; lastFetchAt?: string }
export interface JobControl {
  /** 按 desk + repo 查找并更新 step；不存在则追加。书桌级结果用 addDeskStep。 */
  step(key: { desk: string; repo?: string }, patch: Partial<Omit<JobStep, "desk" | "repo">>): void;
  /** 追加一条不带 repo 的 step；同一书桌可有多条。 */
  addDeskStep(step: Omit<JobStep, "repo">): void;
  /** 同上，用于需要较长时间的：返回的函数更新这一条。 */
  trackDeskStep(step: Omit<JobStep, "repo">): (patch: Pick<JobStep, "status" | "message">) => void;
  /** 中止：status 为 failed，仍为 pending / running 的 step 改为 skipped。之后 run 应立即返回。 */
  abort(reason: JobAbort): void;
}
export interface JobSpec {
  kind: JobKind;
  poolId: string;
  steps: JobStep[];
  leases: readonly DeskLease[];
  run(job: JobControl): Promise<void>; // 抛错时未完成的 step 记为 failed，message 为错误说明
}
export interface Jobs {
  /** 立即返回 jobId，并对每个 lease 调用 setJobId；run 在下一个微任务开始。结束顺序：run 完成 → 释放全部 lease → 推送结束快照。 */
  start(spec: JobSpec): string;
  /** 该系统还没有结束的 job，按开始的顺序。 */
  running(poolId: string): string[];
  get(jobId: string): JobSnapshot | null; // 结束后保留最终快照，直到插件进程退出
  /** 立即推送一次完整快照，之后每次变化都推送；找不到 job 时推送 { jobId, status: "lost", steps: [] }。 */
  watch(jobId: string, push: (snapshot: JobSnapshot) => void): () => void;
}

// ==== server/code-index.ts ====
/** 在后台更新代码索引，进度是 kind 为 index 的 job，不占工作区锁。 */
export interface CodeIndex {
  /** 代码改变之后调用。只排队，不等它完成，不抛错；按项目当时的设置，知识引擎不是 maestro、没有 .workflow 目录或已在排队的不排。 */
  request(poolId: string, deskNames: readonly string[]): Promise<void>;
  /** 切换代码、删除工作区的目录、移除项目或不再使用 Maestro 时调用，reason 写在 job 中。返回时索引进程已经结束，留下的文件与失败记录也已清理。 */
  cancel(deskKey: string, reason: string): Promise<void>;
  /** 插件停用时调用：终止全部，之后不再接受请求。 */
  stop(): Promise<void>;
  /** 该项目最近一次失败的 job；失败的工作区之后都已成功、删除或 forget 的就没有。 */
  failedJob(pool: PoolConfig): string | undefined;
  /** 用户已看过这些失败的 job，不再由 failedJob 给出。不是失败的索引时什么都不做。 */
  forget(jobIds: readonly string[]): void;
}

// ==== server/git/repo.ts ====
export interface WorktreeEntry { path: string; head: string | null; branch: string | null; locked: string | null }
export type MountState =
  | { kind: "ready" }
  | { kind: "missing"; registeredHead: string | null; registered: boolean } // 目录不存在；registered 为 false 即既无登记也无目录
  | { kind: "interrupted_add"; registeredHead: string | null; dirExists: boolean } // 登记 locked 且原因为 "initializing"
  | { kind: "unsupported"; message: string }; // 其余组合，返回 check_failed 且不做改动
export type GitOperation = "rebase" | "merge" | "cherry-pick" | "revert" | "bisect";
export interface RepoInspection {
  headSha: string;
  branch: string | null; // null 即 detached
  dirtyFiles: number;
  upstream: "tracking" | "none" | "gone" | null; // detached 时为 null
  ahead: number;
  behind: number;
  behindBase?: number; // 总是相对 defaultRef；defaultRef 不能解析或没有读到时没有这个键
  detachedCommits: number; // rev-list --count HEAD --not --branches --tags --remotes
  unpushedCommits: number; // HEAD 上不在任何远端分支中的提交，与 upstream 无关
  operations: GitOperation[];
  hiddenEntries: string[]; // skip-worktree 与 assume-unchanged 条目
}
/** 占着该分支的工作区：已检出，或正在对它 rebase、bisect。path 为该工作区的根目录。 */
export interface BranchHolder { branch: string; path: string }
/** 本地与远端同名的合为一项；两个 sha 至少有一个。committedAt 取两者中较新的。 */
export interface BranchRef { name: string; localSha?: string; remoteSha?: string; committedAt: string }
/** hookError 非空时已经切换完成，只是仓库自己的 post-checkout hook 报错，内容为它的输出。 */
export interface Switched { hookError: string | null }
export interface RescueRef { ref: string; sha: string; desk: string; createdAt: string; subject: string }
export interface GitRepo {
  commonDir(repoPath: string): Promise<Checked<string>>;
  checkToplevel(repoPath: string, deadline?: number): Promise<Done>;
  // 发现与主干
  probeDefaultRef(mainRepo: string): Promise<string | null>; // origin/HEAD → origin/main → origin/master
  listCandidateRefs(mainRepo: string): Promise<Checked<string[]>>;
  validateDefaultRef(mainRepo: string, ref: string): Promise<Done>;
  hasInitializedSubmodule(repoPath: string, deadline?: number): Promise<Checked<boolean>>;
  // 命名
  checkBranchName(name: string): Promise<Done>;
  checkDeskNameAsRef(name: string): Promise<Checked<boolean>>;
  /** 返回与 name 冲突的本地分支（同名或互为上下级）；没有则为 null。 */
  findBranchConflict(mainRepo: string, name: string): Promise<Checked<string | null>>;
  /** 在 defaultRef 所属的远端中查，只读本机记录，所以要先 fetch。返回 <远端>/<分支>；没有冲突或没有远端时为 null。 */
  findRemoteBranchConflict(mainRepo: string, defaultRef: string, name: string): Promise<Checked<string | null>>;
  // 分支
  /** 判断分支是否被占用只用这一个函数。rebase 期间 git worktree list 把该工作区列为 detached，update-ref 也不拦，所以还要读登记目录。 */
  listBranchHolders(mainRepo: string, deadline?: number): Promise<Checked<BranchHolder[]>>;
  /** remote 为 null 时只列本地分支。只读本机记录。 */
  listBranchRefs(mainRepo: string, remote: string | null, deadline?: number): Promise<Checked<BranchRef[]>>;
  /** left 多出的提交数为 ahead，right 多出的为 behind。 */
  countDivergence(repoPath: string, left: string, right: string, deadline?: number): Promise<Checked<{ ahead: number; behind: number }>>;
  // 查询
  listWorktrees(mainRepo: string, deadline?: number): Promise<Checked<WorktreeEntry[]>>;
  classifyMount(deskRepo: string, entries: WorktreeEntry[], deadline?: number): Promise<Checked<MountState>>;
  inspect(repoPath: string, defaultRef: string, deadline?: number): Promise<Checked<RepoInspection>>;
  resolveCommit(repoPath: string, rev: string): Promise<Checked<string | null>>; // 不是有效提交时 value 为 null
  isAncestor(repoPath: string, ancestor: string, descendant: string): Promise<Checked<boolean>>;
  isIgnored(repoPath: string, relativePath: string): Promise<Checked<boolean>>;
  listTrackedDirs(repoPath: string, deadline?: number): Promise<Checked<string[]>>; // 不含仓的根目录
  listIgnored(repoPath: string, deadline?: number): Promise<Checked<{ files: string[]; dirs: string[] }>>; // dirs 不带结尾斜杠
  // 改动（只在 job 或 rescue.resolve 中调用）。beforeStart 原样传给执行改动的那一条命令
  addWorktree(mainRepo: string, deskRepo: string, defaultRef: string): Promise<Done>;
  unlockWorktree(mainRepo: string, deskRepo: string): Promise<Done>;
  removeWorktree(mainRepo: string, deskRepo: string, beforeStart?: BeforeStart): Promise<Done>;
  switchDetach(deskRepo: string, ref: string, beforeStart?: BeforeStart): Promise<Checked<Switched>>;
  /** 切到已有的本地分支。 */
  switchExisting(deskRepo: string, branch: string, beforeStart?: BeforeStart): Promise<Checked<Switched>>;
  /** 从 <remote>/<branch> 建立同名的本地分支并切换。第二步失败会留下该分支，重试时按本地已有处理。 */
  switchTrack(deskRepo: string, branch: string, remote: string, beforeStart?: BeforeStart): Promise<Checked<Switched>>;
  /** 把没有被占用的本地分支从 from 移到 to；调用方已确认 to 包含 from。本地分支已不在 from 时失败，不改动。 */
  fastForwardBranch(mainRepo: string, branch: string, from: string, to: string): Promise<Done>;
  switchCreate(deskRepo: string, branch: string, startSha: string, beforeStart?: BeforeStart): Promise<Done>;
  // rescue ref
  writeRescueRef(repoPath: string, desk: string, stamp: string, sha: string): Promise<Done>;
  listRescueRefs(mainRepo: string): Promise<Checked<RescueRef[]>>;
  isRescueRedundant(mainRepo: string, sha: string, defaultRef: string, deadline?: number): Promise<boolean>; // 命令成功且计数为 0 才为 true
  deleteRescueRef(mainRepo: string, ref: string, sha: string, beforeStart?: BeforeStart, deadline?: number): Promise<Done>; // 自动删除时必传 beforeStart，在同步 RPC 中另传 deadline；用户明确删除时只传 deadline
  createBranch(mainRepo: string, name: string, sha: string, deadline?: number): Promise<Done>;
}

// ==== server/git/fetch.ts ====
export interface FetchTarget { mainRepo: string; defaultRef: string }
export type FetchOutcome = { status: "fetched" } | { status: "skipped" } | { status: "failed"; message: string };
export type FetchPlan =
  | { kind: "skip" } // defaultRef 在 refs/heads/ 下
  | { kind: "reject"; message: string } // 按 fetch 失败处理
  | { kind: "run"; remote: string; args: string[] };
export interface GitFetcher {
  /** 同一 common dir 正在 fetch 时共用那一次的结果；持有主仓锁执行。 */
  fetch(target: FetchTarget): Promise<FetchOutcome>;
  /** 规格 4.1「全局 Fetch」的取法；跳过的仓不计，任一仓未知则为 undefined。 */
  lastFetchAt(targets: readonly FetchTarget[]): Promise<string | undefined>;
  /** 拆除预检用：不计跳过的仓，全部仓在本进程内最近一次 fetch 成功才为 true；没有需要 fetch 的仓时为 true。 */
  isFresh(targets: readonly FetchTarget[]): Promise<boolean>;
}

// ==== server/paseo.ts ====
export interface DeskWorkspace { workspaceId: string; directory: string; relation: "equal" | "inside"; background: boolean }
export interface DeskActivity {
  activeAgents: Array<{ agentId: string; title: string | null; cwd: string }>; // running 或 pendingPermissions 非空
  terminals: Array<{ id: string; name: string; cwd: string }>;
  services: Array<{ scriptName: string; workspaceId: string; directory: string }>;
  workspaces: DeskWorkspace[];
}

// ==== server/desk-ops.ts（入口与守卫）====
export interface ServerDeps {
  dataDir: string;
  now(): Date;
  registry: Registry;
  runner: GitRunner;
  maestro: MaestroRunner;
  repo: GitRepo;
  fetcher: GitFetcher;
  deskLocks: DeskLocks;
  poolQueue: KeyedQueue;
  jobs: Jobs;
  codeIndex: CodeIndex;
}
export interface DeskContext { pool: PoolConfig; desk: DeskRecord; paths: DeskPaths; isMain: boolean; deskKey: string }

// ==== server/safety.ts ====
export interface RepoGate { repo: string; inspection: RepoInspection | null; blocked: BlockedRepo | null }
export interface GitPrecheck {
  gates: RepoGate[];
  heads: HeadInfo[];
  blockedRepos: BlockedRepo[];
  blockedReason: BlockedReason | null; // blockedRepos 第一项的 reason
}
export type DiscoveredRepos = DiscoveredRepo[];
