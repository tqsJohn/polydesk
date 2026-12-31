// 安全拆除：预检与执行共用一个 RPC，不带 confirmedHeads 时只预检。执行时先取书桌锁，一直持有到 job 结束。
//
// 中止只有两种结果，由 touched（是否已改动过任何子仓）决定：
//   没有改动过 → state 恢复为归档前的值，书桌可以照常使用，也可以重新拆除
//   已经改动过 → state 保持 removing，只能继续拆除，再次执行会重新做全部检查
//
// git worktree remove 不检查被忽略的文件与新提交，执行后无法撤销，所以同样的检查做三次：
// 执行调用的预检、job 开头，以及移除每个仓时取得主仓锁与名额之后。
//
// 引擎为 maestro 时，.workflow 只改名移入隔离区，不删除：job 开头先收集经验；子仓的在它最后一次检查通过之后、移除之前移走，
// 没有全部移走就不移除该仓；书桌自己的在全部子仓移除之后移走。改名之前就置 touched，所以改名失败时，
// 即使没有实际改动，state 也停在 removing。
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readdir, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { BlockedReason, BlockedRepo, NeedsConfirm, removeDeskRpc, RepoConfig } from "../../shared/rpc";
import { createBackup, listBackups } from "../backup";
import { utcStamp } from "../data-dir";
import { detachStaleMount, moveToQuarantine } from "../desk-files";
import { removeDefaultIgnoreFile } from "../code-index";
import { busyResponse, findDeskByName, guardWrite } from "../desk-ops";
import { readDeskMounts } from "../health";
import { type IgnoredInspection, inspectIgnored, sameAsMain } from "../ignored-files";
import { stopSearchDaemon } from "../knowledge-adapter";
import { collectFromDesk } from "../knowledge-inbox";
import { cleanDeskLegacyFiles } from "../legacy-files";
import { comparePath } from "../paths";
import { archiveWorkspace, readDeskActivity } from "../paseo";
import { RegistryUnavailableError } from "../registry";
import {
  activityConfirmations, checkFailedMessage, compareHeads, findAlias, gitConfirmations, inspectDesk, newGitConfirmations,
} from "../safety";
import type {
  Checked, DeskActivity, DeskContext, DeskLease, DeskLockHolder, DeskRecord, DeskWorkspace, Done, GitPrecheck, JobAbort, JobControl,
  MountState, PaseoApi, PoolConfig, ServerDeps,
} from "../types";
import { assertSyncFileLocations, InputError } from "../validate";
import { reopenDirectory } from "./workspaces";

type RemoveInput = RpcInput<typeof removeDeskRpc>;
type RemoveOutput = RpcOutput<typeof removeDeskRpc>;
type Heads = GitPrecheck["heads"];
type UsableMount = Exclude<MountState, { kind: "unsupported" }>;

/** 同步 RPC 总预算 20 秒，留 2 秒给预检之外的部分。 */
const PRECHECK_BUDGET_MS = 18_000;
const OPERATION = { operation: "remove", signature: "remove" } as const;
const EMPTY = {
  blockedRepos: [], heads: [], terminals: [], services: [], ignoredFiles: [], ignoredDirs: [], otherWorkspaces: [], archived: [],
};
const NO_ACTIVITY: DeskActivity = { activeAgents: [], terminals: [], services: [], workspaces: [] };

const refuse = (blockedReason: BlockedReason): RemoveOutput => ({ ok: false, blockedReason, ...EMPTY });
const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? String(error);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const mainRepoPath = (pool: PoolConfig, repo: string): string => path.join(pool.rootDir, pool.mainDeskName, repo);

// ---- 检查 ----

/** isMoved 的目录改名移入隔离区，其余的随子仓删除。告诉用户的与实际执行的都以它为准。 */
interface IgnoredList { files: string[]; dirs: Array<IgnoredInspection["dirs"][number] & { isMoved?: boolean }> }

interface Inspection {
  /** 不能处理的子仓不在其中，而在 blockedRepos 中；blockedReason 为 null 时即全部子仓。 */
  mounts: Array<{ repo: RepoConfig; mount: UsableMount }>;
  git: GitPrecheck;
  ignored: IgnoredList;
  blockedRepos: BlockedRepo[];
  blockedReason: BlockedReason | null;
}

/** 子仓中要移走而不是随子仓删除的忽略目录，路径为 "<repo>/<相对路径>"。缓存目录照旧直接删除。 */
function isWorkflowDir({ knowledgeEngine, cacheDirNames }: PoolConfig, dir: string): boolean {
  return knowledgeEngine === "maestro" && dir.split("/")[1] === ".workflow" && !cacheDirNames.includes(path.posix.basename(dir));
}

/** 拆除在复位的检查之外多做的部分，经 inspectDesk 的 extra 执行；通过检查的仓的忽略清单留在 ignored 中。 */
function createRemovalExtra(deps: ServerDeps, ctx: DeskContext, deadline?: number) {
  const ignored = new Map<string, IgnoredList>();
  async function extra({ name: repo }: RepoConfig): Promise<BlockedRepo | null> {
    const deskRepo = ctx.paths.repo(repo);
    const submodule = await deps.repo.hasInitializedSubmodule(deskRepo, deadline);
    if (!submodule.ok) return { repo, reason: "check_failed", message: submodule.message };
    if (submodule.value) return { repo, reason: "submodule", message: "含已初始化的 submodule，不支持删除" };
    const inspected = await inspectIgnored(deps, {
      repoName: repo, mainRepo: mainRepoPath(ctx.pool, repo), deskRepo, cacheDirNames: ctx.pool.cacheDirNames, deadline,
    });
    if (!inspected.ok) return { repo, reason: "check_failed", message: inspected.message };
    const { nestedRepos } = inspected.value;
    if (nestedRepos.length > 0) return { repo, reason: "nested_repo", message: `嵌套了其他 Git 仓库：${nestedRepos.join("、")}` };
    const { files, dirs } = inspected.value;
    ignored.set(repo, { files, dirs: dirs.map((dir) => (isWorkflowDir(ctx.pool, dir.path) ? { ...dir, isMoved: true } : dir)) });
    return null;
  }
  return { extra, ignored };
}

