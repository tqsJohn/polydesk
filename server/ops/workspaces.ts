// Workspace 的注册与恢复：只在同步 RPC 中执行，可以重复调用；job 不调用 Paseo API。
import { stat } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { registerWorkspacesRpc } from "../../shared/rpc";
import { findDeskByName, guardWrite } from "../desk-ops";
import { OPERATION_NAMES } from "../health";
import { deskKey } from "../locks";
import { comparePath } from "../paths";
import { archiveWorkspace, createWorkspace, ensureProject, hasProject, listWorkspaces, openWorkspace } from "../paseo";
import type { Checked, DeskContext, DeskLockHolder, DeskRecord, Done, PaseoApi, PoolConfig, ServerDeps } from "../types";
import { InputError } from "../validate";

const BUDGET_MS = 18_000; // 同步 RPC 的总预算不超过 20 秒

type Result = RpcOutput<typeof registerWorkspacesRpc>["results"][number];
/** workspaceId 只在确认该 Workspace 活动时给出，界面据此跳转。 */
type Outcome = Omit<Result, "desk">;
type Workspaces = Awaited<ReturnType<typeof listWorkspaces>>;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const skipped = (message: string): Outcome => ({ status: "skipped", message });
const failed = (message: string): Outcome => ({ status: "error", message });

const busyText = ({ operation }: DeskLockHolder): string => `工作区正在执行「${OPERATION_NAMES[operation]}」，结束后重试即可`;

/** 无法判断时为 ok: false，不得当作不存在。 */
async function directoryExists(directory: string): Promise<Checked<boolean>> {
  try {
    await stat(directory);
    return { ok: true, value: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error);
    return code === "ENOENT" || code === "ENOTDIR" ? { ok: true, value: false } : { ok: false, message: `无法读取目录 ${directory}：${code}` };
  }
}

/** 解析失败视为不相等：其他项目的 Workspace 可能指向已删除的目录，不应影响本书桌。 */
async function isSameDirectory(deskPath: string, directory: string): Promise<boolean> {
  const relation = await comparePath(deskPath, directory);
  return relation.ok && relation.value === "equal";
}

