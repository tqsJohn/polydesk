import type { DeskSummary, PoolSummary } from "../../shared/rpc";
import type { ChecklistRow } from "./messages";

export interface RepairPlan {
  /** 标题与提交按钮用同一个词。 */
  verb: "补全" | "重新创建";
  rows: ChecklistRow[];
  /** 显示在清单之下的说明。 */
  notes: string;
  /** 不能自动处理的子仓；有一个就不会改动这张书桌。 */
  blocked: string[];
}

type RepoState = NonNullable<DeskSummary["repoStates"]>[number];

/** 要用户处理的在前，不受影响的在最后。 */
const ORDER: Record<RepoState["state"], number> = { unsupported: 0, check_failed: 0, missing: 1, lost: 1, interrupted: 1, ready: 2 };

const shortRef = (ref: string): string => ref.replace(/^refs\/(heads|remotes)\//, "");

/** 逐仓写明去向，与服务端的处理一致：缺的从主干新建；目录丢失与挂载中断的，先保管原来的提交、清理登记，再新建。 */
export function repairPlan(
  { health, repoStates = [] }: Pick<DeskSummary, "health" | "repoStates">,
  repos: PoolSummary["repos"],
): RepairPlan {
  const fate = ({ repo, state, message }: RepoState): Pick<ChecklistRow, "fate" | "detail"> => {
    const trunk = shortRef(repos.find(({ name }) => name === repo)?.defaultRef ?? "基准分支");
    switch (state) {
      case "ready":
        return { fate: "已有，不受影响" };
      case "missing":
      case "lost":
        return { fate: `从 ${trunk} 创建` };
      case "interrupted":
        return { fate: `从 ${trunk} 创建`, detail: "上次创建中断；如有残留目录，会移到待清理目录" };
      case "unsupported":
        return { fate: "需要手动处理", detail: message };
      case "check_failed":
        return { fate: "检查失败", detail: message };
    }
  };
  const states = [...repoStates].sort((left, right) => ORDER[left.state] - ORDER[right.state]);
  return {
    verb: health === "dir_missing" ? "重新创建" : "补全",
    rows: states.map((item) => ({ kind: item.repo, items: [item.repo], ...fate(item) })),
    notes: [
      ...(states.some(({ state }) => state === "lost")
        ? ["目录缺失的仓库：原分支及其中的提交仍在本机，原来所在的提交会存入可恢复的提交。没有建分支、之后又切走的提交，以及未提交的内容，无法找回。"]
        : []),
      ...(states.length > 0 && states.every(({ state }) => state === "ready") ? ["仓库都已创建，只需完成剩下的步骤。"] : []),
    ].join(""),
    blocked: states.filter(({ state }) => ORDER[state] === 0).map(({ repo }) => repo),
  };
}
