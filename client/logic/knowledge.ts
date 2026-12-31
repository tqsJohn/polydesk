import type { RpcOutput } from "@getpaseo/plugin";
import type { knowledgeInboxRpc } from "../../shared/rpc";
import { blockedText } from "./messages";

export type InboxOutput = RpcOutput<typeof knowledgeInboxRpc>;
export interface InboxLine { text: string; tone: "text" | "warning" }

const failed = (reason: string): InboxLine[] => [{ text: `待审核知识读取失败：${reason}`, tone: "warning" }];

/** 没有读到条数时只有原因，不显示条数。error 非空时 output 可能是上一次的，不采用。 */
export function inboxLines({ output, error }: { output: InboxOutput | null; error: string | null }): InboxLine[] {
  if (error !== null) return failed(error);
  if (output === null) return [];
  const { pending, autoPending = 0, detail, blockedReason } = output;
  if (pending === undefined) {
    return failed(detail ?? (blockedReason === undefined ? "原因未知" : blockedText(blockedReason)));
  }
  return [
    { text: `待审核知识 ${pending} 条`, tone: "text" },
    ...(autoPending > 0 ? [{ text: `另有自动暂存的 ${autoPending} 条，默认不审核`, tone: "text" } as const] : []),
  ];
}
