// 新建分支：同步预检 → job（fetch → 复查 → 为全部待切换的仓写 rescue ref → 逐仓记录起点并切换）。
// 预检与 job 内的复查用同一个 checkStartTask。起点先落盘再切换，中途失败后用同一分支名重跑，已完成的仓不会改动。
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { BlockedReason, BlockedRepo, RepoConfig, startTaskRpc } from "../../shared/rpc";
import { utcStamp } from "../data-dir";
import { busyResponse, deskNotFound, fetchBeforeJob, findDeskByDir, findDeskByName, guardWrite, runForEach, switchWithReindex } from "../desk-ops";
import { inspectDesk } from "../safety";
import type { Checked, DeskContext, DeskRecord, JobControl, PaseoApi, PoolConfig, ServerDeps } from "../types";
import { InputError } from "../validate";

type StartTaskInput = RpcInput<typeof startTaskRpc>;
type StartTaskOutput = RpcOutput<typeof startTaskRpc>;

const CHECK_LIMIT = 4;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 按 pool.repos 的顺序返回。少一个仓就抛错：后面的检查只看传入的仓，发现不了少了哪个。 */
function selectRepos(pool: PoolConfig, names: ReadonlySet<string>): RepoConfig[] {
  const unknown = [...names].find((name) => !pool.repos.some((repo) => repo.name === name));
  if (unknown !== undefined) throw new InputError(`没有名为 ${unknown} 的仓库`);
  return pool.repos.filter(({ name }) => names.has(name));
}

const signatureOf = (branchName: string, names: ReadonlySet<string>): string => JSON.stringify([branchName, [...names].sort()]);

// ---- 检查 ----

/** 用于没有 deadline 参数的查询：到点就不再等，按检查失败处理。查询只读，由它自己结束。 */
export async function untilDeadline<T>(query: Promise<Checked<T>>, deadline: number | undefined): Promise<Checked<T>> {
  if (deadline === undefined) return query;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<Checked<T>>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, message: "查询超时，请稍后重试" }), deadline - Date.now());
  });
  try {
    return await Promise.race([query, expired]);
  } finally {
    clearTimeout(timer);
  }
}

interface StartCheck {
  blocked: BlockedRepo[];
  /** 之前已建好分支的仓，不再改动。 */
  done: Set<string>;
  heads: Map<string, string>;
}

async function checkStartTask(
  deps: ServerDeps,
  ctx: DeskContext,
  selected: RepoConfig[],
  branchName: string,
  { deadline, isFetched = false }: { deadline?: number; /** 本机的远端记录可能过时，更新之后才据此拦截。 */ isFetched?: boolean },
): Promise<StartCheck> {
  const { pool, desk, paths } = ctx;
  const record = findDeskByName(deps, pool.id, desk.name)?.desk.startTask;
  const starts = record?.branch === branchName ? record.starts : [];
  const { gates, heads } = await inspectDesk(deps, ctx, selected, { deadline });
  const done = new Set<string>();

  const targets = gates.map((gate, index) => ({ ...gate, defaultRef: selected[index].defaultRef })); // gates 与 selected 的顺序相同
  const results = await runForEach(targets, CHECK_LIMIT, async ({ repo, defaultRef, inspection, blocked }): Promise<BlockedRepo | null> => {
    if (blocked !== null) return blocked;
    const failed = (message: string): BlockedRepo => ({ repo, reason: "check_failed", message });
    const start = starts.find((item) => item.repo === repo);
    if (start !== undefined && inspection?.branch === branchName) {
      // 与记录的起点比较，不与当前主干比较：主干前进或被改写都不影响重跑
      const kept = await untilDeadline(deps.repo.isAncestor(paths.repo(repo), start.sha, "HEAD"), deadline);
      if (!kept.ok) return failed(kept.message);
      if (kept.value) {
        done.add(repo);
        return null;
      }
    }
    const mainRepo = path.join(pool.rootDir, pool.mainDeskName, repo);
    const conflict = await untilDeadline(deps.repo.findBranchConflict(mainRepo, branchName), deadline);
    if (!conflict.ok) return failed(conflict.message);
    if (conflict.value !== null) return { repo, reason: "branch_exists", message: `已有本地分支 ${conflict.value}，与 ${branchName} 同名或互为上下级` };
    if (!isFetched) return null;
    // 不拦的话，之后推送会被远端拒绝
    const remote = await deps.repo.findRemoteBranchConflict(mainRepo, defaultRef, branchName);
    if (!remote.ok) return failed(remote.message);
    if (remote.value === null) return null;
    return { repo, reason: "branch_exists", message: `远端已有分支 ${remote.value}，与 ${branchName} 同名或互为上下级，请换一个分支名` };
  });
  return {
    blocked: results.filter((item) => item !== null),
    done,
    heads: new Map(heads.map(({ repo, headSha }) => [repo, headSha])),
  };
}