async function updateDesk(deps: ServerDeps, poolId: string, deskName: string, change: (desk: DeskRecord) => void): Promise<Done> {
  try {
    await deps.registry.mutate((draft) => {
      const desk = draft.pools.find(({ id }) => id === poolId)?.desks.find(({ name }) => name === deskName);
      if (!desk) throw new Error(`记录中没有工作区 ${deskName}`);
      change(desk);
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, message: `保存插件数据失败：${messageOf(error)}` };
  }
}

// ---- 所属的 Paseo 项目 ----

/** 同一项目的书桌归到一个 Paseo 项目，侧栏才能收成一组。主书桌已在 Paseo 中的跟随它，否则用以总目录为根的项目。 */
async function resolveProject(paseo: PaseoApi, { rootDir, mainDeskName }: PoolConfig): Promise<Checked<string>> {
  // 主书桌可能刚恢复，不能用调用开始时的清单
  const active = await readWorkspaces(paseo);
  if (!active.ok) return active;
  const main = await findWorkspace(active.value, path.join(rootDir, mainDeskName));
  return main?.projectId ? { ok: true, value: main.projectId } : ensureProject(paseo, rootDir);
}

async function createInProject(
  paseo: PaseoApi,
  pool: PoolConfig,
  directory: string,
): Promise<Checked<{ workspaceId: string; projectId: string }>> {
  const project = await resolveProject(paseo, pool);
  if (!project.ok) return project;
  const created = await createWorkspace(paseo, directory, project.value);
  return created.ok ? { ok: true, value: { workspaceId: created.value.workspaceId, projectId: project.value } } : created;
}

/**
 * 恢复已归组的书桌。open 只看目录：同一目录有多条归档时取最早的一条，可能是归组之前的；项目已被移除时会另建一个。
 * 两种情况都会让书桌离开原来的组，所以先确认项目还在，取回后再核对。
 * 最早的一条属于已移除的项目时，open 仍会另建项目，归档后侧栏留下一个空组：SDK 不能按 ID 恢复，也不能移除项目。
 */
async function reopenInProject(
  paseo: PaseoApi,
  pool: PoolConfig,
  directory: string,
  projectId: string,
): Promise<Checked<{ workspaceId: string; projectId: string }>> {
  const active = await readWorkspaces(paseo);
  if (!active.ok) return active;
  // 用户自己打开的不改动，不论它在哪个项目
  const known = await findWorkspace(active.value, directory);
  if (known) return { ok: true, value: { workspaceId: known.id, projectId } };

  const exists = await hasProject(paseo, projectId);
  if (!exists.ok) return exists;
  if (exists.value) {
    const opened = await openWorkspace(paseo, directory);
    if (!opened.ok) return opened;
    const { workspaceId } = opened.value;
    if (opened.value.projectId === projectId) return { ok: true, value: { workspaceId, projectId } };
    const { archivedAt } = await archiveWorkspace(paseo, workspaceId);
    // 归档不了就用它，再新建会让同一目录有两个
    if (archivedAt === null) return { ok: true, value: { workspaceId, projectId } };
  }
  return createInProject(paseo, pool, directory);
}

// ---- 恢复 ----

/**
 * 全部 workspaces.open 的唯一入口。调用者必须已持有该书桌的书桌锁，这里不取锁。
 * directory 须为 Paseo 记录的原文：open 只按字符串找已归档的 Workspace，换一种写法就会新建。
 */
export async function reopenDirectory(
  deps: ServerDeps,
  paseo: PaseoApi,
  target: { poolId: string; deskName: string; deskPath: string; directory: string },
): Promise<Checked<{ workspaceId: string }>> {
  const { poolId, deskName, deskPath, directory } = target;
  const exists = await directoryExists(directory);
  if (!exists.ok) return exists;
  if (!exists.value) return { ok: false, message: `目录不存在：${directory}` };
  const isRoot = await isSameDirectory(deskPath, directory);
  const context = findDeskByName(deps, poolId, deskName);
  const registered = context?.desk.paseoWorkspaceId;
  const grouped = isRoot ? context?.desk.paseoProjectId : undefined; // 子目录的 Workspace 不归组
  const opened = context && grouped !== undefined
    ? await reopenInProject(paseo, context.pool, directory, grouped)
    : await openWorkspace(paseo, directory);
  if (!opened.ok) return opened;

  // 同一目录登记过多个 Workspace 时，取回的不一定是登记的那一个
  const { workspaceId, projectId } = opened.value;
  if (isRoot && workspaceId !== registered) {
    const saved = await updateDesk(deps, poolId, deskName, (desk) => {
      desk.paseoWorkspaceId = workspaceId;
      if (grouped !== undefined && projectId !== null) desk.paseoProjectId = projectId;
    });
    if (!saved.ok) return { ok: false, message: `工作区已恢复，但${saved.message}` };
  }
  return { ok: true, value: { workspaceId } };
}

/** 只恢复拆除时记下的目录，每个目录一条结果；已不存在的直接移出清单。includesRoot 表示已处理过书桌根目录，不论成功与否。 */
async function restoreArchived(
  deps: ServerDeps,
  paseo: PaseoApi,
  { pool, desk, paths }: DeskContext,
): Promise<{ outcomes: Outcome[]; includesRoot: boolean }> {
  const outcomes: Outcome[] = [];
  let includesRoot = false;
  if (desk.archivedDirs === undefined) return { outcomes, includesRoot };

  const remaining: string[] = [];
  for (const directory of desk.archivedDirs) {
    const exists = await directoryExists(directory);
    if (exists.ok && !exists.value) continue;
    const reopened = exists.ok
      ? await reopenDirectory(deps, paseo, { poolId: pool.id, deskName: desk.name, deskPath: paths.desk, directory })
      : exists;
    const isRoot = await isSameDirectory(paths.desk, directory);
    if (isRoot) includesRoot = true;
    if (reopened.ok) {
      outcomes.push({ status: "restored", workspaceId: isRoot ? reopened.value.workspaceId : undefined });
    } else {
      remaining.push(directory);
      outcomes.push(failed(`${directory} 未恢复：${reopened.message}`));
    }
  }
  const saved = await updateDesk(deps, pool.id, desk.name, (record) => {
    if (remaining.length > 0) record.archivedDirs = remaining;
    else delete record.archivedDirs;
  });
  if (!saved.ok) outcomes.push(failed(`待恢复的目录清单未更新：${saved.message}`));
  return { outcomes, includesRoot };
}

// ---- 书桌根目录 ----

async function registerRoot(
  deps: ServerDeps,
  paseo: PaseoApi,
  { pool, desk, paths }: DeskContext,
  active: Checked<Workspaces>,
): Promise<Outcome> {
  const registered = desk.paseoWorkspaceId;
  if (desk.state === "creating") return skipped("工作区不完整，请补全后再添加到 Paseo");
  if (desk.state === "removing" && registered === undefined) return skipped("删除未完成，且未添加到 Paseo");
  const exists = await directoryExists(paths.desk);
  if (!exists.ok) return failed(exists.message);
  if (!exists.value) return skipped("工作区目录不存在");
  if (!active.ok) return failed(active.message);

  if (registered !== undefined) {
    if (active.value.some(({ id }) => id === registered)) return { status: "existing", workspaceId: registered };
    const reopened = await reopenDirectory(deps, paseo, {
      poolId: pool.id, deskName: desk.name, deskPath: paths.desk, directory: paths.desk,
    });
    return reopened.ok ? { status: "restored", ...reopened.value } : failed(reopened.message);
  }

  const known = await findWorkspace(active.value, paths.desk);
  // create 对同一目录会重复登记，查不到才调用
  const opened: Checked<{ workspaceId: string; projectId?: string }> = known
    ? { ok: true, value: { workspaceId: known.id } }
    : await createInProject(paseo, pool, paths.desk);
  if (!opened.ok) return failed(opened.message);
  const { workspaceId, projectId } = opened.value;
  const saved = await updateDesk(deps, pool.id, desk.name, (record) => {
    record.paseoWorkspaceId = workspaceId;
    if (projectId !== undefined) record.paseoProjectId = projectId;
  });
  // 下次调用会按路径查到同一个 Workspace，不会重复创建
  if (!saved.ok) return failed(`工作区已打开，但${saved.message}`);
  return { status: known ? "existing" : "registered", workspaceId };
}

/** 后台 Workspace 在 Paseo 的列表中默认不显示，没有其他的才用它。 */
async function findWorkspace(workspaces: Workspaces, deskPath: string): Promise<Workspaces[number] | undefined> {
  const same = await Promise.all(workspaces.map(({ workspaceDirectory }) => isSameDirectory(deskPath, workspaceDirectory)));
  const matched = workspaces.filter((_, index) => same[index]);
  return matched.find(({ background }) => !background) ?? matched[0];
}

/**
 * Paseo 的侧栏默认把新建的排在前面，所以按编号从大到小登记，主书桌与小编号排在上面。
 * 主书桌已登记但不是由插件归组的要先处理：其他书桌跟随它所在的项目，它没有恢复时会归到别处。
 */
function registerOrder({ desks, mainDeskName }: PoolConfig): DeskRecord[] {
  const first = desks.filter((desk) => desk.name === mainDeskName && desk.paseoWorkspaceId !== undefined && desk.paseoProjectId === undefined);
  return [...first, ...desks.filter((desk) => !first.includes(desk)).sort((a, b) => b.index - a.index)];
}

// ---- RPC ----

const BY_WEIGHT: ReadonlyArray<Result["status"]> = ["error", "restored", "registered", "existing", "skipped"];

/** 一张书桌只返回一条结果：取最重的状态，及该状态的全部说明。 */
function combine(outcomes: readonly Outcome[]): Outcome {
  const status = BY_WEIGHT.find((candidate) => outcomes.some((outcome) => outcome.status === candidate)) ?? "skipped";
  const messages = outcomes.flatMap((outcome) => (outcome.status === status && outcome.message !== undefined ? [outcome.message] : []));
  return {
    status,
    workspaceId: outcomes.findLast(({ workspaceId }) => workspaceId !== undefined)?.workspaceId,
    message: messages.length > 0 ? messages.join("；") : undefined,
  };
}

/** 持锁期间没有 job：书桌上的其他写操作得到 desk_busy，不带 activeJobId。 */
async function registerDesk(
  deps: ServerDeps,
  paseo: PaseoApi,
  poolId: string,
  deskName: string,
  active: Checked<Workspaces>,
): Promise<Outcome> {
  const key = deskKey(poolId, deskName);
  const lease = deps.deskLocks.tryAcquire(key, { operation: "register-workspaces", signature: "register-workspaces" });
  if (!lease) return skipped(busyText(deps.deskLocks.holder(key) as DeskLockHolder)); // 没有取到锁，必有占用者
  try {
    // 取锁之前书桌可能已经拆除或注销，state 与 archivedDirs 也可能已经变化
    const context = findDeskByName(deps, poolId, deskName);
    if (!context) return skipped("工作区已不在记录中");
    const { outcomes, includesRoot } = await restoreArchived(deps, paseo, context);
    if (!includesRoot) outcomes.push(await registerRoot(deps, paseo, context, active));
    return combine(outcomes);
  } finally {
    lease.release();
  }
}

/** 查询失败时只影响需要用到清单的书桌。 */
async function readWorkspaces(paseo: PaseoApi): Promise<Checked<Workspaces>> {
  try {
    return { ok: true, value: await listWorkspaces(paseo) };
  } catch (error) {
    const reason = error instanceof Error && error.cause !== undefined ? error.cause : error; // 外层说明已有「查询失败」，不重复
    return { ok: false, message: `查询 Paseo 工作区失败：${messageOf(reason)}` };
  }
}

function requirePool(deps: ServerDeps, poolId: string): PoolConfig {
  const pool = deps.registry.read().pools.find(({ id }) => id === poolId);
  if (!pool) throw new InputError("项目不存在，可能已被删除，请刷新页面");
  return pool;
}

export async function registerWorkspaces(
  deps: ServerDeps,
  paseo: PaseoApi,
  { poolId }: RpcInput<typeof registerWorkspacesRpc>,
): Promise<RpcOutput<typeof registerWorkspacesRpc>> {
  const deadline = Date.now() + BUDGET_MS; // 含排队时间
  if (deps.registry.error() !== null) return { blockedReason: "registry_error", results: [] };
  const blockedReason = await guardWrite(deps, requirePool(deps, poolId));
  if (blockedReason !== null) return { blockedReason, results: [] };

  // 同一书桌池的调用依次执行，后一次能看到前一次登记的 Workspace，不会重复创建
  return deps.poolQueue.run(`register-workspaces:${poolId}`, async () => {
    const pool = requirePool(deps, poolId);
    const active = await readWorkspaces(paseo);
    const outcomes = new Map<string, Outcome>();
    for (const { name } of registerOrder(pool)) {
      const outcome = Date.now() < deadline
        ? await registerDesk(deps, paseo, poolId, name, active)
        : skipped("本次来不及处理，请重试");
      outcomes.set(name, outcome);
    }
    return { results: pool.desks.map(({ name }) => ({ desk: name, ...(outcomes.get(name) as Outcome) })) };
  });
}
