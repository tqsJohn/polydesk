// 知识的两个 RPC：读取待审条数与各书桌的 Wiki 是否最新，手动同步 Wiki。
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { knowledgeInboxRpc, syncWikiRpc } from "../../shared/rpc";
import { shellQuote } from "../../shared/shell";
import { guardWrite, runForEach, wikiPaths } from "../desk-ops";
import { busyText } from "../health";
import { deskKey } from "../locks";
import { countPending, readStrays } from "../proposals";
import type { PaseoApi, PoolConfig, ServerDeps } from "../types";
import { InputError } from "../validate";
import { readSourceProblem, readWikiStatus, syncWiki } from "../wiki";

/** 同步 RPC 总预算 20 秒，留 2 秒给超时后终止进程。 */
const BUDGET_MS = 18_000;
const EVOLVE_OFF = "项目没有启用 Evolve";
const SYNC = { operation: "sync-wiki", signature: "sync-wiki" } as const;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function findPool(deps: ServerDeps, poolId: string): PoolConfig {
  const pool = deps.registry.read().pools.find(({ id }) => id === poolId);
  if (!pool) throw new InputError("项目不存在，可能已被删除，请刷新页面");
  return pool;
}

const copiesOf = ({ desks, mainDeskName }: PoolConfig) => desks.filter(({ name, state }) => name !== mainDeskName && state === "ready");

/** 只读：不检查归属标记。读不出条数时只给原因，不返回 0。 */
export async function readKnowledgeInbox(
  deps: ServerDeps,
  _paseo: PaseoApi,
  { poolId }: RpcInput<typeof knowledgeInboxRpc>,
  budgetMs = BUDGET_MS,
): Promise<RpcOutput<typeof knowledgeInboxRpc>> {
  const deadline = Date.now() + budgetMs;
  if (deps.registry.error() !== null) return { blockedReason: "registry_error", warnings: [] };
  const pool = findPool(deps, poolId);
  if (pool.knowledgeEngine !== "evolve") return { detail: EVOLVE_OFF, warnings: [] };
  const mainDesk = path.join(pool.rootDir, pool.mainDeskName);
  const sourceProblem = await readSourceProblem(mainDesk).catch((error: unknown) => `主工作区的 wiki/ 读取失败：${errorText(error)}`);
  const [counted, { strays, failures }, states] = await Promise.all([
    countPending(deps, mainDesk, deadline),
    readStrays(deps, pool, pool.desks, deadline),
    runForEach(sourceProblem === null ? copiesOf(pool) : [], 3, async ({ name }) => {
      const status = await readWikiStatus({ mainDesk, deskPath: path.join(pool.rootDir, name) }).catch((error: unknown) => errorText(error));
      return { name, status };
    }),
  ]);
  const unreadable = states.flatMap(({ name, status }) => (typeof status === "string" ? [`${name} 的 Wiki 状态读取失败：${status}`] : []));
  return {
    ...(counted.ok ? { pending: counted.value } : { detail: counted.message }),
    strays,
    outdated: states.flatMap(({ name, status }) => (typeof status !== "string" && !status.synced ? [name] : [])),
    command: `evolve kb ui --root ${shellQuote(mainDesk)}`,
    warnings: [...failures.map(({ place, message }) => `${place} 的待审提案读取失败：${message}`), ...(sourceProblem === null ? [] : [sourceProblem]), ...unreadable],
  };
}

/** 逐张取锁，正在操作的略过。文件很少，直接完成后返回，不建 job。 */
export async function syncWikis(
  deps: ServerDeps,
  _paseo: PaseoApi,
  { poolId }: RpcInput<typeof syncWikiRpc>,
): Promise<RpcOutput<typeof syncWikiRpc>> {
  if (deps.registry.error() !== null) return { blockedReason: "registry_error", synced: [], warnings: [] };
  const blockedReason = await guardWrite(deps, findPool(deps, poolId));
  if (blockedReason !== null) return { blockedReason, synced: [], warnings: [] };
  const pool = findPool(deps, poolId); // 检查期间设置可能已改变
  if (pool.knowledgeEngine !== "evolve") return { detail: EVOLVE_OFF, synced: [], warnings: [] };

  const sourceProblem = await readSourceProblem(path.join(pool.rootDir, pool.mainDeskName));
  if (sourceProblem !== null) return { detail: sourceProblem, synced: [], warnings: [] };
  const synced: string[] = [];
  const warnings: string[] = [];
  for (const { name } of copiesOf(pool)) {
    const key = deskKey(poolId, name);
    const lease = deps.deskLocks.tryAcquire(key, SYNC);
    if (lease === null) {
      const holder = deps.deskLocks.holder(key);
      warnings.push(`${name} 未同步：${holder === null ? "工作区正忙，请重试" : busyText(holder)}`);
      continue;
    }
    try {
      // 取锁之前可能已删除，不能把目录再建出来
      if (!copiesOf(findPool(deps, poolId)).some((desk) => desk.name === name)) continue;
      const { result, message, isNotice } = await syncWiki(wikiPaths(deps, pool, name));
      if (result === "synced") synced.push(name);
      if (result === "skipped" || result === "missing" || isNotice) warnings.push(`${name}：${message}`);
    } catch (error) {
      warnings.push(`${name} 未同步：${errorText(error)}`);
    } finally {
      lease.release();
    }
  }
  return { synced, warnings };
}
