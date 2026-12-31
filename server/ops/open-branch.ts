// 打开已有分支：有该分支的仓库切过去，没有的切到基准分支最新。
// 同步检查 → job（fetch → 复查 → 为全部要切换的仓写 rescue ref → 逐仓切换）。检查与复查用同一个 planOpenBranch，
// 用户看到的逐仓结果就是执行时的判断。能预检的问题只要有一项，全部仓都不改动。
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { BlockedReason, BlockedRepo, OpenBranchRepo, openBranchRpc, RepoConfig } from "../../shared/rpc";
import { utcStamp } from "../data-dir";
import { busyResponse, deskNotFound, fetchBeforeJob, findDeskByDir, findDeskByName, guardWrite, runForEach, switchWithReindex } from "../desk-ops";
import { canTrack } from "../git/fetch";
import { inspectDesk } from "../safety";
import type { BeforeStart, Checked, DeskContext, JobControl, PaseoApi, RepoInspection, ServerDeps, Switched } from "../types";
import { InputError } from "../validate";
import { readRepoBranches } from "./branches";
import { checkHead, endViewing, type Stop, untilDeadline, updateDesk } from "./start-task";

type OpenBranchInput = RpcInput<typeof openBranchRpc>;
type OpenBranchOutput = RpcOutput<typeof openBranchRpc>;