/** 该仓不能处理的原因；可以处理时为 null。工作区完整的由 inspectDesk 继续检查。 */
async function mountProblem(ctx: DeskContext, repo: string, state: Checked<MountState>): Promise<string | null> {
  if (!state.ok) return state.message;
  switch (state.value.kind) {
    case "ready":
      return null;
    case "unsupported":
      return `${state.value.message}。请先手动处理（移走残留目录或解除锁定），再继续删除`;
    default:
      return findAlias(ctx, repo); // 不经过 inspectDesk，须自己排除指向别处书桌的 symlink
  }
}

/** 对全部子仓的检查，预检与 job 内的复查共用。目录缺失不是失败，执行时只清除登记。 */
async function inspectForRemoval(deps: ServerDeps, ctx: DeskContext, deadline?: number): Promise<Inspection> {
  const { pool, desk } = ctx;
  const [states] = (await readDeskMounts(deps, pool, [desk], deadline ?? Infinity)).values();
  const mounts: Inspection["mounts"] = [];
  const unusable: BlockedRepo[] = [];
  for (const [index, { repo, state }] of states.entries()) {
    const problem = await mountProblem(ctx, repo, state);
    if (problem !== null) unusable.push({ repo, reason: "check_failed", message: problem });
    else if (state.ok && state.value.kind !== "unsupported") mounts.push({ repo: pool.repos[index], mount: state.value });
  }
  const complete = mounts.flatMap(({ repo, mount }) => (mount.kind === "ready" ? [repo] : []));
  const { extra, ignored } = createRemovalExtra(deps, ctx, deadline);
  const git = await inspectDesk(deps, ctx, complete, { deadline, extra });
  const lists = complete.flatMap(({ name }) => ignored.get(name) ?? []);
  const blockedRepos = [...unusable, ...git.blockedRepos];
  return {
    mounts,
    git,
    ignored: { files: lists.flatMap(({ files }) => files), dirs: lists.flatMap(({ dirs }) => dirs) },
    blockedRepos,
    blockedReason: blockedRepos[0]?.reason ?? null,
  };
}

/** 没有确认过的忽略内容。缓存目录可以直接删除，不需要确认；但确认时会移走、现在会删除的，不论是不是缓存都算没有确认过。 */
function unconfirmedIgnored({ files, dirs }: Inspection["ignored"], confirmed: Partial<RemoveInput>): string[] {
  const { confirmedIgnoredFiles = [], confirmedIgnoredDirs = [], confirmedMovedDirs = [] } = confirmed;
  const demoted = dirs.filter(({ path: dir, isMoved }) => !isMoved && confirmedMovedDirs.includes(dir));
  const unseen = dirs.filter((dir) => !dir.isCache && !confirmedIgnoredDirs.includes(dir.path) && !demoted.includes(dir));
  return [
    ...files.filter((file) => !confirmedIgnoredFiles.includes(file)),
    ...unseen.map(({ path: dir }) => dir),
    ...demoted.map(({ path: dir }) => `${dir}（确认时会移到待清理目录，现在会直接删除）`),
  ];
}

/** 会随子仓删除、需要确认的目录中有哪些文件；缓存与移走的不在其中。 */
const deletedEntries = ({ dirs }: IgnoredList): Map<string, string[]> =>
  new Map(dirs.flatMap(({ path: dir, entries, isMoved }) => (entries === null || isMoved ? [] : [[dir, entries]])));

/** 只看有哪些文件：服务会不断改写已有的文件，不能因此一直要求重新确认。 */
const markOf = (entries: readonly string[]): string => createHash("sha256").update(entries.join("\0")).digest("hex");

function toDirInfo({ path: dir, sizeBytes, isCache, isMoved, entries }: IgnoredList["dirs"][number]): RemoveOutput["ignoredDirs"][number] {
  if (isMoved) return { path: dir, sizeBytes, isCache, isMoved };
  return { path: dir, sizeBytes, isCache, ...(entries === null ? {} : { mark: markOf(entries) }) };
}

const NEW_ENTRIES_SHOWN = 5;

/** 执行调用检查之后，已确认的目录中新出现的文件。减少的不算：服务结束时会删除自己的临时文件。 */
function newEntries({ approvedEntries, confirmed }: RemoveRun, ignored: IgnoredList): string[] {
  const added = [...deletedEntries(ignored)].flatMap(([dir, entries]) => {
    if (!confirmed.confirmedIgnoredDirs?.includes(dir)) return []; // 整个目录都没有确认过，由 unconfirmedIgnored 列出
    const approved = new Set(approvedEntries.get(dir));
    return entries.filter((entry) => !approved.has(entry)).map((entry) => `${dir}/${entry}`);
  });
  if (added.length <= NEW_ENTRIES_SHOWN) return added;
  return [`${added.slice(0, NEW_ENTRIES_SHOWN).join("、")} 等 ${added.length} 个文件`];
}

// ---- 预检 ----

