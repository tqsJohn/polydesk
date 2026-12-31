// 安全复位：预检与执行共用一个 RPC，不带 confirmedHeads 时只预检。
// 预检不持锁，取锁与启动 job 在同一个同步段内完成。预检之后的变化由 job 内的复查与切换前的 HEAD 核对拦截，rescue ref 兜底。
import { lstat } from "node:fs/promises";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { BlockedReason, resetDeskRpc } from "../../shared/rpc";
import { utcStamp } from "../data-dir";
import { busyResponse, deskNotFound, fetchBeforeJob, findDeskByDir, findDeskByName, guardWrite, switchWithReindex } from "../desk-ops";
import { collectFromDesk } from "../knowledge-inbox";
import { readDeskActivity } from "../paseo";
import {
  activityConfirmations, checkFailedMessage, compareHeads, gitConfirmations, inspectDesk, newGitConfirmations,
} from "../safety";
import type {
  Checked, DeskActivity, DeskContext, DeskLockHolder, Done, GitPrecheck, JobAbort, JobControl, PaseoApi, ServerDeps,
} from "../types";

type ResetOutput = RpcOutput<typeof resetDeskRpc>;
type Heads = GitPrecheck["heads"];

/** 同步 RPC 总预算 20 秒，留 2 秒给预检之外的部分。 */
const PRECHECK_BUDGET_MS = 18_000;
type LockRequest = Parameters<typeof busyResponse>[1];
/** 只做预检的调用不与任何执行请求相同，书桌忙时一律为 desk_busy。 */
const PREVIEW: LockRequest = { operation: "reset", signature: "preview" };
const EXECUTE: LockRequest = { operation: "reset", signature: "reset" };
const EMPTY = { blockedRepos: [], heads: [], terminals: [], services: [] };
const NO_ACTIVITY: DeskActivity = { activeAgents: [], terminals: [], services: [], workspaces: [] };

const refuse = (blockedReason: BlockedReason): ResetOutput => ({ ok: false, blockedReason, ...EMPTY });

// ---- 预检 ----

const isMissing = (target: string): Promise<boolean> =>
  lstat(target).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");

/** 检查书桌池的全部子仓；缺少子仓目录时附上处理办法（K-22）。 */
async function inspectAll(deps: ServerDeps, ctx: DeskContext, deadline?: number): Promise<GitPrecheck> {
  const git = await inspectDesk(deps, ctx, ctx.pool.repos, { deadline });
  const blockedRepos = await Promise.all(git.blockedRepos.map(async (blocked) => {
    if (!(await isMissing(ctx.paths.repo(blocked.repo)))) return blocked;
    return { ...blocked, message: `${blocked.message}。请先补全该工作区，加上缺少的仓库` };
  }));
  return { ...git, blockedRepos };
}

