import type { DeskHealth, DeskSummary, PoolSummary, RepoGitStatus } from "../../shared/rpc";
import { type DeskGit, type DeskUse, deskUse } from "./desk-use";

const HEALTH_TEXT: Record<DeskHealth, string> = {
  ok: "正常",
  incomplete: "不完整",
  dir_missing: "目录缺失",
  remove_unfinished: "删除未完成",
  busy: "执行中",
};

/** repos 为逐仓的 Git 状态：有检查失败的，不能说工作区正常。 */
export const healthText = (health: DeskHealth, repos: ReadonlyArray<Pick<RepoGitStatus, "check">> = []): string =>
  health === "ok" && repos.some(({ check }) => check === "failed") ? "暂时无法确认" : HEALTH_TEXT[health];

/** expand 是续做与重建，progress 是查看正在执行的 job，recheck 是重新读取 Git 状态。 */
export type DeskActionKey = "status" | "start" | "open-branch" | "reset" | "remove" | "expand" | "progress" | "recheck";
export interface DeskAction { key: DeskActionKey; label: string }

const ACTIONS: Record<DeskHealth, DeskAction[]> = {
  ok: [
    { key: "status", label: "详情" },
    { key: "start", label: "新建分支" },
    { key: "open-branch", label: "打开已有分支" },
    { key: "reset", label: "重置" },
    { key: "remove", label: "删除" },
  ],
  incomplete: [{ key: "expand", label: "补全" }, { key: "remove", label: "删除" }],
  dir_missing: [{ key: "expand", label: "重新创建" }, { key: "remove", label: "删除" }],
  remove_unfinished: [{ key: "remove", label: "继续删除" }],
  busy: [{ key: "progress", label: "查看进度" }],
};

const RECHECK: DeskAction = { key: "recheck", label: "重试" };
const DESK_ONLY: readonly DeskActionKey[] = ["open-branch", "reset", "remove", "expand"];

export function deskActions({ health, isMain, activeJobId }: Pick<DeskSummary, "health" | "isMain" | "activeJobId">, use?: DeskUse): DeskAction[] {
  if (health === "busy" && activeJobId === undefined) return []; // 恢复 Workspace 与注销没有 job
  const actions = ACTIONS[health].filter(({ key }) => !(isMain && DESK_ONLY.includes(key)));
  return health === "ok" && use === "failed" ? [RECHECK, ...actions] : actions;
}

/** 最可能的下一步，界面上只突出它。还不知道是否空闲时没有。 */
export function nextDeskAction(desk: Pick<DeskSummary, "health" | "isMain" | "activeJobId">, use: DeskUse): DeskActionKey | undefined {
  if (desk.health !== "ok") return deskActions(desk)[0]?.key;
  return ({ idle: "start", used: "status", failed: "recheck", unknown: undefined } as const)[use];
}

export type DeskGroupKey = "attention" | "unknown" | "idle" | "used";
export interface DeskGroup { key: DeskGroupKey; title: string; desks: DeskSummary[] }

const GROUPS: ReadonlyArray<Omit<DeskGroup, "desks">> = [
  { key: "attention", title: "需要处理" },
  { key: "unknown", title: "正在检查" },
  { key: "idle", title: "空闲" },
  { key: "used", title: "使用中" },
];

/** 总览页中的分组，没有书桌的组不返回。忙的算使用中：此时不能新建分支。 */
export function deskGroups({ desks, repos }: Pick<PoolSummary, "desks" | "repos">, git: DeskGit): DeskGroup[] {
  const groupOf = (desk: DeskSummary): DeskGroupKey => {
    if (desk.health === "busy") return "used";
    if (desk.health !== "ok") return "attention";
    const use = deskUse(desk, git[desk.name], repos);
    return use === "failed" ? "attention" : use;
  };
  return GROUPS
    .map((group) => ({ ...group, desks: desks.filter((desk) => groupOf(desk) === group.key) }))
    .filter((group) => group.desks.length > 0);
}

/** 全部项目中 keptTaskFiles 的合并。 */
export const keptTaskFiles = (pools: readonly PoolSummary[]): string[] => pools.flatMap(({ keptTaskFiles: files = [] }) => files);
