import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { deskStatusRpc, poolGitStatusRpc, RepoConfig, RepoGitStatus } from "../../shared/rpc";
import { findDeskByDir, runForEach } from "../desk-ops";
import { deskHealth, readDeskMounts, type RepoMount } from "../health";
import { adapterFor } from "../knowledge-adapter";
import { deskKey } from "../locks";
import { readOwner } from "../owner";
import type { Checked, DeskContext, MountState, PaseoApi, PoolConfig, ServerDeps } from "../types";

const BUDGET_MS = 18_000; // 同步 RPC 的总预算不超过 20 秒
const KNOWLEDGE_MS = 5_000; // 逐仓状态与它一起返回，最多为它等这么久
const REPO_LIMIT = 5;
const HIDDEN_SHOWN = 5;

const asFailure = (error: unknown): { ok: false; message: string } => ({ ok: false, message: error instanceof Error ? error.message : String(error) });
const mainRepoPath = (pool: PoolConfig, repo: string): string => path.join(pool.rootDir, pool.mainDeskName, repo);

/** 用于没有 deadline 参数的查询：到点仍没有结果就用 fallback，命令自己另有 5 秒超时。 */
async function within<T>(work: Promise<T>, deadline: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), deadline - Date.now());
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

// ---- 逐仓状态 ----

/** 不能检查该仓的原因；挂载完整时为 null。 */
function mountProblem(state: Checked<MountState>): string | null {
  if (!state.ok) return state.message;
  switch (state.value.kind) {
    case "ready":
      return null;
    case "missing":
      return "仓库目录不存在";
    case "interrupted_add":
      return "创建中断，需要补全";
    case "unsupported":
      return state.value.message;
  }
}

/** 检查失败时只有原因：带上任何数字，界面都可能把它显示为干净。 */
async function readRepoStatus(
  deps: ServerDeps,
  repoPath: string,
  { name: repo, defaultRef }: RepoConfig,
  mount: Checked<MountState>,
  deadline: number,
): Promise<RepoGitStatus> {
  const failed = (checkMessage: string): RepoGitStatus => ({ repo, check: "failed", checkMessage });
  const problem = mountProblem(mount);
  if (problem !== null) return failed(problem);
  // inspect 开头就核对 --show-toplevel。抛错只算该仓失败，其他仓照常显示
  const checked = await deps.repo.inspect(repoPath, defaultRef, deadline).catch(asFailure);
  if (!checked.ok) return failed(checked.message);
  const { headSha, branch, dirtyFiles, upstream, ahead, behind, behindBase, detachedCommits, unpushedCommits, operations, hiddenEntries } = checked.value;
  if (hiddenEntries.length > 0) {
    return failed(`存在 skip-worktree 或 assume-unchanged 条目，本地改动可能不显示：${hiddenEntries.slice(0, HIDDEN_SHOWN).join("、")}`);
  }
  return {
    repo,
    check: "ok",
    headSha,
    branch: branch ?? undefined,
    dirtyFiles,
    upstream: upstream ?? undefined,
    ahead: upstream === "tracking" ? ahead : undefined,
    behind,
    behindBase,
    detachedCommits,
    unpushedCommits,
    operations,
  };
}

const mountOf = (mounts: readonly RepoMount[], repo: string): Checked<MountState> =>
  mounts.find((item) => item.repo === repo)?.state ?? { ok: false, message: "无法获取仓库状态" };

async function readRepos(deps: ServerDeps, { pool, desk, paths, deskKey: key }: DeskContext, deadline: number) {
  const mounts = (await readDeskMounts(deps, pool, [desk], deadline)).get(desk.name) ?? [];
  const holder = deps.deskLocks.holder(key);
  const repos = await runForEach(pool.repos, REPO_LIMIT, (repo) =>
    readRepoStatus(deps, paths.repo(repo.name), repo, mountOf(mounts, repo.name), deadline));
  return { ...deskHealth({ desk, holder, mounts }), activeJobId: holder?.jobId, repos };
}

// ---- 提示 ----

async function readWarnings(deps: ServerDeps, pool: PoolConfig, deadline: number): Promise<string[]> {
  const [owner, git, trunks] = await Promise.all([
    readOwner(pool.rootDir, deps.registry.read().registryId),
    deps.runner.version(),
    Promise.all(pool.repos.map(({ name, defaultRef }) => {
      const commit = deps.repo.resolveCommit(mainRepoPath(pool, name), defaultRef).catch(asFailure);
      return within<Checked<string | null>>(commit, deadline, { ok: false, message: "查询超时" });
    })),
  ]);
  const warnings: string[] = [];
  if (owner.kind !== "own") {
    warnings.push(
      "项目的归属文件（.polydesk-owner.json）缺失或属于其他 PolyDesk，修改操作已暂停。请在 PolyDesk 页面打开该项目的设置，" +
        "点「重新扫描仓库」（缺失时会自动重建，属于其他 PolyDesk 时可以手动接管）",
    );
  }
  if (!git.supported) warnings.push(`Git 版本过低（${git.text}），需要 2.38 或更高版本才能执行修改操作`);
  for (const [index, { name, defaultRef }] of pool.repos.entries()) {
    const trunk = trunks[index];
    // 查询失败不等于主干已不存在，原因由该仓的检查给出
    if (!trunk.ok || trunk.value !== null) continue;
    warnings.push(
      `${name} 的基准分支 ${defaultRef} 已不存在（远端可能已改名或删除该分支），请在 PolyDesk 页面打开该项目的设置，` +
        "点「重新扫描仓库」后重新选择；该仓库的落后数不可用",
    );
  }
  return warnings;
}