async function readActivity(paseo: PaseoApi, deskPath: string, deadline: number): Promise<Checked<DeskActivity>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Checked<DeskActivity>>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, message: "查询 Paseo 的活动超时" }), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([readDeskActivity(paseo, deskPath), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function activityBlock(activity: Checked<DeskActivity>): BlockedReason | null {
  if (!activity.ok) return "check_failed";
  return activity.value.activeAgents.length > 0 ? "active_agent" : null;
}

// ---- 入口 ----

function busyOutput(holder: DeskLockHolder, request: LockRequest): ResetOutput {
  const busy = busyResponse(holder, request);
  return "jobId" in busy ? { ok: true, jobId: busy.jobId, ...EMPTY } : { ok: false, ...busy, ...EMPTY };
}

export async function resetDesk(
  deps: ServerDeps,
  paseo: PaseoApi,
  input: RpcInput<typeof resetDeskRpc>,
): Promise<ResetOutput> {
  const { workspaceDir, confirmedHeads, confirmStaleBase = false } = input;
  const request = confirmedHeads === undefined ? PREVIEW : EXECUTE;
  if (deps.registry.error() !== null) return refuse("registry_error");
  const ctx = await findDeskByDir(deps, workspaceDir);
  if (ctx === null) throw deskNotFound(workspaceDir);
  const holder = deps.deskLocks.holder(ctx.deskKey);
  if (holder) return busyOutput(holder, request);
  const guarded = await guardWrite(deps, ctx.pool);
  if (guarded) return refuse(guarded);
  if (ctx.isMain) return refuse("main_desk");
  if (ctx.desk.state !== "ready") return refuse("desk_not_ready");

  const deadline = Date.now() + PRECHECK_BUDGET_MS;
  const [git, activity] = await Promise.all([inspectAll(deps, ctx, deadline), readActivity(paseo, ctx.paths.desk, deadline)]);
  const found = activity.ok ? activity.value : NO_ACTIVITY;
  const seen = { blockedRepos: git.blockedRepos, heads: git.heads, terminals: found.terminals, services: found.services };
  const blockedReason = git.blockedReason ?? activityBlock(activity);
  if (blockedReason !== null) {
    const message = checkFailedMessage(blockedReason, git.blockedRepos, activity);
    return { ok: false, blockedReason, ...(message === undefined ? {} : { message }), ...seen };
  }

  if (confirmedHeads === undefined) {
    const needsConfirm = [...gitConfirmations(git.heads, []), ...activityConfirmations(found, {})];
    return { ok: true, ...(needsConfirm.length > 0 ? { needsConfirm } : {}), ...seen };
  }
  if (compareHeads(git, confirmedHeads) === "changed") return { ok: false, blockedReason: "head_changed", ...seen };
  const needsConfirm = [...gitConfirmations(git.heads, confirmedHeads), ...activityConfirmations(found, input)];
  if (needsConfirm.length > 0) return { ok: false, needsConfirm, ...seen };

  // 从这里到 start 不得有 await。重新读取书桌：预检期间可能已开始拆除，或改过子仓与主干；
  // 新加入的子仓不在已确认的清单中，由 job 内的复查拦截
  const current = findDeskByName(deps, ctx.pool.id, ctx.desk.name);
  if (current?.desk.state !== "ready") return refuse("desk_not_ready");
  const lease = deps.deskLocks.tryAcquire(current.deskKey, request);
  if (lease === null) {
    const occupant = deps.deskLocks.holder(current.deskKey);
    return occupant ? busyOutput(occupant, request) : refuse("desk_busy");
  }
  const jobId = deps.jobs.start({
    kind: "reset",
    poolId: current.pool.id,
    steps: current.pool.repos.map(({ name }) => ({ desk: current.desk.name, repo: name, status: "pending" })),
    leases: [lease],
    run: (job) => runReset(deps, job, current, git.heads, confirmStaleBase),
  });
  return { ok: true, jobId, ...seen };
}

// ---- job ----

/** 用户已确认的是 approved，即执行调用的预检结果。写完全部 rescue ref 之前不切换任何仓。 */
async function runReset(
  deps: ServerDeps,
  job: JobControl,
  ctx: DeskContext,
  approved: Heads,
  confirmStaleBase: boolean,
): Promise<void> {
  await collectFromDesk(deps, job, ctx); // 在切换之前：切换后子仓中的 .workflow 可能随分支改变
  if (!(await fetchTrunks(deps, job, ctx, approved, confirmStaleBase))) return;
  const heads = await recheck(deps, job, ctx, approved);
  if (heads === null) return;
  if (!(await saveHeads(deps, job, ctx, heads))) return;
  if (!(await switchWithReindex(deps, ctx, () => switchAll(deps, job, ctx, heads)))) return;
  await finishReset(deps, job, ctx);
}

function failStep(job: JobControl, ctx: DeskContext, repo: string, message: string, blockedReason?: BlockedReason): void {
  job.step({ desk: ctx.desk.name, repo }, { status: "failed", ...(blockedReason ? { blockedReason } : {}), message });
}

/** 返回 false 表示 job 已中止。 */
async function fetchTrunks(
  deps: ServerDeps,
  job: JobControl,
  ctx: DeskContext,
  approved: Heads,
  confirmStaleBase: boolean,
): Promise<boolean> {
  const held: { reason: JobAbort } = { reason: {} };
  const holdAbort: JobControl = {
    ...job,
    abort(reason) {
      held.reason = reason;
    },
  };
  const { pool, desk } = ctx;
  if (await fetchBeforeJob(deps, holdAbort, { pool, repos: pool.repos, desks: [desk.name], confirmStaleBase })) return true;
  const { needsConfirm } = held.reason;
  if (needsConfirm === undefined) {
    job.abort(held.reason);
    return false;
  }
  // 部分仓 fetch 成功时，远端 ref 可能已被清理。重试沿用原来的确认，HEAD 没有变就算已确认，
  // 所以新出现的 unpushed、detached_commits 须在这里一并返回，让用户先看到
  const { heads } = await inspectAll(deps, ctx);
  job.abort({ ...held.reason, needsConfirm: [...needsConfirm, ...newGitConfirmations(approved, heads)] });
  return false;
}

/** fetch 之后重新执行全部 Git 检查，返回要保管的 HEAD；null 表示 job 已中止。 */
async function recheck(deps: ServerDeps, job: JobControl, ctx: DeskContext, approved: Heads): Promise<Heads | null> {
  const now = await inspectAll(deps, ctx);
  if (now.blockedReason !== null) {
    for (const { repo, reason, message } of now.blockedRepos) failStep(job, ctx, repo, message, reason);
    job.abort({ blockedReason: now.blockedReason });
    return null;
  }
  if (compareHeads(now, approved) === "changed") {
    for (const { repo, headSha } of now.heads) {
      const isSame = approved.some((head) => head.repo === repo && head.headSha === headSha);
      if (!isSame) failStep(job, ctx, repo, "提交与确认时不同，未切换任何仓库", "head_changed");
    }
    job.abort({ blockedReason: "head_changed" });
    return null;
  }
  const needsConfirm = newGitConfirmations(approved, now.heads);
  if (needsConfirm.length > 0) {
    job.abort({ needsConfirm });
    return null;
  }
  return now.heads;
}

/** 为全部子仓写 rescue ref，任一失败即中止。返回 false 表示 job 已中止。 */
async function saveHeads(deps: ServerDeps, job: JobControl, ctx: DeskContext, heads: Heads): Promise<boolean> {
  const stamp = utcStamp(deps.now());
  for (const { repo, headSha } of heads) {
    const saved = await deps.repo.writeRescueRef(ctx.paths.repo(repo), ctx.desk.name, stamp, headSha);
    if (saved.ok) continue;
    failStep(job, ctx, repo, `保存当前提交失败，未切换任何仓库：${saved.message}`, "check_failed");
    job.abort({ blockedReason: "check_failed" });
    return false;
  }
  return true;
}

/** 按 repos 的顺序逐仓切换，失败即停。返回 false 表示 job 已中止。 */
async function switchAll(deps: ServerDeps, job: JobControl, ctx: DeskContext, heads: Heads): Promise<boolean> {
  const desk = ctx.desk.name;
  const { repos } = ctx.pool;
  const savedShas = new Map(heads.map(({ repo, headSha }) => [repo, headSha]));
  for (const [index, { name, defaultRef }] of repos.entries()) {
    const deskRepo = ctx.paths.repo(name);
    const refusal: { reason?: BlockedReason } = {};
    // 取得名额之后才核对：排队期间在 detached HEAD 上的新提交没有保管，切换后会失去全部 ref
    const matchesSaved = async (): Promise<Done> => {
      const head = await deps.repo.resolveCommit(deskRepo, "HEAD");
      if (head.ok && head.value === savedShas.get(name)) return { ok: true };
      refusal.reason = head.ok ? "head_changed" : "check_failed";
      return { ok: false, message: head.ok ? "保存提交之后 HEAD 又有变化，未切换该仓库" : head.message };
    };
    job.step({ desk, repo: name }, { status: "running" });
    const switched = await deps.repo.switchDetach(deskRepo, defaultRef, matchesSaved);
    if (switched.ok) {
      job.step({ desk, repo: name }, { status: "done", message: `已重置到 ${defaultRef}` });
      const { hookError } = switched.value;
      if (hookError !== null) {
        const message = `${name} 的代码已重置完成，但仓库自己的 post-checkout hook 报错，它要做的事可能没有做。hook 的输出：${hookError}`;
        job.addDeskStep({ desk, status: "skipped", message });
      }
      continue;
    }
    failStep(job, ctx, name, switched.message, refusal.reason);
    const names = repos.map((repo) => repo.name);
    const done = names.slice(0, index).join("、") || "无";
    const message = `已重置：${done}；未重置：${names.slice(index).join("、")}。可以处理后再次重置`;
    job.addDeskStep({ desk, status: "failed", message });
    job.abort({ blockedReason: refusal.reason });
    return false;
  }
  return true;
}

/** 只在全部仓都已复位之后调用。 */
async function finishReset(deps: ServerDeps, job: JobControl, { pool, desk }: DeskContext): Promise<void> {
  try {
    await deps.registry.mutate((draft) => {
      const saved = draft.pools.find(({ id }) => id === pool.id)?.desks.find(({ name }) => name === desk.name);
      if (!saved) return;
      delete saved.startTask;
      delete saved.viewing;
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    job.addDeskStep({
      desk: desk.name, status: "failed", message: `已全部重置，但清除新建分支的起点记录失败；再重置一次即可（${reason}）`,
    });
  }
}