// ---- job ----

/** reason 省略的是没有对应 blockedReason 的失败：registry 写入失败、git switch 失败。 */
export interface Stop { message: string; reason?: BlockedReason }

interface PendingRepo { name: string; defaultRef: string; deskRepo: string; head: string }

export function updateDesk<T>(deps: ServerDeps, { pool, desk }: DeskContext, update: (record: DeskRecord) => T): Promise<T> {
  return deps.registry.mutate((draft) => {
    const saved = draft.pools.find(({ id }) => id === pool.id);
    const record = saved?.desks.find(({ name }) => name === desk.name);
    if (!saved || !record) throw new Error(`找不到工作区 ${desk.name} 的记录`);
    return update(record);
  });
}

/** 切换到一半失败、但已有仓库在开发分支上时调用：不再是只看不改，也不会被当作空闲。没有这样的仓库时不能清除，见 client/logic/desk-use.ts。 */
export async function endViewing(deps: ServerDeps, job: JobControl, ctx: DeskContext): Promise<void> {
  const { name: desk, viewing } = ctx.desk;
  if (viewing === undefined) return;
  try {
    await updateDesk(deps, ctx, (record) => {
      delete record.viewing;
    });
  } catch (error) {
    job.addDeskStep({ desk, status: "failed", message: `工作区仍记为正在查看 ${viewing}，处理后再执行一次即可（${errorText(error)}）` });
  }
}

/** 保留同一分支名下其他仓的起点；换了分支名就整体替换，之后再用旧分支名按同名分支处理。 */
function recordStart(deps: ServerDeps, ctx: DeskContext, branch: string, repo: string, sha: string): Promise<void> {
  return updateDesk(deps, ctx, (record) => {
    const previous = record.startTask?.branch === branch ? record.startTask : { branch, starts: [] };
    record.startTask = { ...previous, starts: [...previous.starts.filter((start) => start.repo !== repo), { repo, sha }] };
  });
}

/** HEAD 必须仍是已保管的提交，否则 detached HEAD 上的新提交在切换后没有任何 ref。 */
export async function checkHead(deps: ServerDeps, { deskRepo, head }: Pick<PendingRepo, "deskRepo" | "head">): Promise<Stop | null> {
  const current = await deps.repo.resolveCommit(deskRepo, "HEAD");
  if (!current.ok) return { message: current.message, reason: "check_failed" };
  return current.value === head ? null : { message: "切换前出现了新提交，已停止", reason: "head_changed" };
}

async function startBranch(
  deps: ServerDeps,
  ctx: DeskContext,
  branch: string,
  repo: PendingRepo,
): Promise<{ ok: true; sha: string } | ({ ok: false } & Stop)> {
  const { name, defaultRef, deskRepo } = repo;
  // 只为尽早停下，不写起点；写 registry 与排队期间的新提交由 beforeStart 中的那一次发现
  const changed = await checkHead(deps, repo);
  if (changed) return { ok: false, ...changed };

  const start = await deps.repo.resolveCommit(deskRepo, defaultRef);
  if (!start.ok) return { ok: false, message: start.message, reason: "check_failed" };
  const sha = start.value;
  if (sha === null) return { ok: false, message: `基准分支 ${defaultRef} 不能解析为提交`, reason: "check_failed" };

  try {
    await recordStart(deps, ctx, branch, name, sha);
  } catch (error) {
    return { ok: false, message: `记录起点失败，未切换：${errorText(error)}` };
  }

  const refusal: { reason?: BlockedReason } = {};
  const switched = await deps.repo.switchCreate(deskRepo, branch, sha, async () => {
    const stop = await checkHead(deps, repo);
    if (!stop) return { ok: true };
    refusal.reason = stop.reason;
    return { ok: false, message: stop.message };
  });
  return switched.ok ? { ok: true, sha } : { ok: false, message: switched.message, reason: refusal.reason };
}

