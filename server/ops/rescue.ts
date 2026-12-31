// 可恢复提交：列出、自动删除冗余的 rescue ref、恢复与删除。冗余判断与 ref 改动都由 server/git/repo.ts 执行。
// 自动删除之后提交只由使它冗余的分支、tag 或主干保管，所以判断出错、到点没有做完时一律保留并列出。
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { listRescueRpc, resolveRescueRpc } from "../../shared/rpc";
import { guardWrite, runForEach } from "../desk-ops";
import type { Done, PaseoApi, PoolConfig, RescueRef, ServerDeps } from "../types";
import { InputError } from "../validate";

const REPO_LIMIT = 3;
const RPC_BUDGET_MS = 18_000; // 同步 RPC 的总预算不超过 20 秒

type RescueItem = RescueRef & { repo: string };
interface RescueSweep { items: RescueItem[]; failures: Array<{ repo: string; message: string }> }

const mainRepoPath = (pool: PoolConfig, repo: string): string => path.join(pool.rootDir, pool.mainDeskName, repo);

function findPool(deps: ServerDeps, poolId: string): PoolConfig {
  const pool = deps.registry.read().pools.find(({ id }) => id === poolId);
  if (!pool) throw new InputError("项目不存在，可能已被删除，请刷新页面");
  return pool;
}

/**
 * 列出与启动清理共用。items 是仍然保留的 rescue ref，从新到旧。冗余的不列出：deleteRedundant 为 true 时删除，
 * 删除失败或到 deadline 仍没有删除的照常列出；为 false 时只是略过。读不到的仓在 failures 中，不影响其他仓。
 */
export async function sweepRescueRefs(
  deps: ServerDeps,
  pool: PoolConfig,
  { deleteRedundant, deadline }: { deleteRedundant: boolean; deadline?: number },
): Promise<RescueSweep> {
  const isExpired = (): boolean => deadline !== undefined && Date.now() >= deadline;

  async function shouldList(mainRepo: string, defaultRef: string, { ref, sha }: RescueRef): Promise<boolean> {
    if (isExpired()) return true;
    const isRedundant = (): Promise<boolean> => deps.repo.isRescueRedundant(mainRepo, sha, defaultRef, deadline);
    if (!(await isRedundant())) return true;
    if (!deleteRedundant) return false;
    // 等名额可能要一分钟以上，其间使它冗余的分支或 tag 可能已被删除：取得名额之后再判断一次
    const recheck = async (): Promise<Done> => {
      if (!(await isRedundant())) return { ok: false, message: "提交已不在本地分支、tag 或基准分支中，保留" };
      return isExpired() ? { ok: false, message: "检查超时，已保留" } : { ok: true };
    };
    const deleted = await deps.repo.deleteRescueRef(mainRepo, ref, sha, recheck, deadline);
    return !deleted.ok;
  }

  const swept = await runForEach(pool.repos, REPO_LIMIT, async ({ name: repo, defaultRef }): Promise<RescueSweep> => {
    const mainRepo = mainRepoPath(pool, repo);
    const refs = await deps.repo.listRescueRefs(mainRepo);
    if (!refs.ok) return { items: [], failures: [{ repo, message: refs.message }] };
    const items: RescueItem[] = [];
    // 同一个仓逐个处理：并发删除会争用同一个 packed-refs 锁
    for (const rescue of refs.value) {
      if (await shouldList(mainRepo, defaultRef, rescue)) items.push({ repo, ...rescue });
    }
    return { items, failures: [] };
  });
  const byNewest = (left: RescueItem, right: RescueItem): number =>
    left.createdAt === right.createdAt ? 0 : left.createdAt < right.createdAt ? 1 : -1;
  return { items: swept.flatMap(({ items }) => items).sort(byNewest), failures: swept.flatMap(({ failures }) => failures) };
}

/** 只有读不到 registry 时没有列表；其他不能写入的情况仍返回列表，只是不执行自动删除。 */
export async function listRescue(
  deps: ServerDeps,
  _paseo: PaseoApi,
  { poolId }: RpcInput<typeof listRescueRpc>,
): Promise<RpcOutput<typeof listRescueRpc>> {
  const deadline = Date.now() + RPC_BUDGET_MS;
  if (deps.registry.error() !== null) return { blockedReason: "registry_error", items: [] };
  const pool = findPool(deps, poolId);
  const reason = await guardWrite(deps, pool);
  const { items, failures } = await sweepRescueRefs(deps, pool, { deleteRedundant: reason === null, deadline });
  if (failures.length > 0) {
    // 输出没有字段说明缺了哪个仓，返回不完整的列表会让用户误以为没有可恢复提交
    throw new Error(failures.map(({ repo, message }) => `${repo}：${message}`).join("；"));
  }
  return { items, blockedReason: reason ?? undefined };
}

async function requireBranchName(deps: ServerDeps, name: string | undefined): Promise<string> {
  if (!name) throw new InputError("恢复为分支时必须填写分支名");
  const valid = await deps.repo.checkBranchName(name);
  if (!valid.ok) throw new InputError(valid.message);
  return name;
}

/** 输出没有字段说明原因，只能写进日志。 */
function checkFailed(repo: string, message: string): RpcOutput<typeof resolveRescueRpc> {
  console.warn(`[polydesk] 未处理 ${repo} 的可恢复的提交：${message}`);
  return { ok: false, blockedReason: "check_failed" };
}

export async function resolveRescue(
  deps: ServerDeps,
  _paseo: PaseoApi,
  { poolId, repo, ref, sha, action, branchName }: RpcInput<typeof resolveRescueRpc>,
): Promise<RpcOutput<typeof resolveRescueRpc>> {
  const deadline = Date.now() + RPC_BUDGET_MS; // 到点仍在排队的改动不再执行：界面那时已显示超时
  if (deps.registry.error() !== null) return { ok: false, blockedReason: "registry_error" };
  const pool = findPool(deps, poolId);
  if (!pool.repos.some(({ name }) => name === repo)) throw new InputError(`项目中没有仓库「${repo}」，请刷新页面`);
  const branch = action === "restore" ? await requireBranchName(deps, branchName) : null;
  const reason = await guardWrite(deps, pool);
  if (reason !== null) return { ok: false, blockedReason: reason };

  const mainRepo = mainRepoPath(pool, repo);
  // 只列出 refs/polydesk/rescue/ 下的 ref，所以其他 ref 也在这里被拒绝
  const refs = await deps.repo.listRescueRefs(mainRepo);
  if (!refs.ok) return checkFailed(repo, refs.message);
  if (!refs.value.some((rescue) => rescue.ref === ref && rescue.sha === sha)) return checkFailed(repo, `找不到指向 ${sha} 的 ${ref}`);

  if (branch === null) {
    // 用户明确要求丢弃，不判断是否冗余
    const deleted = await deps.repo.deleteRescueRef(mainRepo, ref, sha, undefined, deadline);
    return deleted.ok ? { ok: true } : checkFailed(repo, deleted.message);
  }
  const conflict = await deps.repo.findBranchConflict(mainRepo, branch);
  if (!conflict.ok) return checkFailed(repo, conflict.message);
  if (conflict.value !== null) return { ok: false, blockedReason: "branch_exists" };
  // 不删除 rescue ref：它已被新分支包含，下次列出时按冗余规则删除
  const created = await deps.repo.createBranch(mainRepo, branch, sha, deadline);
  return created.ok ? { ok: true, branch } : checkFailed(repo, created.message);
}