const CHECK_LIMIT = 4;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const shortRef = (ref: string): string => ref.replace(/^refs\/(heads|remotes)\//, "");
const listNames = (names: readonly string[]): string => names.join("、") || "无";

// ---- 检查 ----

/** 要做的改动。branch 切到本地分支，有 forward 时先快进（两个提交是同一次读到的）；track 从该远端建立本地分支；detach 切到该 ref。 */
type Change =
  | { kind: "none" }
  | { kind: "branch"; forward?: { from: string; to: string } }
  | { kind: "track"; remote: string }
  | { kind: "detach"; ref: string };

interface PlannedRepo {
  name: string;
  defaultRef: string;
  deskRepo: string;
  mainRepo: string;
  /** 检查时的状态；切换之前 HEAD 必须仍是其中的 headSha。 */
  before: RepoInspection;
  /** 要打开的分支就是该仓的基准分支。 */
  isTrunk: boolean;
  result: OpenBranchRepo;
  change: Change;
}
type RepoPlan = { ok: true; repo: PlannedRepo } | { ok: false; blocked: BlockedRepo };
interface OpenPlan { blocked: BlockedRepo[]; repos: PlannedRepo[] }

async function planRepo(
  deps: ServerDeps,
  ctx: DeskContext,
  { name, defaultRef }: RepoConfig,
  before: RepoInspection,
  { branchName, purpose }: Pick<OpenBranchInput, "branchName" | "purpose">,
  deadline: number | undefined,
): Promise<RepoPlan> {
  const block = (reason: BlockedReason, message: string): RepoPlan => ({ ok: false, blocked: { repo: name, reason, message } });
  const failed = (message: string): RepoPlan => block("check_failed", message);
  const mainRepo = path.join(ctx.pool.rootDir, ctx.pool.mainDeskName, name);
  const read = await readRepoBranches(deps, ctx, { name, defaultRef }, deadline);
  if (!read.ok) return failed(read.message);
  const { remote, branches } = read.value;
  const isTrunk = defaultRef === (remote === null ? `refs/heads/${branchName}` : `refs/remotes/${remote}/${branchName}`);
  const planned = (result: Omit<OpenBranchRepo, "repo">, change: Change): RepoPlan =>
    ({ ok: true, repo: { name, defaultRef, deskRepo: ctx.paths.repo(name), mainRepo, before, isTrunk, result: { repo: name, ...result }, change } });

  const trunk = await untilDeadline(deps.repo.resolveCommit(mainRepo, defaultRef), deadline);
  if (!trunk.ok) return failed(trunk.message);
  const target = branches.find((branch) => branch.name === branchName);
  if (!target) {
    const base = { hasBranch: false, ref: shortRef(defaultRef) };
    if (before.branch === null && before.headSha === trunk.value) return planned({ action: "stay", ...base }, { kind: "none" });
    return planned({ action: "base", ...base }, { kind: "detach", ref: defaultRef });
  }

  const { localSha, remoteSha } = target;
  const remoteRef = `refs/remotes/${remote}/${branchName}`;
  /** 打开之后所在的提交，相对基准分支落后多少。只用于显示，基准失效由 fetchBeforeJob 拦截。 */
  const withBase = async (rev: string): Promise<Checked<{ behindBase?: number }>> => {
    if (trunk.value === null) return { ok: true, value: {} };
    const counted = await deps.repo.countDivergence(mainRepo, rev, trunk.value, deadline);
    return counted.ok ? { ok: true, value: { behindBase: counted.value.behind } } : counted;
  };

  if (purpose === "view") {
    const ref = remoteSha === undefined ? `refs/heads/${branchName}` : remoteRef;
    const base = await withBase(ref);
    if (!base.ok) return failed(base.message);
    const isThere = before.branch === null && before.headSha === (remoteSha ?? localSha);
    return planned({ action: "view", hasBranch: true, ref: shortRef(ref), ...base.value }, isThere ? { kind: "none" } : { kind: "detach", ref });
  }

  const isOpen = before.branch === branchName;
  if (!isOpen && target.occupant) {
    return block("branch_occupied", `分支 ${branchName} 已在 ${target.occupant.desk ?? target.occupant.path} 打开，不能在两处同时开发`);
  }
  if (localSha === undefined) {
    if (remote === null) return failed(`没有找到分支 ${branchName} 的提交`);
    const conflict = await untilDeadline(deps.repo.findBranchConflict(mainRepo, branchName), deadline);
    if (!conflict.ok) return failed(conflict.message);
    if (conflict.value !== null) return block("branch_exists", `已有本地分支 ${conflict.value}，与 ${branchName} 互为上下级，不能同时存在`);
    const trackable = await untilDeadline(canTrack(deps.runner, { mainRepo, defaultRef }, branchName), deadline);
    if (!trackable.ok) return failed(trackable.message);
    if (!trackable.value) {
      return failed(`这个仓库只获取部分分支（多为单分支克隆），不能建立跟踪远端的分支。请先在主工作区的该仓库执行 git remote set-branches --add ${remote} ${branchName}，或改用「只看不改」`);
    }
    const base = await withBase(remoteRef);
    if (!base.ok) return failed(base.message);
    return planned({ action: "create", hasBranch: true, ref: shortRef(remoteRef), ...base.value }, { kind: "track", remote });
  }

  const counted = remoteSha === undefined ? null : await deps.repo.countDivergence(mainRepo, localSha, remoteSha, deadline);
  if (counted && !counted.ok) return failed(counted.message);
  const divergence = counted?.value ?? {};
  // 已在该分支上时不快进：改动 ref 会使工作区中的文件与它不一致
  const forward = !isOpen && remoteSha !== undefined && counted?.value.ahead === 0 && counted.value.behind > 0 ? { from: localSha, to: remoteSha } : undefined;
  const base = await withBase(forward?.to ?? localSha);
  if (!base.ok) return failed(base.message);
  const action = isOpen ? "stay" : forward ? "forward" : "switch";
  const change: Change = isOpen ? { kind: "none" } : { kind: "branch", forward };
  return planned({ action, hasBranch: true, ref: branchName, ...base.value, ...divergence }, change);
}

async function planOpenBranch(
  deps: ServerDeps,
  ctx: DeskContext,
  input: Pick<OpenBranchInput, "branchName" | "purpose">,
  deadline?: number,
): Promise<OpenPlan> {
  const { repos } = ctx.pool;
  const { gates } = await inspectDesk(deps, ctx, repos, { deadline });
  const plans = await runForEach(repos.map((repo, index) => ({ repo, gate: gates[index] })), CHECK_LIMIT, async ({ repo, gate }): Promise<RepoPlan> => {
    if (gate.blocked !== null) return { ok: false, blocked: gate.blocked };
    if (gate.inspection === null) return { ok: false, blocked: { repo: repo.name, reason: "check_failed", message: "没有读到仓库的状态" } };
    return planRepo(deps, ctx, repo, gate.inspection, input, deadline);
  });
  return { blocked: plans.flatMap((plan) => (plan.ok ? [] : [plan.blocked])), repos: plans.flatMap((plan) => (plan.ok ? [plan.repo] : [])) };
}

const reposWithBranch = ({ repos }: OpenPlan): string[] => repos.filter(({ result }) => result.hasBranch).map(({ name }) => name);
const isSameSet = (left: readonly string[], right: readonly string[]): boolean =>
  new Set(left).size === new Set(right).size && left.every((name) => right.includes(name));

/** 全部仓一起看才能得出的拦截；逐仓的在 plan.blocked 中。expected 为 null 表示只检查。 */
function planProblem(plan: OpenPlan, expected: readonly string[] | null): "branch_missing" | "branch_changed" | null {
  const present = reposWithBranch(plan);
  if (present.length === 0) return "branch_missing";
  return expected === null || isSameSet(present, expected) ? null : "branch_changed";
}

// ---- job ----

const divergedText = ({ ahead = 0, behind = 0 }: OpenBranchRepo): string =>
  ahead > 0 && behind > 0 ? `；本地多 ${ahead} 个、远端多 ${behind} 个提交，没有合并` : "";

function doneText(branch: string, { isTrunk, result }: PlannedRepo): string {
  const { action, hasBranch, ref, ahead = 0, behind = 0 } = result;
  const why = isTrunk ? `${branch} 是该仓库的基准分支` : "没有此分支";
  switch (action) {
    case "stay":
      if (!hasBranch) return `${why}，已在基准分支最新，未改动`;
      return `已在 ${branch} 上，未改动${divergedText(result) || (behind > 0 && ahead === 0 ? `；落后远端 ${behind} 个提交，没有合并` : "")}`;
    case "switch":
      return `已切换到 ${branch}${divergedText(result)}`;
    case "forward":
      return `已快进 ${behind} 个提交并切换到 ${branch}`;
    case "create":
      return `已从 ${ref} 建立本地分支`;
    case "view":
      return `正在查看 ${ref}`;
    case "base":
      return `${why}，已切到基准分支最新`;
  }
}

async function applyRepo(deps: ServerDeps, branch: string, repo: PlannedRepo, beforeStart: BeforeStart): Promise<Checked<Switched>> {
  const { deskRepo, mainRepo, change } = repo;
  switch (change.kind) {
    case "none":
      return { ok: true, value: { hookError: null } };
    case "branch": {
      const { forward } = change;
      const moved = forward ? await deps.repo.fastForwardBranch(mainRepo, branch, forward.from, forward.to) : { ok: true as const };
      if (!moved.ok) return moved;
      const switched = await deps.repo.switchExisting(deskRepo, branch, beforeStart);
      return switched.ok || !forward ? switched : { ...switched, message: `${switched.message}。本地分支 ${branch} 已经快进` };
    }
    case "track":
      return deps.repo.switchTrack(deskRepo, branch, change.remote, beforeStart);
    case "detach":
      return deps.repo.switchDetach(deskRepo, change.ref, beforeStart);
  }
}

async function switchRepo(deps: ServerDeps, branch: string, repo: PlannedRepo): Promise<{ ok: true; value: Switched } | ({ ok: false } & Stop)> {
  const target = { deskRepo: repo.deskRepo, head: repo.before.headSha };
  // 只为尽早停下，不快进也不建分支；排队期间的新提交由 beforeStart 中的那一次发现
  const changed = await checkHead(deps, target);
  if (changed) return { ok: false, ...changed };
  const refusal: { reason?: BlockedReason } = {};
  const switched = await applyRepo(deps, branch, repo, async () => {
    const stop = await checkHead(deps, target);
    if (!stop) return { ok: true };
    refusal.reason = stop.reason;
    return { ok: false, message: stop.message };
  });
  return switched.ok ? switched : { ...switched, reason: refusal.reason };
}

/** 切换失败的仓是否仍与切换前完全相同。读不到的算不同。 */
async function isUntouched(deps: ServerDeps, { deskRepo, defaultRef, before }: PlannedRepo): Promise<boolean> {
  const now = await deps.repo.inspect(deskRepo, defaultRef);
  return now.ok && now.value.headSha === before.headSha && now.value.branch === before.branch && now.value.dirtyFiles === before.dirtyFiles;
}

/** 返回写入之前的值。value 为 undefined 时删除。 */
const writeViewing = (deps: ServerDeps, ctx: DeskContext, value: string | undefined): Promise<string | undefined> =>
  updateDesk(deps, ctx, (record) => {
    const previous = record.viewing;
    if (value === undefined) delete record.viewing;
    else record.viewing = value;
    return previous;
  });

/** 复查不通过时在 job 中写明原因并中止，返回 null。 */
async function recheck(deps: ServerDeps, job: JobControl, ctx: DeskContext, input: OpenBranchInput, expected: readonly string[]): Promise<OpenPlan | null> {
  const desk = ctx.desk.name;
  const plan = await planOpenBranch(deps, ctx, input);
  if (plan.blocked.length > 0) {
    for (const { repo, reason, message } of plan.blocked) job.step({ desk, repo }, { status: "failed", blockedReason: reason, message });
    job.abort({ blockedReason: plan.blocked[0].reason });
    return null;
  }
  const problem = planProblem(plan, expected);
  if (problem === null) return plan;
  const message = problem === "branch_missing"
    ? `获取远端更新后，没有仓库有分支 ${input.branchName}，未改动任何仓库`
    : `有分支 ${input.branchName} 的仓库现在是 ${listNames(reposWithBranch(plan))}，确认时是 ${listNames(expected)}，未改动任何仓库`;
  job.addDeskStep({ desk, status: "failed", message });
  job.abort({ blockedReason: problem });
  return null;
}

/** 按 repos 的顺序逐仓切换，失败即停。全部成功返回 true。 */
async function switchAll(deps: ServerDeps, job: JobControl, ctx: DeskContext, input: OpenBranchInput, pending: readonly PlannedRepo[]): Promise<boolean> {
  const desk = ctx.desk.name;
  const isView = input.purpose === "view";
  let previous: string | undefined;
  if (isView) {
    // 先记下再切换：切换到一半失败时，工作区不会被当作空闲
    try {
      previous = await writeViewing(deps, ctx, input.branchName);
    } catch (error) {
      job.addDeskStep({ desk, status: "failed", message: `记录正在查看的分支失败，未切换任何仓库：${errorText(error)}` });
      job.abort({});
      return false;
    }
  }
  for (const [index, repo] of pending.entries()) {
    const { name } = repo;
    job.step({ desk, repo: name }, { status: "running" });
    const switched = await switchRepo(deps, input.branchName, repo);
    if (switched.ok) {
      job.step({ desk, repo: name }, { status: "done", message: doneText(input.branchName, repo) });
      const { hookError } = switched.value;
      if (hookError !== null) {
        const message = `${name} 的代码已切换完成，但仓库自己的 post-checkout hook 报错，它要做的事可能没有做。hook 的输出：${hookError}`;
        job.addDeskStep({ desk, status: "skipped", message });
      }
      continue;
    }
    job.step({ desk, repo: name }, { status: "failed", blockedReason: switched.reason, message: switched.message });
    const names = pending.map((item) => item.name);
    const message = `已切换：${listNames(names.slice(0, index))}；未切换：${listNames(names.slice(index))}。处理后可以再次打开`;
    job.addDeskStep({ desk, status: "failed", message });
    if (isView && index === 0 && (await isUntouched(deps, repo))) {
      try {
        await writeViewing(deps, ctx, previous);
      } catch (error) {
        job.addDeskStep({ desk, status: "failed", message: `没有切换任何仓库，但工作区仍记为正在查看 ${input.branchName}，重置后恢复（${errorText(error)}）` });
      }
    }
    // 只切到基准分支的不算：其余仓还停在查看的提交上
    if (!isView && pending.slice(0, index).some(({ result }) => result.hasBranch)) await endViewing(deps, job, ctx);
    job.abort({ blockedReason: switched.reason });
    return false;
  }
  return true;
}

async function runOpenBranch(
  deps: ServerDeps,
  job: JobControl,
  ctx: DeskContext,
  input: OpenBranchInput,
  expected: readonly string[],
): Promise<void> {
  const { pool } = ctx;
  const desk = ctx.desk.name;
  if (!(await fetchBeforeJob(deps, job, { pool, repos: pool.repos, desks: [desk], confirmStaleBase: input.confirmStaleBase === true }))) return;
  const plan = await recheck(deps, job, ctx, input, expected);
  if (plan === null) return;

  const isStay = ({ change }: PlannedRepo): boolean => change.kind === "none";
  for (const repo of plan.repos.filter(isStay)) job.step({ desk, repo: repo.name }, { status: "done", message: doneText(input.branchName, repo) });
  const pending = plan.repos.filter((repo) => !isStay(repo));
  const stamp = utcStamp(deps.now());
  for (const { name, deskRepo, before } of pending) {
    const saved = await deps.repo.writeRescueRef(deskRepo, desk, stamp, before.headSha);
    if (saved.ok) continue;
    job.step({ desk, repo: name }, { status: "failed", blockedReason: "check_failed", message: `保存可恢复的提交失败，未切换任何仓库：${saved.message}` });
    return job.abort({ blockedReason: "check_failed" });
  }
  const switchPending = (): Promise<boolean> => switchAll(deps, job, ctx, input, pending);
  // 没有要切换的仓时不影响索引；只看不改仍要记下 viewing
  if (!(await (pending.length > 0 ? switchWithReindex(deps, job, ctx, switchPending) : switchPending()))) return;
  if (input.purpose === "view") return;

  try {
    await updateDesk(deps, ctx, (record) => {
      delete record.viewing;
    });
  } catch (error) {
    job.addDeskStep({ desk, status: "failed", message: `分支已打开，但更新工作区的记录失败；再打开一次即可（${errorText(error)}）` });
  }
}

// ---- 入口 ----

/** 用途或仓库不同的请求不算重复。 */
function signatureOf({ branchName, purpose, expectedRepos }: OpenBranchInput): string {
  if (expectedRepos === undefined) return "preview"; // 只检查的调用不与任何执行请求相同，工作区忙时一律为 desk_busy
  return JSON.stringify([branchName, purpose, [...expectedRepos].sort()]);
}

export async function openBranch(deps: ServerDeps, _paseo: PaseoApi, input: OpenBranchInput): Promise<OpenBranchOutput> {
  const deadline = Date.now() + 18_000; // 同步 RPC 的总预算不超过 20 秒
  const { workspaceDir, branchName, expectedRepos } = input;
  const rejected = (blockedReason: BlockedReason): OpenBranchOutput => ({ ok: false, blockedReason });

  if (deps.registry.error()) return rejected("registry_error");
  const found = await findDeskByDir(deps, workspaceDir);
  if (!found) throw deskNotFound(workspaceDir);
  const named = await deps.repo.checkBranchName(branchName);
  if (!named.ok) throw new InputError(named.message);
  // 主工作区不能重置，打开后退不回来
  if (found.isMain) throw new InputError("主工作区不能打开已有分支，请使用其他工作区");

  const { deskKey } = found;
  const request = { operation: "open-branch" as const, signature: signatureOf(input) };
  const busyOutput = (): OpenBranchOutput | null => {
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

  const plan = await planOpenBranch(deps, found, input, deadline);
  const repos = plan.repos.map(({ result }) => result);
  if (plan.blocked.length > 0) return { ok: false, blockedReason: plan.blocked[0].reason, blockedRepos: plan.blocked, repos };
  const problem = planProblem(plan, expectedRepos ?? null);
  if (problem !== null) return { ok: false, blockedReason: problem, repos };
  if (expectedRepos === undefined) return { ok: true, repos };

  // 检查期间书桌可能已变化，重新读取。从这里到启动 job 之间不得有 await
  const ctx = findDeskByName(deps, found.pool.id, found.desk.name);
  if (!ctx) throw deskNotFound(workspaceDir);
  if (ctx.desk.state !== "ready") return rejected("desk_not_ready");
  const lease = deps.deskLocks.tryAcquire(deskKey, request);
  if (!lease) return busyOutput() ?? rejected("desk_busy");
  const jobId = deps.jobs.start({
    kind: "open-branch",
    poolId: ctx.pool.id,
    steps: ctx.pool.repos.map(({ name }) => ({ desk: ctx.desk.name, repo: name, status: "pending" })),
    leases: [lease],
    run: (job) => runOpenBranch(deps, job, ctx, input, expectedRepos),
  });
  return { ok: true, jobId, repos };
}