/** 到 deadline 仍没有结果时返回 expired，不再等待。 */
async function withDeadline<T>(deadline: number, task: Promise<T>, expired: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(expired), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([task, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

interface Freshness { stale: boolean; lastFetchAt?: string }

/** 查不到时按过时处理，由用户确认。 */
async function readFreshness(deps: ServerDeps, pool: PoolConfig): Promise<Freshness> {
  const targets = pool.repos.map(({ name, defaultRef }) => ({ mainRepo: mainRepoPath(pool, name), defaultRef }));
  try {
    const [fresh, lastFetchAt] = await Promise.all([deps.fetcher.isFresh(targets), deps.fetcher.lastFetchAt(targets)]);
    return { stale: !fresh, lastFetchAt };
  } catch (error) {
    console.warn("读取上次获取远端更新的时间失败", error);
    return { stale: true };
  }
}

interface Precheck {
  found: Inspection;
  activity: DeskActivity;
  stale: boolean;
  /** 输出中的清单，执行调用被拒绝时也要带上。 */
  seen: Omit<RemoveOutput, "ok">;
}

/** 只读。有硬拦截时返回 refusal，即给用户的结果。 */
async function precheck(deps: ServerDeps, paseo: PaseoApi, ctx: DeskContext): Promise<{ refusal: RemoveOutput } | Precheck> {
  const guarded = await guardWrite(deps, ctx.pool);
  if (guarded !== null) return { refusal: refuse(guarded) };
  if (ctx.isMain) return { refusal: refuse("main_desk") };

  const deadline = Date.now() + PRECHECK_BUDGET_MS;
  const [found, queried, { stale, lastFetchAt }] = await Promise.all([
    inspectForRemoval(deps, ctx, deadline),
    withDeadline<Checked<DeskActivity>>(deadline, readDeskActivity(paseo, ctx.paths.desk), { ok: false, message: "查询 Paseo 的活动超时" }),
    withDeadline<Freshness>(deadline, readFreshness(deps, ctx.pool), { stale: true }),
  ]);
  const activity = queried.ok ? queried.value : NO_ACTIVITY;
  const seen: Precheck["seen"] = {
    lastFetchAt,
    blockedRepos: found.blockedRepos,
    heads: found.git.heads,
    terminals: activity.terminals,
    services: activity.services,
    ignoredFiles: found.ignored.files,
    ignoredDirs: found.ignored.dirs.map(toDirInfo),
    otherWorkspaces: activity.workspaces
      .filter(({ relation }) => relation === "inside")
      .map(({ workspaceId, directory }) => ({ workspaceId, directory })),
    archived: [],
    ...(ctx.pool.knowledgeEngine === "maestro" ? { movesWorkflow: true } : {}),
  };
  const activityReason = queried.ok ? (activity.activeAgents.length > 0 ? "active_agent" : null) : "check_failed";
  const blockedReason = found.blockedReason ?? activityReason;
  if (blockedReason === null) return { found, activity, stale, seen };
  const message = checkFailedMessage(blockedReason, found.blockedRepos, queried);
  return { refusal: { ok: false, blockedReason, ...(message === undefined ? {} : { message }), ...seen } };
}

/** 只做预检时 confirmed 为空，得到全部待确认项。 */
function pendingConfirmations({ found, activity, stale, seen }: Precheck, confirmed: Partial<RemoveInput>): NeedsConfirm[] {
  const { confirmedHeads = [], confirmedWorkspaceIds = [], confirmStaleBase = false, confirmedDirMarks } = confirmed;
  const isChanged = ({ path: dir, mark }: RemoveOutput["ignoredDirs"][number]): boolean =>
    confirmedDirMarks !== undefined && mark !== undefined && !confirmedDirMarks.some((item) => item.path === dir && item.mark === mark);
  const needs = [...gitConfirmations(found.git.heads, confirmedHeads), ...activityConfirmations(activity, confirmed)];
  if (unconfirmedIgnored(found.ignored, confirmed).length > 0 || seen.ignoredDirs.some(isChanged)) needs.push("ignored_files");
  if (seen.otherWorkspaces.some(({ workspaceId }) => !confirmedWorkspaceIds.includes(workspaceId))) needs.push("other_workspaces");
  if (stale && !confirmStaleBase) needs.push("stale_base");
  return needs;
}

// ---- 入口 ----

/** 只做预检的调用传 "preview"，不与任何执行请求相同，书桌忙时一律为 desk_busy。 */
function busyOutput(holder: DeskLockHolder, isPreview: boolean): RemoveOutput {
  const busy = busyResponse(holder, isPreview ? { ...OPERATION, signature: "preview" } : OPERATION);
  return "jobId" in busy ? { ok: true, jobId: busy.jobId, ...EMPTY } : { ok: false, ...busy, ...EMPTY };
}

export async function removeDesk(deps: ServerDeps, paseo: PaseoApi, input: RemoveInput): Promise<RemoveOutput> {
  const { poolId, deskName, confirmedHeads } = input;
  if (deps.registry.error() !== null) return refuse("registry_error");
  if (!deps.registry.read().pools.some(({ id }) => id === poolId)) throw new InputError("项目不存在，可能已被删除，请刷新页面");
  const ctx = findDeskByName(deps, poolId, deskName);
  if (ctx === null) throw new InputError(`找不到工作区 ${deskName}，可能已经删除，请刷新页面`);
  const holder = deps.deskLocks.holder(ctx.deskKey);
  if (holder !== null) return busyOutput(holder, confirmedHeads === undefined);

  if (confirmedHeads === undefined) {
    const checked = await precheck(deps, paseo, ctx);
    if ("refusal" in checked) return checked.refusal;
    const needsConfirm = pendingConfirmations(checked, {});
    return { ok: true, ...(needsConfirm.length > 0 ? { needsConfirm } : {}), ...checked.seen };
  }

  // 从读取书桌到取锁之间没有 await，所以 ctx 就是取得锁时的记录
  const lease = deps.deskLocks.tryAcquire(ctx.deskKey, OPERATION);
  if (lease === null) return refuse("desk_busy");
  let ownedByJob = false;
  try {
    const output = await execute(deps, paseo, ctx, { ...input, confirmedHeads }, lease);
    ownedByJob = output.jobId !== undefined;
    return output;
  } finally {
    if (!ownedByJob) lease.release();
  }
}

// ---- 执行：归档 ----

async function updateDesk(deps: ServerDeps, { pool, desk }: DeskContext, change: (record: DeskRecord) => void): Promise<void> {
  await deps.registry.mutate((draft) => {
    const record = draft.pools.find(({ id }) => id === pool.id)?.desks.find(({ name }) => name === desk.name);
    if (!record) throw new Error(`记录中没有工作区 ${desk.name}`);
    change(record);
  });
}

function setArchivedDirs(record: DeskRecord, directories: readonly string[]): void {
  if (directories.length > 0) record.archivedDirs = [...new Set(directories)];
  else delete record.archivedDirs;
}

/** 可以用 open 恢复的目录，用 Paseo 记录的原文。open 会忽略后台 Workspace 而新建一个，所以不含只有后台 Workspace 的目录。 */
const restorableDirs = (workspaces: readonly DeskWorkspace[]): string[] =>
  workspaces.filter(({ background }) => !background).map(({ directory }) => directory);

/** 持有书桌锁时调用。返回 jobId 时，锁已交给 job。 */
async function execute(
  deps: ServerDeps,
  paseo: PaseoApi,
  ctx: DeskContext,
  input: RemoveInput & { confirmedHeads: Array<{ repo: string; headSha: string }> },
  lease: DeskLease,
): Promise<RemoveOutput> {
  const checked = await precheck(deps, paseo, ctx);
  if ("refusal" in checked) return checked.refusal;
  const { found, activity, seen } = checked;
  if (compareHeads(found.git, input.confirmedHeads) === "changed") return { ok: false, blockedReason: "head_changed", ...seen };
  const needsConfirm = pendingConfirmations(checked, input);
  if (needsConfirm.length > 0) return { ok: false, needsConfirm, ...seen };

  // 归档之前就记下 removing 与要恢复的目录：途中重启时仍知道该恢复哪些
  const { workspaces } = activity; // 子目录的都已确认；路径等于根目录的都算书桌 Workspace，不需要确认
  try {
    await updateDesk(deps, ctx, (record) => {
      record.state = "removing";
      setArchivedDirs(record, [...(ctx.desk.archivedDirs ?? []), ...restorableDirs(workspaces)]);
    });
  } catch (error) {
    if (error instanceof RegistryUnavailableError) return { ok: false, blockedReason: "registry_error", ...seen };
    throw new Error(`保存插件数据失败，未作任何改动：${errorText(error)}`);
  }

  const archived: RemoveOutput["archived"] = [];
  const affected: DeskWorkspace[] = []; // 已归档，或可能已经归档的
  for (const workspace of workspaces) {
    const { workspaceId, directory } = workspace;
    const { archivedAt, uncertain, message = "Paseo 未返回原因" } = await archiveWorkspace(paseo, workspaceId);
    archived.push({ workspaceId, archivedAt });
    if (archivedAt !== null || uncertain) affected.push(workspace);
    if (archivedAt !== null) continue;
    const undone = await undoArchive(deps, paseo, ctx, affected, `归档 ${directory} 的工作区失败：${message}`);
    return { ok: false, ...seen, ...undone, archived };
  }

  const jobId = deps.jobs.start({
    kind: "remove",
    poolId: ctx.pool.id,
    steps: ctx.pool.repos.map(({ name }) => ({ desk: ctx.desk.name, repo: name, status: "pending" })),
    leases: [lease],
    run: (job) => runRemove({
      deps, job, ctx, approved: found.git.heads, approvedEntries: deletedEntries(found.ignored), confirmed: input, touched: false,
    }),
  });
  return { ok: true, jobId, ...seen, archived };
}

/** 归档中止：当场恢复已归档的 Workspace 与 state。没有恢复成功的目录留在清单中，由 register-workspaces 再试。 */
async function undoArchive(
  deps: ServerDeps,
  paseo: PaseoApi,
  ctx: DeskContext,
  affected: readonly DeskWorkspace[],
  reason: string,
): Promise<{ blockedReason: BlockedReason; message: string }> {
  const { pool, desk, paths } = ctx;
  const target = { poolId: pool.id, deskName: desk.name, deskPath: paths.desk };
  const directories = new Set(restorableDirs(affected));
  const remaining = (desk.archivedDirs ?? []).filter((directory) => !directories.has(directory));
  for (const directory of directories) {
    const reopened = await reopenDirectory(deps, paseo, { ...target, directory });
    if (!reopened.ok) remaining.push(directory);
  }
  let message = reason;
  try {
    await updateDesk(deps, ctx, (record) => {
      record.state = desk.state;
      setArchivedDirs(record, remaining);
    });
  } catch (error) {
    message += `。恢复工作区状态失败，仍显示为删除未完成：${errorText(error)}`;
  }
  const activity = await readDeskActivity(paseo, paths.desk);
  const isActive = activity.ok && activity.value.activeAgents.length > 0;
  return { blockedReason: isActive ? "active_agent" : "check_failed", message };
}

// ---- job ----

interface RemoveRun {
  deps: ServerDeps;
  job: JobControl;
  /** 取得书桌锁时的记录，其中的 state 即归档前的值。 */
  ctx: DeskContext;
  /** 执行调用的预检结果，即用户已确认的 HEAD。 */
  approved: Heads;
  /** 执行调用检查时，已确认的目录中有哪些文件。 */
  approvedEntries: ReadonlyMap<string, readonly string[]>;
  confirmed: Partial<RemoveInput>;
  /** 是否执行过改动子仓的命令。启动之前就置为 true：命令失败时可能已删了一半。 */
  touched: boolean;
}

async function runRemove(run: RemoveRun): Promise<void> {
  try {
    const abort = await removeAll(run);
    if (abort === null) return;
    if (!run.touched) await restoreState(run);
    run.job.abort(abort);
  } catch (error) {
    if (!run.touched) await restoreState(run);
    throw error;
  }
}

/** 返回 null 表示没有中止。 */
async function removeAll(run: RemoveRun): Promise<JobAbort | null> {
  const { deps, job, ctx } = run;
  await collectFromDesk(deps, job, ctx, { retryNote: "，但仓库中被 Git 跟踪或单独忽略的文件不会移到待清理目录，无法补充收集" });
  const now = await inspectForRemoval(deps, ctx);
  const changed = reportChanges(run, now);
  if (changed !== null) return changed;

  const stamp = utcStamp(deps.now());
  const marks = await backupIgnored(run, now.ignored.files, stamp);
  if (marks === null) return {};
  const saved = await saveHeads(run, now, stamp);
  if (saved === null) return { blockedReason: "check_failed" };
  // 否则索引会因文件消失而失败，还会在 .workflow 移走之后重新建出它
  await deps.codeIndex.cancel(ctx.deskKey, "工作区正在删除，已停止");
  const workflowDirs = now.ignored.dirs.filter(({ isMoved }) => isMoved).map(({ path: dir }) => dir);
  const stopped = await removeRepos(run, now, { stamp, marks, saved, workflowDirs });
  if (stopped !== null) return stopped;
  await stowDeskWorkflow(run, stamp);
  await cleanDeskRoot(run);
  await deleteRecord(run);
  return null;
}

/** 不改动 archivedDirs，由客户端随后调用 register-workspaces 恢复。不抛错。 */
async function restoreState({ deps, job, ctx }: RemoveRun): Promise<void> {
  try {
    await updateDesk(deps, ctx, (record) => {
      record.state = ctx.desk.state;
    });
  } catch (error) {
    job.addDeskStep({
      desk: ctx.desk.name, status: "failed", message: `恢复工作区状态失败，仍显示为删除未完成：${errorText(error)}`,
    });
  }
}

function failStep({ job, ctx }: RemoveRun, repo: string, message: string, blockedReason?: BlockedReason): void {
  job.step({ desk: ctx.desk.name, repo }, { status: "failed", ...(blockedReason ? { blockedReason } : {}), message });
}

/** 与用户确认的内容相比有变化时返回中止的原因，没有时为 null。 */
function reportChanges(run: RemoveRun, now: Inspection): JobAbort | null {
  const { job, ctx, approved, confirmed } = run;
  if (now.blockedReason !== null) {
    for (const { repo, reason, message } of now.blockedRepos) failStep(run, repo, message, reason);
    return { blockedReason: now.blockedReason };
  }
  if (compareHeads(now.git, approved) === "changed") {
    const shaOf = (heads: Heads, repo: string): string | undefined => heads.find((head) => head.repo === repo)?.headSha;
    for (const { name } of ctx.pool.repos) {
      if (shaOf(approved, name) !== shaOf(now.git.heads, name)) failStep(run, name, "提交或目录与确认时不同，未删除任何仓库", "head_changed");
    }
    return { blockedReason: "head_changed" };
  }
  const needsConfirm = newGitConfirmations(approved, now.git.heads);
  const ignored = [...unconfirmedIgnored(now.ignored, confirmed), ...newEntries(run, now.ignored)];
  if (ignored.length > 0) {
    needsConfirm.push("ignored_files");
    const message = `确认之后出现新的忽略文件或目录，未删除任何仓库：${ignored.join("、")}`;
    job.addDeskStep({ desk: ctx.desk.name, status: "failed", message });
  }
  return needsConfirm.length > 0 ? { needsConfirm } : null;
}

// ---- job：备份与保管 ----

/** 备份时的状态，移除之前据此判断有没有再被改动。special 是 socket、FIFO 等不能备份的。 */
type FileMark = { size: number; mtimeMs: number } | "special";
/** 路径为 "<repo>/<相对路径>"。 */
type FileMarks = ReadonlyMap<string, FileMark>;

/** 不存在时为 null，其他错误照常抛出。 */
async function markFile(target: string): Promise<FileMark | null> {
  try {
    const stats = await lstat(target);
    return stats.isFile() || stats.isSymbolicLink() ? { size: stats.size, mtimeMs: stats.mtimeMs } : "special";
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(errorCode(error))) return null;
    throw error;
  }
}

/** 在复制之前记录：复制期间的改动也能在移除之前查出。 */
async function markFiles({ deps, ctx }: RemoveRun, files: readonly string[]): Promise<Checked<FileMarks>> {
  const marks = new Map<string, FileMark>();
  const missing: string[] = [];
  for (const file of files) {
    try {
      const mark = await markFile(path.join(ctx.paths.desk, file));
      if (mark === null) missing.push(file);
      else marks.set(file, mark);
    } catch (error) {
      return { ok: false, message: `无法读取 ${file}：${errorCode(error)}` };
    }
  }
  // 读不到不等于已删除，重新列一次才能确定
  for (const repo of new Set(missing.map((file) => file.split("/")[0]))) {
    const listed = await deps.repo.listIgnored(ctx.paths.repo(repo));
    if (!listed.ok) return listed;
    const present = listed.value.files.map((file) => `${repo}/${file}`);
    const unreadable = missing.find((file) => present.includes(file));
    if (unreadable !== undefined) return { ok: false, message: `${unreadable} 在 git 的清单中，但无法读取` };
  }
  return { ok: true, value: marks };
}

/** 每备份这么多个更新一次进度。每个文件都要写入磁盘，几千个需要一分钟以上。 */
const PROGRESS_STEP = 20;
/** 结果中最多列出这么多个文件名，全部的在备份目录中。 */
const LISTED_FILES = 20;

/** 返回备份的各文件当时的状态；null 表示备份失败，没有改动任何子仓，原因已写在进度中。 */
async function backupIgnored(run: RemoveRun, files: readonly string[], stamp: string): Promise<FileMarks | null> {
  const { deps, job, ctx } = run;
  const desk = ctx.desk.name;
  const poolId = ctx.pool.id;
  const failedStep = (message: string) => ({ status: "failed" as const, message: `备份失败，未删除任何仓库：${message}` });
  const marks = await markFiles(run, files);
  if (!marks.ok) {
    job.addDeskStep({ desk, ...failedStep(marks.message) });
    return null;
  }
  const special = [...marks.value.keys()].filter((file) => marks.value.get(file) === "special");
  const regular = [...marks.value.keys()].filter((file) => !special.includes(file));
  if (special.length > 0) {
    job.addDeskStep({ desk, status: "skipped", message: `以下不是普通文件，没有内容可以备份，将随仓库删除：${special.join("、")}` });
  }
  if (regular.length === 0) return marks.value;

  const progressText = (count: number): string => `正在备份被 Git 忽略的文件：${count} / ${regular.length}`;
  const update = job.trackDeskStep({ desk, status: "running", message: progressText(0) });
  const fail = (message: string): null => {
    update(failedStep(message));
    return null;
  };

  const sources = regular.map((file) => ({ source: path.join(ctx.paths.desk, file), relativePath: file }));
  const onSaved = (count: number): void => {
    if (count % PROGRESS_STEP === 0) update({ status: "running", message: progressText(count) });
  };
  const saved = await createBackup({ dataDir: deps.dataDir, poolId, desk, stamp, files: sources, onSaved });
  if (!saved.ok) return fail(saved.message);
  const backups = await listBackups(deps.dataDir);
  const backup = backups.find((item) => item.poolId === poolId && item.desk === desk && path.basename(item.path) === stamp);
  if (!backup) return fail("备份之后在备份目录中找不到它");
  const expiresOn = new Date(backup.expiresAt).toLocaleDateString("sv-SE"); // 即本地时区的 YYYY-MM-DD
  const listed = regular.length > LISTED_FILES ? `${regular.slice(0, LISTED_FILES).join("、")} 等` : regular.join("、");
  update({ status: "done", message: `已备份 ${regular.length} 个文件到 ${backup.path}，到期日 ${expiresOn}：${listed}` });
  return marks.value;
}

/** 为全部子仓写 rescue ref，全部写成才能移除。返回工作区完整的子仓的 HEAD；null 表示有一个没有写成。 */
async function saveHeads(run: RemoveRun, now: Inspection, stamp: string): Promise<ReadonlyMap<string, string> | null> {
  const { deps, ctx } = run;
  const heads = new Map(now.git.heads.map(({ repo, headSha }) => [repo, headSha]));
  for (const { repo: { name }, mount } of now.mounts) {
    const mainRepo = mainRepoPath(ctx.pool, name);
    const failed = (message: string): null => {
      failStep(run, name, `保存当前提交失败，未删除任何仓库：${message}`, "check_failed");
      return null;
    };
    let sha = heads.get(name);
    if (mount.kind !== "ready") {
      if (mount.registeredHead === null) continue;
      const commit = await deps.repo.resolveCommit(mainRepo, mount.registeredHead);
      if (!commit.ok) return failed(commit.message);
      if (commit.value === null) continue; // 登记中的 HEAD 不是有效提交，没有内容需要保管
      sha = commit.value;
    }
    if (sha === undefined) return failed("未获取到 HEAD");
    const saved = await deps.repo.writeRescueRef(mainRepo, ctx.desk.name, stamp, sha);
    if (!saved.ok) return failed(saved.message);
  }
  return heads;
}

// ---- job：把 .workflow 移入隔离区 ----

/** 其中须保留名为 .workflow 的一层，否则 Maestro 读不到，而且不报错。 */
const workflowQuarantine = ({ pool, desk }: DeskContext, stamp: string, ...repo: string[]): string =>
  path.join(pool.rootDir, ".polydesk-quarantine", [desk.name, ...repo, ".workflow", stamp].join("-"));

/** 不存在时为 null，其他错误照常抛出。 */
async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(errorCode(error))) return null;
    throw error;
  }
}

