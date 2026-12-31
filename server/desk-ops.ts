// 写操作的入口检查，以及 job 开头共用的 fetch 与主干失效检查。
//
// 每个写操作按以下顺序检查，全部通过之前不改动任何内容：
//  1. 入参校验，不通过抛 InputError
//  2. registry.error() 非 null → registry_error。此时 read().pools 为空，不先判断它，会把书桌当成没有登记
//  3. findDeskByDir 或 findDeskByName，为 null → 抛 deskNotFound；
//     按名称查找时为「找不到书桌 <deskName>，可能已经拆除，请刷新页面」
//  4. 书桌锁：执行类调用用 deskLocks.tryAcquire，返回 null 时用 busyResponse；只做预检的调用用 deskLocks.holder，有占用即 desk_busy
//  5. guardWrite
//  6. reset、remove 遇到 isMain → main_desk
//  7. reset、start-task 遇到 state 不是 ready → desk_not_ready
//  8. inspectDesk 与 readDeskActivity，结论的对应关系见 server/safety.ts
//  9. compareHeads
// 10. 各项确认（gitConfirmations、activityConfirmations 等）
//
// 取得书桌锁之后，每条返回路径（含抛错）都在 finally 中释放，已交给 job 的除外。
// DeskContext 是查找时的拷贝：取锁或等待之后要用最新的 state，须重新读取 registry。
// 例外：expand 与 register-workspaces 涉及多张书桌，先 guardWrite，再逐张判断是否忙。
import path from "node:path";
import type { BlockedReason, RepoConfig } from "../shared/rpc";
import { localTimeText, utcStamp } from "./data-dir";
import { deskKey } from "./locks";
import { readOwner } from "./owner";
import { comparePath } from "./paths";
import type { DeskContext, DeskLockHolder, DeskOperation, DeskRecord, FetchTarget, JobControl, PoolConfig, ServerDeps } from "./types";
import { InputError } from "./validate";
import { syncWiki } from "./wiki";

const FETCH_LIMIT = 3;

// ---- 守卫 ----

/** 不重建归属标记。注销允许标记缺失，不经过这里。 */
export async function guardWrite(deps: ServerDeps, pool: PoolConfig): Promise<BlockedReason | null> {
  if (deps.registry.error() !== null) return "registry_error";
  if (!(await deps.runner.version()).supported) return "git_too_old";
  const owner = await readOwner(pool.rootDir, deps.registry.read().registryId);
  return owner.kind === "own" ? null : "not_owner";
}

// ---- 定位书桌 ----

export function deskContext(pool: PoolConfig, desk: DeskRecord): DeskContext {
  const deskPath = path.join(pool.rootDir, desk.name);
  return {
    pool,
    desk,
    paths: { root: pool.rootDir, desk: deskPath, repo: (name) => path.join(deskPath, name) },
    isMain: desk.name === pool.mainDeskName,
    deskKey: deskKey(pool.id, desk.name),
  };
}

export function findDeskByName(deps: ServerDeps, poolId: string, deskName: string): DeskContext | null {
  const pool = deps.registry.read().pools.find(({ id }) => id === poolId);
  const desk = pool?.desks.find(({ name }) => name === deskName);
  return pool && desk ? deskContext(pool, desk) : null;
}

/** 页面没有刷新时，对应的工作区或项目可能已在别处删除。 */
export const deskNotFound = (workspaceDir: string): InputError =>
  new InputError(`PolyDesk 中没有这个工作区，可能已在别处删除，请刷新页面：${workspaceDir}`);

