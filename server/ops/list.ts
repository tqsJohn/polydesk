import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { DeskSummary, dismissJobsRpc, listPoolsRpc, PoolSummary } from "../../shared/rpc";
import { listBackups } from "../backup";
import { parseUtcStamp } from "../data-dir";
import { deskHealth, readDeskMounts, repoStates } from "../health";
import { listKeptLegacyFiles } from "../legacy-files";
import { deskKey } from "../locks";
import type { PaseoApi, PoolConfig, ServerDeps } from "../types";

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? String(error);

/** 不存在时为 null，其他错误照常抛出，不当作空。 */
async function orMissing<T>(target: string, reading: Promise<T>): Promise<T | null> {
  try {
    return await reading;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw new Error(`无法读取 ${target}：${errorCode(error)}`);
  }
}

async function listQuarantine(rootDir: string): Promise<PoolSummary["quarantine"]> {
  const quarantineDir = path.join(rootDir, ".polydesk-quarantine");
  const names = (await orMissing(quarantineDir, readdir(quarantineDir))) ?? [];
  const entries = await Promise.all(names.sort().map(async (name) => {
    const target = path.join(quarantineDir, name);
    const stamp = /-(\d{8}T\d{9}Z)$/.exec(name)?.[1];
    const createdAt = (stamp ? parseUtcStamp(stamp) : null) ?? (await orMissing(target, lstat(target)))?.mtime;
    // 列出之后被用户清理掉的，不再列出
    return createdAt ? [{ path: target, createdAt: createdAt.toISOString() }] : [];
  }));
  return entries.flat();
}

/** 池的当前设置、书桌健康状态、隔离区与保留的旧版任务文件。只读，不联网。 */
export async function summarizePool(deps: ServerDeps, pool: PoolConfig, deadline: number): Promise<PoolSummary> {
  const [mounts, quarantine, keptTaskFiles] = await Promise.all([
    readDeskMounts(deps, pool, pool.desks, deadline),
    listQuarantine(pool.rootDir),
    listKeptLegacyFiles(pool),
  ]);
  const runningJobIds = deps.jobs.running(pool.id);
  const failedIndexJobId = deps.codeIndex.failedJob(pool);
  const desks = pool.desks.map((desk): DeskSummary => {
    const holder = deps.deskLocks.holder(deskKey(pool.id, desk.name));
    const deskMounts = mounts.get(desk.name) ?? [];
    const condition = deskHealth({ desk, holder, mounts: deskMounts });
    return {
      index: desk.index,
      name: desk.name,
      path: path.join(pool.rootDir, desk.name),
      isMain: desk.name === pool.mainDeskName,
      state: desk.state,
      ...condition,
      repoStates: condition.health === "incomplete" || condition.health === "dir_missing" ? repoStates(deskMounts) : undefined,
      activeJobId: holder?.jobId,
      paseoWorkspaceId: desk.paseoWorkspaceId,
      viewing: desk.viewing,
    };
  });
  return {
    id: pool.id,
    name: pool.name,
    rootDir: pool.rootDir,
    mainDeskName: pool.mainDeskName,
    deskPrefix: pool.deskPrefix,
    repos: pool.repos,
    syncFiles: pool.syncFiles,
    copyIgnoredFiles: pool.copyIgnoredFiles,
    cacheDirNames: pool.cacheDirNames,
    knowledgeEngine: pool.knowledgeEngine,
    knowledgeSources: pool.knowledgeSources,
    desks: desks.sort((left, right) => left.index - right.index),
    quarantine,
    ...(runningJobIds.length > 0 ? { runningJobIds } : {}),
    ...(failedIndexJobId === undefined ? {} : { failedIndexJobId }),
    ...(keptTaskFiles.length > 0 ? { keptTaskFiles } : {}),
    createdAt: pool.createdAt,
    updatedAt: pool.updatedAt,
  };
}

/** 只改内存中的记录，registry 不可读时也能关闭。 */
export async function dismissJobs(
  deps: ServerDeps,
  _paseo: PaseoApi,
  { jobIds }: RpcInput<typeof dismissJobsRpc>,
): Promise<RpcOutput<typeof dismissJobsRpc>> {
  deps.codeIndex.forget(jobIds);
  return {};
}

export async function listPools(
  deps: ServerDeps,
  _paseo: PaseoApi,
  _input: RpcInput<typeof listPoolsRpc>,
): Promise<RpcOutput<typeof listPoolsRpc>> {
  const deadline = Date.now() + 18_000; // 同步 RPC 的总预算不超过 20 秒
  const registryError = deps.registry.error();
  if (registryError) return { pools: [], backups: [], registryError };
  const [pools, backups] = await Promise.all([
    Promise.all(deps.registry.read().pools.map((pool) => summarizePool(deps, pool, deadline))),
    listBackups(deps.dataDir),
  ]);
  return { pools, backups };
}