/** 须在改名之前：改名之后 stop 找不到登记文件，进程会以移走的目录为工作目录继续运行，最长约 4 小时。失败只说明，不影响拆除。 */
async function stopDaemon({ deps, job, ctx }: RemoveRun, repo?: string): Promise<void> {
  const stopped = await stopSearchDaemon(deps.maestro, repo === undefined ? ctx.paths.desk : ctx.paths.repo(repo));
  if (stopped.ok) return;
  const owner = repo === undefined ? "" : `${repo} 的`;
  job.addDeskStep({ desk: ctx.desk.name, status: "skipped", message: `${owner}搜索进程未停止：${stopped.message}。它空闲后会自行退出` });
}

/** 改名移到 quarantine 中的 relativePath，不复制也不删除，不覆盖已有的内容。不抛错。 */
async function stow(source: string, quarantine: string, relativePath: string, beforeChange?: () => void): Promise<Done> {
  const target = path.join(quarantine, relativePath);
  try {
    // rename 会直接替换已有的文件、symlink 与空目录
    if ((await lstatOrNull(target)) !== null) return { ok: false, message: `待清理目录中已有 ${target}` };
  } catch (error) {
    return { ok: false, message: `无法检查 ${target}：${errorCode(error)}` };
  }
  const moved = await moveToQuarantine(source, target, beforeChange);
  if (!moved.ok) await removeEmptyDirs(path.dirname(target), quarantine);
  return moved;
}