/** 只认书桌根目录本身，其中的子目录不算。 */
export async function findDeskByDir(deps: ServerDeps, workspaceDir: string): Promise<DeskContext | null> {
  const contexts = deps.registry.read().pools.flatMap((pool) => pool.desks.map((desk) => deskContext(pool, desk)));
  const target = path.resolve(workspaceDir);
  // 先按原文比较全部书桌：目录已不在的书桌也能找到，也不会先匹配到经 symlink 指向同一目录的另一张
  const exact = contexts.find(({ paths }) => path.resolve(paths.desk) === target);
  if (exact) return exact;
  for (const context of contexts) {
    // 解析失败只说明不是这一张，继续看下一张
    const relation = await comparePath(context.paths.desk, workspaceDir);
    if (relation.ok && relation.value === "equal") return context;
  }
  return null;
}

// ---- 书桌忙 ----

/**
 * 相同的请求返回现有的 jobId，其他情况为 desk_busy。签名约定：reset（固定为 "reset"）、remove、fetch-all 就是操作名；
 * start-task 为 JSON.stringify([branchName, [...repos].sort()])，open-branch 为 JSON.stringify([branchName, purpose, [...expectedRepos].sort()])；
 * 只做预检的调用传 "preview"，不与任何执行请求相同。
 */
export function busyResponse(
  holder: DeskLockHolder,
  request: { operation: DeskOperation; signature: string },
): { jobId: string } | { blockedReason: "desk_busy"; activeJobId?: string } {
  const { jobId } = holder;
  // 正在归档、注册 Workspace 或注销时没有 job
  if (jobId === undefined) return { blockedReason: "desk_busy" };
  const isRepeated = holder.operation === request.operation && holder.signature === request.signature;
  return isRepeated ? { jobId } : { blockedReason: "desk_busy", activeJobId: jobId };
}

// ---- 并发 ----

/** 最多 limit 个并发，结果与输入的顺序相同。有一项抛错就不再启动新的项，等已启动的结束后抛出第一个错误。 */
export async function runForEach<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  // 一项都不执行却正常返回，会被当作全部检查通过
  if (items.length > 0 && !(limit >= 1)) throw new Error(`并发数必须不小于 1：${limit}`);
  const results = new Array<R>(items.length);
  const errors: unknown[] = [];
  let next = 0;
  const work = async (): Promise<void> => {
    while (errors.length === 0 && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await task(items[index]);
      } catch (error) {
        errors.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work));
  if (errors.length > 0) throw errors[0];
  return results;
}

// ---- 切换代码 ----

/**
 * 切换代码前先停止该工作区的索引：它会因文件消失而失败，建出来的也是旧代码。
 * 切换失败时也要重新排队：可能已切换了一部分仓，被停止的那一次也没有完成。顺手换上主书桌最新的 Wiki。
 */
export async function switchWithReindex<T>(deps: ServerDeps, job: JobControl, { pool, desk, deskKey: key }: DeskContext, switchRepos: () => Promise<T>): Promise<T> {
  await deps.codeIndex.cancel(key, "工作区要切换代码，已停止，切换后重新建立");
  try {
    return await switchRepos();
  } finally {
    await copyWiki(deps, job, { poolId: pool.id, desk: desk.name });
    await deps.codeIndex.request(pool.id, [desk.name]);
  }
}

// ---- Wiki ----

export const wikiPaths = (deps: ServerDeps, pool: PoolConfig, desk: string): { mainDesk: string; deskPath: string; quarantinePath: string } => ({
  mainDesk: path.join(pool.rootDir, pool.mainDeskName),
  deskPath: path.join(pool.rootDir, desk),
  quarantinePath: path.join(pool.rootDir, ".polydesk-quarantine", `${desk}-wiki-${utcStamp(deps.now())}`),
});

/**
 * 在 job 中把主书桌的 Wiki 复制过来，须持有书桌锁。任何失败都只写说明，不影响发起它的操作。
 * 主书桌还没有 Wiki 时，只有 reportsMissing 才说明：每次重置都提示没有意义，面板中一直写着。
 */
