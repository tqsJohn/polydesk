import type { RpcOutput } from "@getpaseo/plugin";
import type { deskStatusRpc, PoolSummary, RepoConfig } from "../../shared/rpc";
import { deskUse, viewingLabel } from "./desk-use";

export type DeskStatus = RpcOutput<typeof deskStatusRpc>;

export interface DeskBarView {
  useText: string;
  /** 没有读到知识状态时为 null，原因在状态的 warnings 中。 */
  knowledgeText: string | null;
  knowledgeTone: "text" | "warning";
}

type BarStatus = Pick<DeskStatus, "viewing" | "knowledgeStatus" | "health" | "repos">;

function knowledgeLine(status: BarStatus["knowledgeStatus"]): Pick<DeskBarView, "knowledgeText" | "knowledgeTone"> {
  if (!status) return { knowledgeText: null, knowledgeTone: "text" };
  if (status.linked) return { knowledgeText: "知识已链接主工作区", knowledgeTone: "text" };
  // 每种原因的做法不同，由服务端写在 detail 中
  return { knowledgeText: `知识链接不完整：${status.detail ?? "原因未知"}`, knowledgeTone: "warning" };
}

const USE_TEXT = { idle: "空闲", used: "使用中", failed: "暂时无法确认", unknown: "暂时无法确认" } as const;

/** 不完整、正在操作的工作区读不到可靠的 Git 状态，按不知道处理。 */
const useOf = ({ viewing, health, repos: git }: Omit<BarStatus, "knowledgeStatus">, repos: readonly RepoConfig[]) =>
  (health === "ok" ? deskUse({ viewing }, git, repos) : "unknown");

/** 没有开启 Maestro、也不是只看不改时为 null，面板不多显示任何内容。 */
export function deskBarView(status: BarStatus, { knowledgeEngine, repos }: Pick<PoolSummary, "knowledgeEngine" | "repos">): DeskBarView | null {
  const { viewing, knowledgeStatus } = status;
  if (knowledgeEngine !== "maestro" && viewing === undefined) return null;
  return { useText: viewing === undefined ? USE_TEXT[useOf(status, repos)] : viewingLabel(viewing), ...knowledgeLine(knowledgeStatus) };
}

/** 面板中最多突出一个操作：空闲时是新建分支，其余情况都不突出。 */
export const panelNextStep = (status: Omit<BarStatus, "knowledgeStatus">, repos: readonly RepoConfig[]): "start" | null =>
  (useOf(status, repos) === "idle" ? "start" : null);