/** 从 dir 到 root 逐层删除刚建的空目录，遇到有内容的即停。 */
async function removeEmptyDirs(dir: string, root: string): Promise<void> {
  try {
    for (let current = dir; current !== path.dirname(root); current = path.dirname(current)) await rmdir(current);
  } catch (error) {
    const isExpected = ["ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"].includes(errorCode(error));
    if (!isExpected) console.warn(`未删除待清理目录中的空目录 ${dir}：${errorText(error)}`);
  }
}

/**
 * 复查只核对有没有确认过，不核对会不会移走：确认过、job 开头却不在清单中的目录又出现时，不能随该仓删除。
 * 确认的路径来自客户端，只用来查看，不按它改名。
 */
async function findMissedWorkflow({ ctx, confirmed }: RemoveRun, repo: string, { workflowDirs }: Prepared): Promise<Refusal | null> {
  const { confirmedIgnoredDirs = [] } = confirmed;
  const missed = confirmedIgnoredDirs.filter((dir) => dir.startsWith(`${repo}/`) && isWorkflowDir(ctx.pool, dir) && !workflowDirs.includes(dir));
  for (const dir of missed) {
    if ((await lstatOrNull(path.join(ctx.paths.desk, dir))) === null) continue;
    return { abort: { needsConfirm: ["ignored_files"] }, message: `删除前又出现已不在清单中的目录：${dir}` };
  }
  return null;
}

