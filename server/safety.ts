// 复位、拆除、新建分支共用的安全检查：预检与 job 内的复查用同一组函数，同一状态得到相同结论。
// 只有查询成功且没有问题才放行，查询失败、超时、截断或抛错一律是 check_failed。
//
// 检查结果 → 结论：
//   inspect 失败、存在隐藏条目        → check_failed，原因在 blockedRepos 中
//   目录实际是同池的另一处子仓        → check_failed（findAlias）
//   进行中操作                        → operation_in_progress
//   未提交的改动                      → dirty
//   HEAD 与确认时不同                 → head_changed（compareHeads）
//   未推送                            → needsConfirm unpushed
//   没有任何 ref 的提交               → needsConfirm detached_commits
//   readDeskActivity 为 ok: false     → check_failed，blockedRepos 为空
//   activeAgents 非空                 → active_agent（含 initializing 与后台 Agent）
//   terminals、services               → needsConfirm terminals、services
//   fetch 失败                        → needsConfirm stale_base（fetchBeforeJob）
//   主干不能解析                      → check_failed（fetchBeforeJob）
// desk.reset、desk.remove 为 check_failed 时另带 message，由 checkFailedMessage 生成。
// 同时有硬拦截与待确认项时，只返回硬拦截。
import path from "node:path";
import type { BlockedReason, BlockedRepo, NeedsConfirm, RepoConfig } from "../shared/rpc";
import { runForEach } from "./desk-ops";
import { realpathLoose } from "./paths";
import type { Checked, DeskActivity, DeskContext, GitPrecheck, RepoGate, RepoInspection, ServerDeps } from "./types";

type Heads = GitPrecheck["heads"];
type ConfirmedHeads = ReadonlyArray<{ repo: string; headSha: string }>;

const INSPECT_LIMIT = 4;
const HIDDEN_SHOWN = 5;

// ---- Git 检查 ----

/** 返回第一个成立的拦截。 */
function findBlock(repo: string, { hiddenEntries, operations, dirtyFiles }: RepoInspection): BlockedRepo | null {
  if (hiddenEntries.length > 0) {
    const shown = hiddenEntries.slice(0, HIDDEN_SHOWN).join("、");
    return { repo, reason: "check_failed", message: `存在 skip-worktree 或 assume-unchanged 条目，无法确认是否有改动：${shown}` };
  }
  if (operations.length > 0) {
    const message = `正在进行：${operations.join("、")}，请先完成或自行中止；插件不会执行 --abort`;
    return { repo, reason: "operation_in_progress", message };
  }
  if (dirtyFiles > 0) return { repo, reason: "dirty", message: `${dirtyFiles} 个文件有未提交的改动` };
  return null;
}

/**
 * 子仓目录经 symlink 落在同池的另一处子仓时返回说明，没有则为 null。
 * repo.ts 按解析后的路径核对根目录，因为书桌可以移到别的磁盘再链接回来；指向别的书桌的在这里拦截，
 * 否则会改动那张书桌，也绕过主书桌保护。目录不存在的子仓同样适用。
 */
export async function findAlias({ pool, desk, paths }: DeskContext, repo: string): Promise<string | null> {
  const [root, own] = await Promise.all([realpathLoose(paths.root), realpathLoose(paths.repo(repo))]);
  if (!root.ok) return root.message;
  if (!own.ok) return own.message;
  if (own.value === path.join(root.value, desk.name, repo)) return null;
  for (const other of pool.desks) {
    for (const { name } of pool.repos) {
      if (other.name === desk.name && name === repo) continue;
      const location = `${other.name}/${name}`;
      const target = await realpathLoose(path.join(paths.root, location));
      // 解析失败的不可能与已解析出来的目录相同
      if (target.ok && target.value === own.value) return `${paths.repo(repo)} 经 symlink 指向 ${location}，请先移走该 symlink`;
    }
  }
  return null;
}

/** 没有 upstream 与 upstream 已删除都算未推送，不能当作 ahead 为 0。 */
const isUnpushed = ({ branch, upstream, ahead }: RepoInspection): boolean =>
  branch !== null && (upstream !== "tracking" || ahead > 0);

