import type { RpcOutput } from "@getpaseo/plugin";
import type { DeskSummary, poolGitStatusRpc, RepoConfig, RepoGitStatus } from "../../shared/rpc";
import { repoProblem } from "./status";

/** 一个系统中各书桌逐仓的 Git 状态，以书桌名为键；没有的表示还没有读到。 */
export type DeskGit = Readonly<Record<string, readonly RepoGitStatus[] | undefined>>;

/** 以系统 id 为键。 */
export const toDeskGit = ({ pools }: RpcOutput<typeof poolGitStatusRpc>): Record<string, DeskGit | undefined> =>
  Object.fromEntries(pools.map(({ poolId, desks }) => [poolId, Object.fromEntries(desks.map(({ name, repos }) => [name, repos]))]));

/** idle 表示可以放心拿来新建分支；unknown 是还没有读到；failed 是有子仓检查失败，不能当作空闲。 */
export type DeskUse = "idle" | "used" | "unknown" | "failed";

/** 主干的分支名。远端名中有斜杠时对不上，该书桌只会多算作使用中。 */
export const trunkBranch = (defaultRef: string | undefined): string | undefined => defaultRef?.replace(/^refs\/(heads|remotes\/[^/]+)\//, "");

/** 停在主干分支上不算占用：主书桌平时就在那里。 */
const workBranch = ({ repo, branch }: RepoGitStatus, repos: readonly RepoConfig[]): string | undefined =>
  branch === trunkBranch(repos.find(({ name }) => name === repo)?.defaultRef) ? undefined : branch;

/** 有未提交、未推送的内容，或有进行中的操作。检查失败的子仓不能据此认为没有。 */
const hasLocalWork = ({ dirtyFiles, unpushedCommits, operations }: RepoGitStatus): boolean => Boolean(dirtyFiles || unpushedCommits || operations?.length);

const isTouched = (status: RepoGitStatus, repos: readonly RepoConfig[]): boolean => hasLocalWork(status) || workBranch(status, repos) !== undefined;

export function deskUse(
  { viewing }: Pick<DeskSummary, "viewing">,
  git: readonly RepoGitStatus[] | undefined,
  repos: readonly RepoConfig[],
): DeskUse {
  if (viewing !== undefined) return "used"; // 只看不改的停在提交上，从 Git 状态看不出来
  if (git === undefined) return "unknown";
  if (git.some(({ check }) => check === "failed")) return "failed";
  return git.some((status) => isTouched(status, repos)) ? "used" : "idle";
}

// ---- 书桌行中的汇总 ----

/** 落后主干的列名。各仓的主干不同名时写不出是哪一个。 */
export function behindLabel(repos: readonly RepoConfig[]): string {
  const [name, ...others] = new Set(repos.map(({ defaultRef }) => trunkBranch(defaultRef)));
  return `落后${name === undefined || others.length > 0 ? "基准分支" : ` ${name}`}`;
}

/** 只看不改的工作区正在做什么。 */
export const viewingLabel = (branch: string): string => `正在查看 ${branch}`;

export interface ChangeCount { count: number; where: string }

export interface DeskChanges {
  /** 没有时为 null。有子仓检查失败时不能据此认为没有改动。 */
  uncommitted: ChangeCount | null;
  unpushed: ChangeCount | null;
  /** 主干以外的分支，去重。 */
  branches: string[];
  /** 有改动、有进行中操作或在主干以外分支上的子仓。 */
  touchedRepos: string[];
  operations: string[];
  /** 落后主干最多的子仓落后多少，都没有落后或不知道时为 null。 */
  behindBase: number | null;
  /** 每项写明子仓与原因。 */
  failures: string[];
}

function sumOf(git: readonly RepoGitStatus[], countOf: (status: RepoGitStatus) => number | undefined): ChangeCount | null {
  const counted = git.flatMap((status) => {
    const count = countOf(status);
    return count ? [{ repo: status.repo, count }] : [];
  });
  if (counted.length === 0) return null;
  const where = counted.length === 1 ? counted[0].repo : `${counted[0].repo} 等 ${counted.length} 个`;
  return { count: counted.reduce((sum, { count }) => sum + count, 0), where };
}

export function deskChanges(git: readonly RepoGitStatus[], repos: readonly RepoConfig[]): DeskChanges {
  const touched = git.filter((status) => isTouched(status, repos));
  return {
    uncommitted: sumOf(git, ({ dirtyFiles }) => dirtyFiles),
    unpushed: sumOf(git, ({ unpushedCommits }) => unpushedCommits),
    branches: [...new Set(touched.flatMap((status) => workBranch(status, repos) ?? []))],
    touchedRepos: touched.map(({ repo }) => repo),
    operations: git.flatMap(({ repo, operations = [] }) => (operations.length === 0 ? [] : [`${repo} 正在进行 ${operations.join("、")}`])),
    behindBase: Math.max(0, ...git.map(({ behindBase = 0 }) => behindBase)) || null,
    failures: git.flatMap((status) => {
      const problem = repoProblem(status);
      return problem === null ? [] : [`${status.repo} ${problem}`];
    }),
  };
}