/** 在移除该仓之前的最后一次检查通过之后调用。moved 为是否移走过目录；error 非空时没有全部移走，不能移除该仓。 */
async function stowRepoWorkflow(ctx: DeskContext, dirs: readonly string[], quarantine: string): Promise<{ moved: boolean; error: string | null }> {
  let moved = false;
  for (const dir of dirs) {
    const source = path.join(ctx.paths.desk, dir);
    try {
      if (!(await lstatOrNull(source))?.isDirectory()) continue;
    } catch (error) {
      return { moved, error: `无法检查 ${source}：${errorCode(error)}` };
    }
    const stowed = await stow(source, quarantine, dir.slice(dir.indexOf("/") + 1));
    if (!stowed.ok) return { moved, error: stowed.message };
    moved = true;
  }
  return { moved, error: null };
}

/**
 * 移走书桌自己的 .workflow：其中有 Session 记录与可能没有收集完的经验，留在原处则同一编号不能重新建桌。
 * 没有移走的留在原处并说明，不中止。继续拆除时可能已在上一次移走，不再说明。
 */
async function stowDeskWorkflow(run: RemoveRun, stamp: string): Promise<void> {
  const { deps, job, ctx } = run;
  if (ctx.pool.knowledgeEngine !== "maestro") return;
  const source = path.join(ctx.paths.desk, ".workflow");
  const keep = (reason: string): void => job.addDeskStep({
    desk: ctx.desk.name,
    status: "skipped",
    message:
      `.workflow 未移到待清理目录（${reason}），已保留在 ${source}；请自行移走，否则无法再次使用同一编号。` +
      `移到 ${path.join(ctx.pool.rootDir, ".polydesk-quarantine", "<任意名称>", ".workflow")} 后仍可收集其中的知识`,
  });
  try {
    const found = await lstatOrNull(source);
    if (found === null) return;
    // 插件建的书桌是真实目录，经 symlink 会移走别处的内容
    if ((await lstat(ctx.paths.desk)).isSymbolicLink()) return keep("工作区目录是 symlink");
    if (found.isDirectory()) await stopDaemon(run);
  } catch (error) {
    return keep(`无法检查：${errorCode(error)}`);
  }
  const quarantine = workflowQuarantine(ctx, stamp);
  const stowed = await stow(source, quarantine, ".workflow", () => {
    run.touched = true; // 须在改名之前：随后删除书桌记录失败时，state 不能恢复为 ready
  });
  if (!stowed.ok) return keep(stowed.message);
  job.addDeskStep({ desk: ctx.desk.name, status: "done", message: `.workflow 已移到待清理目录：${quarantine}` });
}