export function readLastFetchAt(deps: ServerDeps, pool: PoolConfig, deadline: number): Promise<string | undefined> {
  const targets = pool.repos.map(({ name, defaultRef }) => ({ mainRepo: mainRepoPath(pool, name), defaultRef }));
  // 只用于显示：读不到就是「未知」，不影响逐仓状态
  const reading = deps.fetcher.lastFetchAt(targets).catch((error: unknown) => {
    console.warn("lastFetchAt 读取失败", error);
    return undefined;
  });
  return within(reading, deadline, undefined);
}

// ---- 知识链接 ----

type KnowledgeOutput = Pick<RpcOutput<typeof deskStatusRpc>, "knowledgeStatus" | "warnings">;

/** 不抛错：读不到时只多一条提示，不当作没有链接。主书桌是被链接的一方，不用查。 */
async function readKnowledge(deps: ServerDeps, { pool, paths, isMain }: DeskContext, budget: number): Promise<KnowledgeOutput> {
  const adapter = isMain ? null : adapterFor(deps, pool);
  if (!adapter) return { warnings: [] };
  const deadline = Math.min(budget, Date.now() + KNOWLEDGE_MS);
  const failed = (reason: string): KnowledgeOutput => ({ warnings: [`知识状态读取失败：${reason}`] });
  const reading = adapter
    .getDeskKnowledgeStatus({ mainDeskPath: path.join(pool.rootDir, pool.mainDeskName), deskPath: paths.desk }, { deadline })
    .then((knowledgeStatus): KnowledgeOutput => ({ knowledgeStatus, warnings: [] }), (error: unknown) => failed(asFailure(error).message));
  return within(reading, deadline, failed("Maestro 响应超时"));
}

/** 只读：不取书桌锁，归属标记异常或 Git 版本过低时照常返回，另在 warnings 中说明。 */
export async function deskStatus(
  deps: ServerDeps,
  _paseo: PaseoApi,
  { workspaceDir }: RpcInput<typeof deskStatusRpc>,
): Promise<RpcOutput<typeof deskStatusRpc>> {
  const deadline = Date.now() + BUDGET_MS;
  const unmanaged = { isManaged: false, isMain: false, repos: [], warnings: [] };
  const registryError = deps.registry.error();
  if (registryError) return { ...unmanaged, registryError };
  const context = await findDeskByDir(deps, workspaceDir);
  if (!context) return unmanaged;

  const { pool, desk, isMain } = context;
  const [current, warnings, lastFetchAt, knowledge] = await Promise.all([
    readRepos(deps, context, deadline),
    readWarnings(deps, pool, deadline),
    readLastFetchAt(deps, pool, deadline),
    readKnowledge(deps, context, deadline),
  ]);
  return {
    isManaged: true, isMain, poolId: pool.id, deskName: desk.name, deskState: desk.state, ...current, lastFetchAt,
    viewing: desk.viewing,
    ...knowledge,
    warnings: [...warnings, ...knowledge.warnings],
  };
}

/**
 * 总览页用的逐仓状态，只读，不联网，不取书桌锁。忙的与不完整的书桌不返回。
 * 全部书桌的子仓一起排队：同时检查的仓数不随书桌数增加，其他命令也不用等它们全部结束。
 */
export async function poolGitStatus(
  deps: ServerDeps,
  _paseo: PaseoApi,
  _input: RpcInput<typeof poolGitStatusRpc>,
): Promise<RpcOutput<typeof poolGitStatusRpc>> {
  const deadline = Date.now() + BUDGET_MS;
  if (deps.registry.error()) return { pools: [] }; // 原因由 pool.list 返回
  const pools = await Promise.all(deps.registry.read().pools.map(async (pool) => {
    const mounts = await readDeskMounts(deps, pool, pool.desks, deadline);
    const desks = pool.desks.flatMap((desk) => {
      const deskMounts = mounts.get(desk.name) ?? [];
      const { health } = deskHealth({ desk, holder: deps.deskLocks.holder(deskKey(pool.id, desk.name)), mounts: deskMounts });
      return health === "ok" ? [{ name: desk.name, mounts: deskMounts }] : [];
    });
    return { pool, desks };
  }));
  const targets = pools.flatMap(({ pool, desks }) => desks.flatMap((desk) => pool.repos.map((repo) => ({ pool, desk, repo }))));
  const statuses = await runForEach(targets, REPO_LIMIT, ({ pool, desk, repo }) =>
    readRepoStatus(deps, path.join(pool.rootDir, desk.name, repo.name), repo, mountOf(desk.mounts, repo.name), deadline));
  const reposOf = (name: string, poolId: string): RepoGitStatus[] =>
    statuses.filter((_, index) => targets[index].desk.name === name && targets[index].pool.id === poolId);
  return {
    pools: pools.map(({ pool, desks }) => ({ poolId: pool.id, desks: desks.map(({ name }) => ({ name, repos: reposOf(name, pool.id) })) })),
  };
}