export async function copyWiki(deps: ServerDeps, job: JobControl, { poolId, desk, reportsMissing = false }: { poolId: string; desk: string; reportsMissing?: boolean }): Promise<void> {
  const pool = deps.registry.read().pools.find(({ id }) => id === poolId); // 按当时的设置
  if (pool?.knowledgeEngine !== "evolve" || desk === pool.mainDeskName) return;
  try {
    const { result, message, isNotice } = await syncWiki(wikiPaths(deps, pool, desk));
    if (result === "same" || (result === "missing" && !reportsMissing)) return;
    job.addDeskStep({ desk, status: result === "synced" && !isNotice ? "done" : "skipped", message });
  } catch (error) {
    job.addDeskStep({ desk, status: "skipped", message: `未同步主工作区的 Wiki：${error instanceof Error ? error.message : String(error)}` });
  }
}

// ---- job 开头 ----

/** 只用于显示：查不到就是「未知」，不能让它盖过 fetch 失败本身。 */
function readLastFetchAt(deps: ServerDeps, targets: readonly FetchTarget[]): Promise<string | undefined> {
  return deps.fetcher.lastFetchAt(targets).catch((error: unknown) => {
    console.warn("读取上次获取远端更新的时间失败", error);
    return undefined;
  });
}

/**
 * 每个主仓 fetch 一次，再确认各仓的主干仍能解析。返回 false 表示 job 已中止；返回 true 之前，调用方不得改动任何仓与书桌 state。
 * 确认使用本地主干（confirmStaleBase）只放行 fetch 失败，不放行主干失效。
 */
export async function fetchBeforeJob(
  deps: ServerDeps,
  job: JobControl,
  input: { pool: PoolConfig; repos: RepoConfig[]; desks: string[]; confirmStaleBase: boolean },
): Promise<boolean> {
  const { pool, desks, confirmStaleBase } = input;
  const targets = input.repos.map(({ name, defaultRef }) => ({
    repo: name,
    mainRepo: path.join(pool.rootDir, pool.mainDeskName, name),
    defaultRef,
  }));
  const failSteps = (failures: ReadonlyArray<{ repo: string; message: string }>, blockedReason?: BlockedReason): void => {
    for (const desk of desks) {
      for (const { repo, message } of failures) {
        job.step({ desk, repo }, { status: "failed", ...(blockedReason ? { blockedReason } : {}), message });
      }
    }
  };

  const outcomes = await runForEach(targets, FETCH_LIMIT, (target) => deps.fetcher.fetch(target));
  const stale = targets.flatMap(({ repo }, index) => {
    const outcome = outcomes[index];
    return outcome.status === "failed" ? [{ repo, message: `获取远端更新失败：${outcome.message}` }] : [];
  });
  if (stale.length > 0) {
    const lastFetchAt = await readLastFetchAt(deps, targets);
    if (!confirmStaleBase) {
      failSteps(stale);
      job.abort({ needsConfirm: ["stale_base"], lastFetchAt });
      return false;
    }
    const names = stale.map(({ repo }) => repo).join("、");
    const message = `${names} 获取远端更新失败，已按确认使用本地的基准分支，可能不是最新（上次获取：${lastFetchAt === undefined ? "未知" : localTimeText(lastFetchAt)}）`;
    for (const desk of desks) job.addDeskStep({ desk, status: "done", message });
  }

  const invalid = (
    await runForEach(targets, FETCH_LIMIT, async ({ repo, mainRepo, defaultRef }) => {
      const commit = await deps.repo.resolveCommit(mainRepo, defaultRef);
      if (!commit.ok) return [{ repo, message: commit.message }];
      if (commit.value !== null) return [];
      const message =
        `基准分支 ${defaultRef} 已不存在（远端可能已改名或删除该分支），请在 PolyDesk 页面打开该项目的设置，` +
        `点「重新扫描仓库」，为 ${repo} 选择新的基准分支`;
      return [{ repo, message }];
    })
  ).flat();
  if (invalid.length === 0) return true;
  failSteps(invalid, "check_failed");
  job.abort({ blockedReason: "check_failed" });
  return false;
}
