// 经验回流的两个 RPC：读取待审条数与整理指令，手动收集。复位与拆除时的自动收集不经过这里。
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { knowledgeCollectRpc, knowledgeInboxRpc } from "../../shared/rpc";
import { curateInstruction } from "../curate-instruction";
import { guardWrite } from "../desk-ops";
import { collectAll, MAESTRO_OFF, readInbox, unavailableReason } from "../knowledge-inbox";
import type { PaseoApi, PoolConfig, ServerDeps } from "../types";
import { InputError } from "../validate";

/** 同步 RPC 总预算 20 秒，留 2 秒给超时后终止进程。 */
const BUDGET_MS = 18_000;

function findPool(deps: ServerDeps, poolId: string): PoolConfig {
  const pool = deps.registry.read().pools.find(({ id }) => id === poolId);
  if (!pool) throw new InputError("项目不存在，可能已被删除，请刷新页面");
  return pool;
}

/** 只读：不检查归属标记，也不建立待审 Session。读不出时只给原因，不返回 0。 */
export async function readKnowledgeInbox(
  deps: ServerDeps,
  _paseo: PaseoApi,
  { poolId, includeAuto = false }: RpcInput<typeof knowledgeInboxRpc>,
  budgetMs = BUDGET_MS,
): Promise<RpcOutput<typeof knowledgeInboxRpc>> {
  const deadline = Date.now() + budgetMs;
  if (deps.registry.error() !== null) return { blockedReason: "registry_error", warnings: [] };
  const pool = findPool(deps, poolId);
  const mainWorkspaceId = pool.desks.find(({ name }) => name === pool.mainDeskName)?.paseoWorkspaceId;
  const unavailable = await unavailableReason(deps, pool, deadline);
  if (unavailable !== null) return { mainWorkspaceId, detail: unavailable, warnings: [] };
  const inbox = await readInbox(deps, pool, deadline);
  if (!inbox.ok) return { mainWorkspaceId, detail: inbox.message, warnings: [] };
  const { sessions, pending, autoPending } = inbox.value;
  const sessionIds = sessions.filter((session) => session.pending > 0 && (includeAuto || !session.auto)).map(({ id }) => id);
  return { pending, autoPending, instruction: curateInstruction({ sessionIds }), mainWorkspaceId, warnings: [] };
}

/** 各系统最近一次手动收集。 */
const manualJobs = new Map<string, string>();

export async function collectKnowledge(
  deps: ServerDeps,
  _paseo: PaseoApi,
  { poolId }: RpcInput<typeof knowledgeCollectRpc>,
): Promise<RpcOutput<typeof knowledgeCollectRpc>> {
  if (deps.registry.error() !== null) return { blockedReason: "registry_error", warnings: [] };
  const found = findPool(deps, poolId);
  const blockedReason = await guardWrite(deps, found);
  if (blockedReason !== null) return { blockedReason, warnings: [] };
  const unavailable = await unavailableReason(deps, found, Date.now() + BUDGET_MS);
  if (unavailable !== null) return { detail: unavailable, warnings: [] };

  // 检查期间设置可能已改变，重新读取。从这里到 start 不能有 await，否则同时发出的两次请求会各启动一个 job
  const pool = findPool(deps, poolId);
  if (pool.knowledgeEngine !== "maestro") return { detail: MAESTRO_OFF, warnings: [] };
  const latest = manualJobs.get(poolId);
  if (latest !== undefined && deps.jobs.get(latest)?.status === "running") return { jobId: latest, warnings: [] };
  const jobId = deps.jobs.start({ kind: "collect", poolId, steps: [], leases: [], run: (job) => collectAll(deps, job, pool) });
  manualJobs.set(poolId, jobId);
  return { jobId, warnings: [] };
}
