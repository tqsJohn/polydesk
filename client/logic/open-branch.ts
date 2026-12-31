// 打开已有分支的对话框：列表、各仓结果的文字与能否提交。
import type { RpcInput } from "@getpaseo/plugin";
import type { BranchRepo, OpenBranchRepo, openBranchRpc } from "../../shared/rpc";
import { elapsedText, type Hint } from "./messages";

type OpenBranchInput = RpcInput<typeof openBranchRpc>;
export type Purpose = OpenBranchInput["purpose"];

// ---- 分支列表 ----

interface BranchRow { name: string; detail: string; /** 已在别处打开，不能同时开发。 */ disabled: boolean }

const SHOWN = 8;

const sinceText = (iso: string, now: Date): string => elapsedText(now.getTime() - new Date(iso).getTime());

/** 各仓的同名分支合为一行，最近提交的在前。 */
export function branchRows(repos: readonly BranchRepo[], purpose: Purpose, now: Date): BranchRow[] {
  const found = new Map<string, { repos: string[]; committedAt: string; occupant?: string }>();
  for (const { repo, branches } of repos) {
    for (const { name, committedAt, occupiedByDesk, occupiedPath } of branches) {
      const row = found.get(name) ?? { repos: [], committedAt };
      row.repos.push(repo);
      row.committedAt = row.committedAt > committedAt ? row.committedAt : committedAt;
      row.occupant ??= occupiedByDesk ?? occupiedPath;
      found.set(name, row);
    }
  }
  const whereText = (names: readonly string[]): string => (names.length > 1 && names.length === repos.length ? `全部 ${names.length} 个仓库` : names.join("、"));
  return [...found]
    .sort(([, left], [, right]) => right.committedAt.localeCompare(left.committedAt))
    .map(([name, { repos: names, committedAt, occupant }]) => {
      const disabled = purpose === "develop" && occupant !== undefined;
      return { name, disabled, detail: disabled ? `已在 ${occupant} 打开，不能在两个工作区同时开发` : `${whereText(names)} · ${sinceText(committedAt, now)}` };
    });
}

/** 最多列 8 行，另给出名称相符的有几行、其中几行没有列出。已选的总是列出，不在其中时排在最前。 */
export function filterRows(rows: readonly BranchRow[], filter: string, selected: string | null): { shown: BranchRow[]; matched: number; hidden: number } {
  const text = filter.trim().toLowerCase();
  const matched = rows.filter(({ name }) => name.toLowerCase().includes(text));
  const shown = matched.slice(0, SHOWN);
  const chosen = shown.some(({ name }) => name === selected) ? undefined : rows.find(({ name }) => name === selected);
  return { shown: chosen === undefined ? shown : [chosen, ...shown], matched: matched.length, hidden: matched.filter((row) => row !== chosen).length - shown.filter((row) => row !== chosen).length };
}

/** 列表下面的说明。 */
export function listText({ matched, hidden }: ReturnType<typeof filterRows>, total: number, lastFetchAt: string | undefined, now: Date): string {
  const fetched = `上次获取远端更新：${lastFetchAt === undefined ? "未知" : sinceText(lastFetchAt, now)}`;
  if (total === 0) return `没有可以打开的分支。${fetched}`;
  if (matched === 0) return `没有名称相符的分支。刚推送的分支要先获取远端更新才看得到。${fetched}`;
  return hidden === 0 ? fetched : `还有 ${hidden} 个，输入名称筛选。${fetched}`;
}

/** 没有获取远端更新的仓库，只列出了本地分支。 */
export const localOnlyRepos = (repos: readonly BranchRepo[]): string[] =>
  repos.filter(({ remote, checkMessage }) => remote === undefined && checkMessage === undefined).map(({ repo }) => repo);

// ---- 各仓库的结果 ----

/** branch 是所选的分支，base 是该仓基准分支的名称。 */
export function repoResultText({ action, hasBranch, ref, ahead = 0, behind = 0, behindBase }: OpenBranchRepo, branch: string, base: string): string {
  if (!hasBranch) return branch === base ? `${base} 是基准分支，停在最新` : `没有此分支，停在 ${base} 最新`;
  const diverged = ahead > 0 && behind > 0 ? `本地多 ${ahead} 个、远端多 ${behind} 个提交，不会合并` : null;
  if (action === "stay") return ["已在该分支上", diverged ?? (behind > 0 ? `落后远端 ${behind} 个提交，请自行合入` : null)].filter((part) => part !== null).join("，");
  if (diverged !== null) return diverged;
  if (action === "forward") return `本地落后，先更新 ${behind} 个提交再切换`;
  const baseText = behindBase === undefined ? null : behindBase === 0 ? `未落后 ${base}` : `落后 ${base} ${behindBase}`;
  return [action === "view" ? `查看 ${ref} 的最新提交` : "切到该分支", baseText].filter((part) => part !== null).join("，");
}

/** 用户确认的、有该分支的仓库，提交时带上，服务端据此发现变化。 */
export const reposWithBranch = (repos: readonly OpenBranchRepo[]): string[] => repos.filter(({ hasBranch }) => hasBranch).map(({ repo }) => repo);

// ---- 提交 ----

export interface OpenSubmission { branchName: string; purpose: Purpose; expectedRepos: readonly string[] }

export const toOpenBranchRequest = (workspaceDir: string, { branchName, purpose, expectedRepos }: OpenSubmission, confirmStaleBase?: true): OpenBranchInput =>
  ({ workspaceDir, branchName, purpose, expectedRepos: [...expectedRepos], confirmStaleBase });

/** 重试时沿用上一次提交的内容，不取对话框中后来的改动。 */
export const retryText = ({ branchName, purpose }: OpenSubmission): string =>
  `将按上次的选择${purpose === "view" ? "查看" : "继续开发"} ${branchName}，各仓库都以本机的记录为准`;

/** 各仓的检查进行到哪里：waiting 是正在获取更新或检查，refused 是有原因不能打开。 */
export type CheckState = "waiting" | "refused" | "ready";

/** 不能提交的原因。 */
export function openBranchProblem({ branch, check }: { branch: string | null; check: CheckState }): Hint | null {
  if (branch === null) return { action: "选择", what: "分支" };
  if (check === "waiting") return "正在检查各仓库";
  return check === "refused" ? "现在不能打开，原因见「各仓库」" : null;
}