// ---- job：移除 ----

interface Prepared {
  stamp: string;
  marks: FileMarks;
  saved: ReadonlyMap<string, string>;
  /** job 开头的清单中 isMoved 的目录。 */
  workflowDirs: readonly string[];
}
/** 没有通过移除前的检查，该仓没有改动。 */
interface Refusal { abort: JobAbort; message: string }
type RemoveResult =
  | { kind: "removed"; message: string }
  | ({ kind: "refused" } & Refusal)
  /** 改动命令已经执行而失败，可能只完成了一部分。 */
  | { kind: "failed"; message: string };

/** 既无登记也无目录，即已经移除。 */
const isGone = (mount: UsableMount): boolean => mount.kind === "missing" && !mount.registered;

/** 按 repos 的顺序逐仓移除，失败即停，已移除的不回退。返回 null 表示没有中止。 */
async function removeRepos(run: RemoveRun, now: Inspection, prepared: Prepared): Promise<JobAbort | null> {
  const { job, ctx } = run;
  const desk = ctx.desk.name;
  const remaining = new Set(now.mounts.filter(({ mount }) => !isGone(mount)).map(({ repo }) => repo.name));
  for (const { repo, mount } of now.mounts) {
    const key = { desk, repo: repo.name };
    if (isGone(mount)) {
      job.step(key, { status: "done", message: "已删除" });
      continue;
    }
    job.step(key, { status: "running" });
    const result = await removeRepo(run, repo, mount, prepared);
    if (result.kind === "removed") {
      remaining.delete(repo.name);
      job.step(key, { status: "done", message: result.message });
      continue;
    }

    const refusal = result.kind === "refused" ? result : null;
    failStep(run, repo.name, result.message, refusal?.abort.blockedReason);
    if (run.touched) {
      const removed = now.mounts.map(({ repo: { name } }) => name).filter((name) => !remaining.has(name));
      const progress = `已删除：${removed.join("、") || "无"}；未删除：${[...remaining].join("、")}`;
      const next = "只能继续删除，再次执行会重新做全部检查";
      const message = refusal === null ? `${progress}。${next}` : `${progress}。${refusal.message}。${next}，新出现的内容会列出并要求确认`;
      job.addDeskStep({ desk, status: "failed", message });
    }
    return refusal?.abort ?? {};
  }
  return null;
}

async function removeRepo(run: RemoveRun, repo: RepoConfig, mount: UsableMount, prepared: Prepared): Promise<RemoveResult> {
  const { deps, ctx } = run;
  const mainRepo = mainRepoPath(ctx.pool, repo.name);
  const deskRepo = ctx.paths.repo(repo.name);
  // 用对象带出回调中的结果：TS 会把只在回调中赋值的 let 收窄成初值
  const outcome: { refusal: Refusal | null; started: boolean; stowed: string | null } = { refusal: null, started: false, stowed: null };
  const start = (): void => {
    outcome.started = true;
    run.touched = true;
  };

  let removed: Done;
  let message = "已删除";
  if (mount.kind === "ready") {
    const dirs = prepared.workflowDirs.filter((dir) => dir.startsWith(`${repo.name}/`));
    const quarantine = workflowQuarantine(ctx, prepared.stamp, repo.name);
    if (dirs.length > 0) await stopDaemon(run, repo.name); // 持有主仓锁与名额时不得执行 maestro，所以在回调之外
    removed = await deps.repo.removeWorktree(mainRepo, deskRepo, async () => {
      outcome.refusal = await recheckRepo(run, repo, prepared);
      outcome.refusal ??= await findMissedWorkflow(run, repo.name, prepared);
      if (outcome.refusal !== null) return { ok: false, message: outcome.refusal.message };
      start();
      const { moved, error } = await stowRepoWorkflow(ctx, dirs, quarantine);
      if (error !== null) {
        const rest = moved ? `；已移走的在 ${quarantine}` : "";
        return { ok: false, message: `.workflow 未移到待清理目录，未删除该仓库：${error}${rest}` };
      }
      if (moved) outcome.stowed = `.workflow 已移到待清理目录：${quarantine}`;
      return { ok: true };
    });
    if (outcome.stowed !== null) {
      message = `${message}，${outcome.stowed}`;
      if (!removed.ok) removed = { ok: false, message: `${removed.message}；${outcome.stowed}` };
    }
  } else {
    const quarantinePath = path.join(ctx.pool.rootDir, ".polydesk-quarantine", `${ctx.desk.name}-${repo.name}-${prepared.stamp}`);
    const detached = await detachStaleMount(deps, { mainRepo, deskRepo, mount, quarantinePath, beforeChange: start });
    if (detached.ok && detached.quarantined !== null) message = `已删除，残留目录已移到待清理目录：${detached.quarantined}`;
    removed = detached;
  }

  if (removed.ok) return { kind: "removed", message };
  if (!outcome.started) {
    return { kind: "refused", ...(outcome.refusal ?? { abort: { blockedReason: "check_failed" }, message: removed.message }) };
  }
  if (!(await isResidue(deps, mainRepo, deskRepo))) return { kind: "failed", message: removed.message };
  const residue = `worktree 记录已清除，但目录仍有残留：${deskRepo}。插件不会递归删除，请自行处理后再继续删除`;
  return { kind: "failed", message: `${residue}（${removed.message}）` };
}

