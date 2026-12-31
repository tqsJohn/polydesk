// 打开已有分支之前列出各仓的分支与占用。只读本机记录，不联网，不取锁。
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { BranchRepo, listBranchesRpc, RepoConfig } from "../../shared/rpc";
import { deskNotFound, findDeskByDir, runForEach } from "../desk-ops";
import { trunkRemote } from "../git/fetch";
import { realpathLoose } from "../paths";
import type { BranchHolder, BranchRef, Checked, DeskContext, PaseoApi, ServerDeps } from "../types";
import { readLastFetchAt } from "./status";

const BUDGET_MS = 18_000; // 同步 RPC 的总预算不超过 20 秒
const REPO_LIMIT = 4;

/** 占着分支的另一个位置。不属于本项目的任何工作区时没有 desk。 */
interface Occupant { desk?: string; path: string }
interface OpenableBranch extends BranchRef { occupant?: Occupant }
interface RepoBranches {
  remote: string | null; // 基准是本地分支时为 null
  branches: OpenableBranch[]; // 不含基准分支，最近提交的在前
}

/** 分支名 → 占着它的位置。本工作区自己占着的不算。 */
async function findOccupants({ pool, desk, paths }: DeskContext, repo: string, holders: readonly BranchHolder[]): Promise<Checked<Map<string, Occupant>>> {
  const desks = new Map<string, string>();
  for (const { name } of pool.desks) {
    const real = await realpathLoose(path.join(paths.root, name, repo));
    // 本工作区的解析不了，就会把自己当成别处；其他工作区的只是写不出名称
    if (real.ok) desks.set(real.value, name);
    else if (name === desk.name) return real;
  }
  const occupants = new Map<string, Occupant>();
  for (const { branch, path: target } of holders) {
    const real = await realpathLoose(target);
    const name = real.ok ? desks.get(real.value) : undefined;
    if (name !== desk.name) occupants.set(branch, { ...(name === undefined ? {} : { desk: name }), path: target });
  }
  return { ok: true, value: occupants };
}

/** 任何一项读不到都是失败，不当作没有分支或没有占用。 */
export async function readRepoBranches(
  deps: ServerDeps,
  ctx: DeskContext,
  { name, defaultRef }: RepoConfig,
  deadline?: number,
): Promise<Checked<RepoBranches>> {
  const { pool } = ctx;
  const mainRepo = path.join(pool.rootDir, pool.mainDeskName, name);
  const found = await trunkRemote(deps.runner, { mainRepo, defaultRef }, deadline);
  if (!found.ok) return found;
  const remote = found.value;
  const [refs, holders] = await Promise.all([
    deps.repo.listBranchRefs(mainRepo, remote, deadline),
    deps.repo.listBranchHolders(mainRepo, deadline),
  ]);
  if (!refs.ok) return refs;
  if (!holders.ok) return holders;
  const occupants = await findOccupants(ctx, name, holders.value);
  if (!occupants.ok) return occupants;
  const trunk = defaultRef.slice((remote === null ? "refs/heads/" : `refs/remotes/${remote}/`).length);
  const branches = refs.value
    .filter((branch) => branch.name !== trunk)
    .map((branch): OpenableBranch => ({ ...branch, occupant: occupants.value.get(branch.name) }))
    .sort((left, right) => right.committedAt.localeCompare(left.committedAt));
  return { ok: true, value: { remote, branches } };
}

const toOutput = ({ name, committedAt, occupant }: OpenableBranch): BranchRepo["branches"][number] => ({
  name, committedAt,
  occupiedByDesk: occupant?.desk, occupiedPath: occupant?.path,
});

export async function listBranches(
  deps: ServerDeps,
  _paseo: PaseoApi,
  { workspaceDir }: RpcInput<typeof listBranchesRpc>,
): Promise<RpcOutput<typeof listBranchesRpc>> {
  const deadline = Date.now() + BUDGET_MS;
  if (deps.registry.error()) return { blockedReason: "registry_error", repos: [] };
  const ctx = await findDeskByDir(deps, workspaceDir);
  if (!ctx) throw deskNotFound(workspaceDir);
  const [lastFetchAt, repos] = await Promise.all([
    readLastFetchAt(deps, ctx.pool, deadline),
    runForEach(ctx.pool.repos, REPO_LIMIT, async (repo): Promise<BranchRepo> => {
      const read = await readRepoBranches(deps, ctx, repo, deadline);
      if (!read.ok) return { repo: repo.name, checkMessage: read.message, branches: [] };
      const { remote, branches } = read.value;
      return { repo: repo.name, remote: remote ?? undefined, branches: branches.map(toOutput) };
    }),
  ]);
  return { lastFetchAt, repos };
}