export async function inspectDesk(
  deps: ServerDeps,
  ctx: DeskContext,
  repos: RepoConfig[],
  options: { deadline?: number; extra?: (repo: RepoConfig) => Promise<BlockedRepo | null> } = {},
): Promise<GitPrecheck> {
  const { deadline, extra } = options;
  const gates = await runForEach(repos, INSPECT_LIMIT, async (repo): Promise<RepoGate> => {
    const { name } = repo;
    const failed = (message: string): BlockedRepo => ({ repo: name, reason: "check_failed", message });
    let inspection: RepoInspection | null = null;
    try {
      const checked = await deps.repo.inspect(ctx.paths.repo(name), repo.defaultRef, deadline);
      if (!checked.ok) return { repo: name, inspection, blocked: failed(checked.message) };
      const alias = await findAlias(ctx, name);
      if (alias !== null) return { repo: name, inspection, blocked: failed(alias) };
      inspection = checked.value;
      return { repo: name, inspection, blocked: findBlock(name, inspection) ?? (extra ? await extra(repo) : null) };
    } catch (error) {
      // 记到该仓，调用方按普通的拦截处理：job 内才会照常恢复 state
      return { repo: name, inspection, blocked: failed(error instanceof Error ? error.message : String(error)) };
    }
  });
  const blockedRepos = gates.flatMap(({ blocked }) => blocked ?? []);
  return {
    gates,
    heads: gates.flatMap(({ repo, inspection }) =>
      inspection === null
        ? []
        : {
            repo, headSha: inspection.headSha, unpushed: isUnpushed(inspection), detachedCommits: inspection.detachedCommits,
            unpushedCommits: inspection.unpushedCommits, upstream: inspection.upstream ?? undefined,
          },
    ),
    blockedRepos,
    blockedReason: blockedRepos[0]?.reason ?? null,
  };
}

// ---- 与用户的确认比较 ----

/** 多一个仓或少一个仓都算不同。调用方先处理 blockedReason；没有处理时这里也不放行，因为检查失败的仓不在 heads 中。 */
export function compareHeads(precheck: GitPrecheck, confirmed: ConfirmedHeads): "same" | "changed" {
  const { heads, blockedReason } = precheck;
  const shas = new Map(confirmed.map(({ repo, headSha }) => [repo, headSha]));
  const isSame = blockedReason === null && shas.size === heads.length && heads.every(({ repo, headSha }) => shas.get(repo) === headSha);
  return isSame ? "same" : "changed";
}

/** 只用于同步预检与执行调用，job 内的复查用 newGitConfirmations。 */
export function gitConfirmations(heads: Heads, confirmed: ConfirmedHeads): NeedsConfirm[] {
  const open = heads.filter((head) => !confirmed.some(({ repo, headSha }) => repo === head.repo && headSha === head.headSha));
  const needs: NeedsConfirm[] = [];
  if (open.some(({ unpushed }) => unpushed)) needs.push("unpushed");
  if (open.some(({ detachedCommits }) => detachedCommits > 0)) needs.push("detached_commits");
  return needs;
}

/**
 * job 内复查专用：before 为执行调用的预检结果，now 为复查结果，只返回 before 中没有的内容。
 * 不能把 confirmedHeads 传给 gitConfirmations 代替：HEAD 没有变，但 fetch 后才出现的 unpushed（如远端刚删除该分支）
 * 与 detached_commits 会被当成已确认。HEAD 是否一致由 compareHeads 判断，这里不返回 head_changed。
 */
export function newGitConfirmations(before: Heads, now: Heads): NeedsConfirm[] {
  const confirmed = now.filter((head) => {
    const seen = before.find(({ repo, headSha }) => repo === head.repo && headSha === head.headSha);
    return seen !== undefined && (!head.unpushed || seen.unpushed) && head.detachedCommits <= seen.detachedCommits;
  });
  return gitConfirmations(now, confirmed);
}

/** 服务只比较名称，不区分来自哪个 Workspace（K-14）。没有传清单等于一个也没有确认。 */
export function activityConfirmations(
  activity: DeskActivity,
  input: { confirmedTerminalIds?: string[]; confirmedServiceNames?: string[] },
): NeedsConfirm[] {
  const { confirmedTerminalIds = [], confirmedServiceNames = [] } = input;
  const needs: NeedsConfirm[] = [];
  if (activity.terminals.some(({ id }) => !confirmedTerminalIds.includes(id))) needs.push("terminals");
  if (activity.services.some(({ scriptName }) => !confirmedServiceNames.includes(scriptName))) needs.push("services");
  return needs;
}

// ---- 说明 ----

/** desk.reset、desk.remove 输出中的 message。归档中止的说明不经过这里。 */
export function checkFailedMessage(
  blockedReason: BlockedReason | null,
  blockedRepos: ReadonlyArray<BlockedRepo>,
  activity: Checked<DeskActivity> | null,
): string | undefined {
  if (blockedReason !== "check_failed") return undefined;
  const failed = blockedRepos.filter(({ reason }) => reason === "check_failed");
  if (failed.length > 0) return failed.map(({ repo, message }) => `${repo}：${message}`).join("；");
  return activity !== null && !activity.ok ? activity.message : undefined;
}
