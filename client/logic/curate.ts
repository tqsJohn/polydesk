import type { InboxOutput } from "./knowledge";
import { blockedText } from "./messages";

/** 新建 Agent 要用的 `<provider>/<model>`，缺少任何一个时为 null。 */
export function agentProvider(agent: { provider: string; model: string | null } | null): string | null {
  return agent?.provider && agent.model ? `${agent.provider}/${agent.model}` : null;
}

// 新 Agent 用默认的权限模式，多半在第一条命令就停下等审批，不提醒的话像是没有反应
const APPROVAL = "可能会等待审批，请在主工作区里批准";
export const startNote = (provider: string): string => `将使用 ${provider}。新 Agent ${APPROVAL}`;
/** 新建成功后对话框会关闭，不论有没有跳转都用 toast 写出。 */
export const CREATED_TEXT = `已在主工作区新建 Agent「审核知识」，${APPROVAL}`;

export interface CurateInput {
  output: InboxOutput | null;
  loading: boolean;
  error: string | null;
  includeAuto: boolean;
  provider: string | null;
}
/** hint 是不能新建 Agent 的原因。 */
export interface CurateView { canStart: boolean; canCopy: boolean; hint: string | null }

/** loading 或 error 时 output 可能是上一次的，不采用。 */
export function curateView({ output, loading, error, includeAuto, provider }: CurateInput): CurateView {
  const unusable = (hint: string): CurateView => ({ canStart: false, canCopy: false, hint });
  if (loading) return unusable("正在读取");
  if (error !== null) return unusable(error);
  const { instruction, autoPending = 0, mainWorkspaceId, detail, blockedReason }: Partial<InboxOutput> = output ?? {};
  if (instruction === undefined) {
    return unusable(detail ?? (blockedReason === undefined ? "无法读取审核指令，原因未知" : blockedText(blockedReason)));
  }
  if (instruction === "") {
    return unusable(includeAuto || autoPending === 0 ? "没有待审核的知识" : "没有手动暂存的知识，可以勾选包含自动暂存的知识");
  }
  const copyOnly = (hint: string): CurateView => ({ canStart: false, canCopy: true, hint });
  if (mainWorkspaceId === undefined) return copyOnly("主工作区未在 Paseo 中打开，请先点「打开主工作区」");
  if (provider === null) return copyOnly("未找到最近使用的模型，请复制指令，在主工作区新建 Agent 后粘贴");
  return { canStart: true, canCopy: true, hint: null };
}