/**
 * 移除一个仓之前的最后一次检查，只在 git worktree remove 取得主仓锁与名额之后、启动之前执行：
 * 前面的仓移除较慢，或排队较久时，该仓可能又有变化。其中只读取文件与执行查询，取锁或执行其他命令会死锁。
 */
async function recheckRepo(run: RemoveRun, repo: RepoConfig, { marks, saved }: Prepared): Promise<Refusal | null> {
  const { deps, ctx, confirmed } = run;
  const checkHead = async (): Promise<Refusal | null> => {
    const head = await deps.repo.resolveCommit(ctx.paths.repo(repo.name), "HEAD");
    if (!head.ok) return { abort: { blockedReason: "check_failed" }, message: head.message };
    if (head.value !== null && head.value === saved.get(repo.name)) return null;
    return { abort: { blockedReason: "head_changed" }, message: "保存提交之后 HEAD 又有变化，未删除该仓库" };
  };
  const moved = await checkHead();
  if (moved !== null) return moved;

  const { extra, ignored } = createRemovalExtra(deps, ctx);
  const { blockedRepos } = await inspectDesk(deps, ctx, [repo], { extra });
  if (blockedRepos.length > 0) return { abort: { blockedReason: blockedRepos[0].reason }, message: blockedRepos[0].message };
  const listed = ignored.get(repo.name);
  if (listed === undefined) return { abort: { blockedReason: "check_failed" }, message: "未获取到忽略文件的清单" };

  const unsaved = [...unconfirmedIgnored({ files: [], dirs: listed.dirs }, confirmed), ...newEntries(run, listed)];
  for (const file of listed.files) {
    const mark = marks.get(file);
    try {
      if (mark === undefined || (await isModified(path.join(ctx.paths.desk, file), mark))) unsaved.push(file);
    } catch (error) {
      return { abort: { blockedReason: "check_failed" }, message: `无法读取 ${file}：${errorCode(error)}` };
    }
  }
  if (unsaved.length > 0) return { abort: { needsConfirm: ["ignored_files"] }, message: `删除前出现没有备份的内容：${unsaved.join("、")}` };
  return checkHead(); // 检查大目录需要时间，其间可能又有新提交
}

/** 备份之后有没有变化。已被删除的不算，备份中已有它的内容。 */
async function isModified(target: string, mark: FileMark): Promise<boolean> {
  const now = await markFile(target);
  if (now === null || now === "special") return false;
  return mark === "special" || now.size !== mark.size || now.mtimeMs !== mark.mtimeMs;
}

/** 登记已清除而目录仍在，例如其中有不能删除的文件。只影响说明文字，查不到时按不是处理。 */
async function isResidue(deps: ServerDeps, mainRepo: string, deskRepo: string): Promise<boolean> {
  const entries = await deps.repo.listWorktrees(mainRepo);
  const exists = await lstat(deskRepo).then(() => true, () => false);
  if (!entries.ok || !exists) return false;
  const relations = await Promise.all(entries.value.map((entry) => comparePath(deskRepo, entry.path)));
  return !relations.some((relation) => relation.ok && relation.value === "equal");
}

// ---- job：收尾 ----

/** 只删除内容没有变化的旧版任务文件与模板，再删除空目录。剩余的内容保留并列出，不中止。 */
async function cleanDeskRoot({ job, ctx }: RemoveRun): Promise<void> {
  const { pool, desk, paths } = ctx;
  for (const failure of await cleanDeskLegacyFiles(pool, desk.name)) console.warn(`清理旧版的任务文件失败，${failure}`);
  for (const file of pool.syncFiles) await removeTemplate(ctx, file);
  // 自己执行过 maestro kg sync 的会留下它；内容不同的保留，由下面列出
  await removeDefaultIgnoreFile(path.join(paths.desk, ".maestroignore")).catch((error: unknown) => console.warn(`未删除 .maestroignore：${errorText(error)}`));
  try {
    await rmdir(paths.desk);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return;
    const names = await readdir(paths.desk).catch(() => []);
    const reason = names.length > 0 ? `工作区目录中还有其他内容，已保留：${names.join("、")}` : `工作区目录无法删除（${code}），已保留：${paths.desk}`;
    const hint = "该目录不再由 PolyDesk 管理，请自行移走后再使用同一编号";
    job.addDeskStep({ desk: desk.name, status: "skipped", message: `${reason}。${hint}` });
  }
}

/** 没有删除的都会留在书桌目录中，由调用方列出，所以这里只记录日志。 */
async function removeTemplate({ pool, paths }: DeskContext, relativePath: string): Promise<void> {
  const target = path.join(paths.desk, relativePath);
  const source = path.join(pool.rootDir, pool.mainDeskName, relativePath);
  try {
    // 父目录可能是指向书桌之外的 symlink，删除会落到外面
    await assertSyncFileLocations(paths.desk, pool.repos.map(({ name }) => name), [relativePath]);
    const stats = await Promise.all([lstat(target), lstat(source)]);
    if (!stats.every((item) => item.isFile())) return;
    const same = await sameAsMain(source, target);
    if (!same.ok || !same.value) return;
    await unlink(target);
    for (let dir = path.dirname(target); dir !== paths.desk; dir = path.dirname(dir)) await rmdir(dir);
  } catch (error) {
    const isExpected = ["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errorCode(error));
    if (!isExpected) console.warn(`未删除工作区中的根目录文件 ${target}：${errorText(error)}`);
  }
}

/** 写入失败不算中止：子仓已全部移除，再次拆除会直接走到这里。 */
async function deleteRecord(run: RemoveRun): Promise<void> {
  const { deps, job, ctx } = run;
  try {
    await deps.registry.mutate((draft) => {
      const pool = draft.pools.find(({ id }) => id === ctx.pool.id);
      if (pool) pool.desks = pool.desks.filter(({ name }) => name !== ctx.desk.name);
    });
  } catch (error) {
    if (!run.touched) await restoreState(run); // 全部子仓原本就都不在，这次没有改动任何仓
    const action = run.touched || ctx.desk.state === "removing" ? "继续删除" : "删除";
    const message = `仓库已全部删除，但删除工作区记录失败：${errorText(error)}。再次点「${action}」即可完成`;
    job.addDeskStep({ desk: ctx.desk.name, status: "failed", message });
  }
}
