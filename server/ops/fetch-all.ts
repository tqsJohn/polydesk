import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { fetchAllRpc, JobStep } from "../../shared/rpc";
import { busyResponse, deskNotFound, findDeskByDir, guardWrite, runForEach } from "../desk-ops";
import type { FetchOutcome, JobControl, PaseoApi, PoolConfig, ServerDeps } from "../types";

const REQUEST = { operation: "fetch-all", signature: "fetch-all" } as const;

function stepResult(outcome: FetchOutcome): Pick<JobStep, "status" | "message"> {
  switch (outcome.status) {
    case "fetched":
      return { status: "done", message: "已更新" };
    case "skipped":
      return { status: "skipped", message: "基准分支是本地分支，无需获取" };
    case "failed":
      return { status: "failed", message: outcome.message };
  }
}

/** 全部子仓同时发起，并发只由 runner 限制：多张书桌的请求才能落在同一次进行中的 fetch 上。 */
async function fetchRepos(deps: ServerDeps, job: JobControl, pool: PoolConfig, desk: string): Promise<void> {
  await runForEach(pool.repos, pool.repos.length, async ({ name, defaultRef }) => {
    const outcome = await deps.fetcher.fetch({ mainRepo: path.join(pool.rootDir, pool.mainDeskName, name), defaultRef });
    job.step({ desk, repo: name }, stepResult(outcome));
  });
}

/** 任何 state 的书桌都可以执行：残缺与目录丢失的书桌在拆除之前也要用到。 */
export async function fetchAll(
  deps: ServerDeps,
  _paseo: PaseoApi,
  { workspaceDir }: RpcInput<typeof fetchAllRpc>,
): Promise<RpcOutput<typeof fetchAllRpc>> {
  if (deps.registry.error() !== null) return { blockedReason: "registry_error" };
  const context = await findDeskByDir(deps, workspaceDir);
  if (!context) throw deskNotFound(workspaceDir);
  const { pool, desk, deskKey } = context;

  const holder = deps.deskLocks.holder(deskKey);
  if (holder) return busyResponse(holder, REQUEST);
  const blockedReason = await guardWrite(deps, pool);
  if (blockedReason !== null) return { blockedReason };

  // 从这里到 jobs.start 之间不能有 await，否则占用者会有一段时间没有 jobId
  const lease = deps.deskLocks.tryAcquire(deskKey, REQUEST);
  if (!lease) {
    const occupant = deps.deskLocks.holder(deskKey);
    return occupant ? busyResponse(occupant, REQUEST) : { blockedReason: "desk_busy" };
  }
  const jobId = deps.jobs.start({
    kind: "fetch-all",
    poolId: pool.id,
    steps: pool.repos.map(({ name }) => ({ desk: desk.name, repo: name, status: "pending" })),
    leases: [lease],
    run: (job) => fetchRepos(deps, job, pool, desk.name),
  });
  return { jobId };
}