async function runStartTask(
  deps: ServerDeps,
  job: JobControl,
  ctx: DeskContext,
  selected: RepoConfig[],
  { branchName, confirmStaleBase }: StartTaskInput,
): Promise<void> {
  const desk = ctx.desk.name;
  const stop = (repo: string, { message, reason }: Stop): void => {
    job.step({ desk, repo }, { status: "failed", blockedReason: reason, message });
    job.abort({ blockedReason: reason });
  };

  const fetched = await fetchBeforeJob(deps, job, {
    pool: ctx.pool, repos: selected, desks: [desk], confirmStaleBase: confirmStaleBase === true,
  });
  if (!fetched) return;

  const { blocked, done, heads } = await checkStartTask(deps, ctx, selected, branchName, { isFetched: true });
  if (blocked.length > 0) {
    for (const { repo, reason, message } of blocked) stop(repo, { message, reason }); // 整个 job 的原因取第一个
    return;
  }
  for (const repo of done) job.step({ desk, repo }, { status: "done", message: `已在分支 ${branchName} 上，未改动` });

  // 没有取得 HEAD 的仓不会被略过：writeRescueRef 不接受空串
  const pending = selected
    .filter(({ name }) => !done.has(name))
    .map(({ name, defaultRef }): PendingRepo => ({ name, defaultRef, deskRepo: ctx.paths.repo(name), head: heads.get(name) ?? "" }));
  const stamp = utcStamp(deps.now());
  for (const { name, deskRepo, head } of pending) {
    const saved = await deps.repo.writeRescueRef(deskRepo, desk, stamp, head);
    if (!saved.ok) return stop(name, { message: `保存可恢复的提交失败，未切换任何仓库：${saved.message}`, reason: "check_failed" });
  }

  /** 按顺序逐仓切换，失败即停。全部成功返回 true。 */
  const switchAll = async (): Promise<boolean> => {
    for (const [index, repo] of pending.entries()) {
      const { name } = repo;
      job.step({ desk, repo: name }, { status: "running" });
      const result = await startBranch(deps, ctx, branchName, repo);
      if (!result.ok) {
        if (index > 0) await endViewing(deps, job, ctx);
        stop(name, result);
        return false;
      }
      job.step({ desk, repo: name }, { status: "done", message: `已新建分支 ${branchName}，起点 ${result.sha.slice(0, 8)}` });
    }
    return true;
  };
  if (pending.length > 0 && !(await switchWithReindex(deps, job, ctx, switchAll))) return;

  try {
    await updateDesk(deps, ctx, (record) => {
      delete record.startTask;
      delete record.viewing;
    });
  } catch (error) {
    const message = `分支已全部建好，但清除起点记录失败；用同一分支名再执行一次即可（${errorText(error)}）`;
    job.addDeskStep({ desk, status: "failed", message });
  }
}

// ---- 入口 ----

export async function startTask(
  deps: ServerDeps,
  _paseo: PaseoApi,
  input: RpcInput<typeof startTaskRpc>,
): Promise<RpcOutput<typeof startTaskRpc>> {
  const deadline = Date.now() + 18_000; // 同步 RPC 的总预算不超过 20 秒
  const { workspaceDir, branchName } = input;
  const rejected = (blockedReason: BlockedReason): StartTaskOutput => ({ ok: false, blockedReason });

  if (deps.registry.error()) return rejected("registry_error");
  const found = await findDeskByDir(deps, workspaceDir);
  if (!found) throw deskNotFound(workspaceDir);
  const named = await deps.repo.checkBranchName(branchName);
  if (!named.ok) throw new InputError(named.message);
  const names = new Set(input.repos);
  const requested = selectRepos(found.pool, names);

  const { deskKey } = found;
  const request = { operation: "start-task" as const, signature: signatureOf(branchName, names) };
  const busyOutput = (): StartTaskOutput | null => {
    const holder = deps.deskLocks.holder(deskKey);
    if (!holder) return null;
    const response = busyResponse(holder, request);
    return { ok: "jobId" in response, ...response };
  };
  const busy = busyOutput();
  if (busy) return busy;
  const guarded = await guardWrite(deps, found.pool);
  if (guarded) return rejected(guarded);
  if (found.desk.state !== "ready") return rejected("desk_not_ready");

  const { blocked } = await checkStartTask(deps, found, requested, branchName, { deadline });
  if (blocked.length > 0) return { ok: false, blockedReason: blocked[0].reason, blockedRepos: blocked };

  // 预检期间书桌可能已变化，重新读取。从这里到启动 job 之间不得有 await
  const ctx = findDeskByName(deps, found.pool.id, found.desk.name);
  if (!ctx) throw deskNotFound(workspaceDir);
  if (ctx.desk.state !== "ready") return rejected("desk_not_ready");
  const selected = selectRepos(ctx.pool, names);
  const lease = deps.deskLocks.tryAcquire(deskKey, request);
  if (!lease) return busyOutput() ?? rejected("desk_busy");
  const jobId = deps.jobs.start({
    kind: "start-task",
    poolId: ctx.pool.id,
    steps: selected.map(({ name }) => ({ desk: ctx.desk.name, repo: name, status: "pending" })),
    leases: [lease],
    run: (job) => runStartTask(deps, job, ctx, selected, input),
  });
  return { ok: true, jobId };
}
