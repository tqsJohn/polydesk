import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { resetDeskRpc } from "../../shared/rpc";
import { activityRows, type ChecklistRow, commitRows, pendingRows, pushedNotes } from "./messages";

type ResetInput = RpcInput<typeof resetDeskRpc>;
type ResetOutput = RpcOutput<typeof resetDeskRpc>;

/** 按预检结果列出受影响的内容；没有待确认项时为空数组。 */
export const resetRows = (precheck: ResetOutput, deskPath: string): ChecklistRow[] =>
  pendingRows([...commitRows(precheck.heads), ...activityRows(precheck, deskPath, "继续运行")], precheck.needsConfirm);

/** 显示在清单之下的说明。 */
export const resetNotes = ({ heads }: ResetOutput): string => ["已忽略的文件保留。", ...pushedNotes(heads)].join("");

/** 确认的就是这次预检显示的内容。 */
export function toResetRequest(workspaceDir: string, { heads, terminals, services }: ResetOutput): ResetInput {
  return {
    workspaceDir,
    confirmedHeads: heads.map(({ repo, headSha }) => ({ repo, headSha })),
    confirmedTerminalIds: terminals.map(({ id }) => id),
    confirmedServiceNames: [...new Set(services.map(({ scriptName }) => scriptName))],
  };
}

/** 只接收上一次执行的请求，不接收预检结果，否则没有显示过的内容会被当成已确认。 */
export function withStaleBaseConfirmed(lastRequest: ResetInput): ResetInput {
  return { ...lastRequest, confirmStaleBase: true };
}
