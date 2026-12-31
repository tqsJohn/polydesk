// 书桌健康状态：由 state、挂载实况与书桌锁计算，不持久化（规格第 3.4 节）。
import path from "node:path";
import type { DeskHealth, DeskSummary } from "../shared/rpc";
import type { Checked, DeskLockHolder, DeskOperation, DeskRecord, MountState, PoolConfig, ServerDeps } from "./types";

export type RepoMount = { repo: string; state: Checked<MountState> };

export const OPERATION_NAMES: Record<DeskOperation, string> = {
  expand: "新建工作区",
  "fetch-all": "获取远端更新",
  "start-task": "新建分支",
  reset: "重置",
  remove: "删除",
  index: "建立代码索引",
  "open-branch": "打开已有分支",
  "register-workspaces": "恢复工作区",
  unregister: "移除项目",
  "sync-wiki": "同步 Wiki",
};

export const busyText = ({ operation }: DeskLockHolder): string => `工作区正在执行「${OPERATION_NAMES[operation]}」，结束后重试即可`;

/** 每个主仓只列一次 worktree 登记，供全部书桌使用；列不出时该仓在全部分身书桌上都是检查失败。 */
export async function readDeskMounts(
  deps: ServerDeps,
  pool: PoolConfig,
  desks: DeskRecord[],
  deadline: number,
): Promise<Map<string, RepoMount[]>> {
  // runner 用 setTimeout 等到 deadline，无穷大会溢出成 1 毫秒；没有时限时不传
  const limit = Number.isFinite(deadline) ? deadline : undefined;
  const byRepo = await Promise.all(pool.repos.map(async ({ name: repo }) => {
    const mainRepo = path.join(pool.rootDir, pool.mainDeskName, repo);
    const entries = await deps.repo.listWorktrees(mainRepo, limit);

    async function readMount(desk: DeskRecord): Promise<Checked<MountState>> {
      if (desk.name === pool.mainDeskName) {
        const toplevel = await deps.repo.checkToplevel(mainRepo, limit);
        return toplevel.ok ? { ok: true, value: { kind: "ready" } } : toplevel;
      }
      return entries.ok ? deps.repo.classifyMount(path.join(pool.rootDir, desk.name, repo), entries.value, limit) : entries;
    }

    return Promise.all(desks.map(async (desk): Promise<RepoMount> => ({ repo, state: await readMount(desk) })));
  }));
  return new Map(desks.map((desk, index) => [desk.name, byRepo.map((mounts) => mounts[index])]));
}

/** 该仓不能使用的原因；可以使用时为 null。 */
function mountProblem({ state }: RepoMount): string | null {
  if (!state.ok) return `检查失败：${state.message}`;
  switch (state.value.kind) {
    case "ready":
      return null;
    case "missing":
      return state.value.registered ? "目录缺失" : "尚未创建";
    case "interrupted_add":
      return "创建中断";
    case "unsupported":
      return state.value.message;
  }
}

/** 逐仓的状态，界面据此说明续做与重建时怎样处理。 */
export const repoStates = (mounts: readonly RepoMount[]): NonNullable<DeskSummary["repoStates"]> =>
  mounts.map(({ repo, state }) => {
    if (!state.ok) return { repo, state: "check_failed", message: state.message };
    switch (state.value.kind) {
      case "ready":
        return { repo, state: "ready" };
      case "missing":
        return { repo, state: state.value.registered ? "lost" : "missing" };
      case "interrupted_add":
        return { repo, state: "interrupted" };
      case "unsupported":
        return { repo, state: "unsupported", message: state.value.message };
    }
  });

/** 查到了结果，而且不能使用。 */
const isDamaged = ({ state }: RepoMount): boolean => state.ok && state.value.kind !== "ready";
const isLost = ({ state }: RepoMount): boolean => state.ok && state.value.kind === "missing" && state.value.registered;

/**
 * 多种情况同时成立时依次取忙、拆除未完成、目录丢失、残缺。
 * 只有检查失败（如查询超时）而没有别的问题时仍为 ok：没有查到不等于残缺，不能引导用户去补全或删除。
 * 逐仓的 Git 状态会写明失败的原因，界面据此显示「重试」，不列为空闲。
 */
export function deskHealth({ desk, holder, mounts }: {
  desk: DeskRecord;
  holder: DeskLockHolder | null;
  mounts: RepoMount[];
}): { health: DeskHealth; healthDetail?: string } {
  if (holder) return { health: "busy", healthDetail: `正在执行：${OPERATION_NAMES[holder.operation]}` };
  if (desk.state === "removing") return { health: "remove_unfinished", healthDetail: "删除未完成，请继续删除" };
  const lost = mounts.filter(isLost);
  if (desk.state === "ready" && lost.length > 0) {
    return { health: "dir_missing", healthDetail: `目录缺失：${lost.map(({ repo }) => repo).join("、")}` };
  }
  const problems = mounts.flatMap((mount) => {
    const problem = mountProblem(mount);
    return problem === null ? [] : [`${mount.repo}：${problem}`];
  });
  if (problems.length > 0 && (desk.state === "creating" || mounts.some(isDamaged))) return { health: "incomplete", healthDetail: problems.join("；") };
  if (desk.state === "creating") return { health: "incomplete", healthDetail: "创建尚未完成" };
  return { health: "ok" };
}
