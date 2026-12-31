import type { RpcOutput } from "@getpaseo/plugin";
import type { knowledgeInboxRpc, syncWikiRpc } from "../../shared/rpc";
import { shellQuote } from "../../shared/shell";
import { blockedText, type Problem } from "./messages";

export type InboxOutput = RpcOutput<typeof knowledgeInboxRpc>;
export interface InboxLine { text: string; tone: "text" | "warning" }

const failed = (reason: string): InboxLine => ({ text: `待审核知识读取失败：${reason}`, tone: "warning" });

/** 没有读到条数时只有原因，不显示条数。error 非空时 output 可能是上一次的，不采用。 */
export function inboxLines({ output, error }: { output: InboxOutput | null; error: string | null }): InboxLine[] {
  if (error !== null) return [failed(error)];
  if (output === null) return [];
  const { pending, strays = [], outdated = [], detail, blockedReason, warnings } = output;
  const notes = [
    ...(strays.length > 0 ? [`没有提到主工作区的提案：${strays.map((stray) => `${stray.place} ${stray.pending} 条`).join("、")}`] : []),
    ...(outdated.length > 0 ? [`Wiki 不是最新：${outdated.join("、")}`] : []),
    ...warnings,
  ];
  return [
    pending === undefined ? failed(detail ?? (blockedReason === undefined ? "原因未知" : blockedText(blockedReason))) : { text: `待审核知识 ${pending} 条`, tone: "text" },
    ...notes.map((text): InboxLine => ({ text, tone: "warning" })),
  ];
}

/** evolve 没有拒绝提案的办法，不写明的话会以为还有没看过的。 */
export const REVIEW_NOTE = "在终端执行审核命令，用 evolve 的界面查看与批准，之后点「同步 Wiki」。evolve 不能拒绝提案，不打算采用的会一直计入条数。";

/** 同步的结果。problem 非空时有没有同步的，由用户处理。 */
export function syncResult({ synced, warnings, detail, blockedReason }: RpcOutput<typeof syncWikiRpc>): { text: string; problem: Problem | null } {
  const text = synced.length > 0 ? `已同步 ${synced.join("、")}` : warnings.length > 0 ? "有工作区没有同步" : "各工作区的 Wiki 都已是最新";
  const reason = blockedReason === undefined ? detail : blockedText(blockedReason);
  if (reason !== undefined) return { text: reason, problem: { kind: "failed", text: reason } };
  return { text, problem: warnings.length === 0 ? null : { kind: "decide", text, lines: warnings } };
}

// ---- 设置中的说明 ----

export const importCommand = (mainDesk: string): string => `evolve kb import --root ${shellQuote(mainDesk)}`;

/** 由用户加入主书桌的 AGENTS.md，插件不改模板。它随「根目录文件」复制到各书桌，所以主书桌要写绝对路径。 */
export function agentRules(mainDesk: string): string {
  const main = shellQuote(mainDesk);
  return `## 知识（evolve）

- 在工作区根目录（本文件所在的目录）执行 \`evolve\`，或用 \`--root\` 写明它。不要在各个仓库的目录中直接执行：会在仓库里生成 \`.evolve/\` 与 \`.codegraph/\`，使工作区不能重置和删除。
- 开始任务前先检索：\`evolve search "<关键词>" --mode context\`。
- \`wiki/\` 以主工作区为准，其他工作区中的是只读副本，不要直接修改。
- 日常还没有确认的经验写成 episodic：\`evolve kb add --kind episodic "<内容>" --session <会话 id>\`。它只保存在当前工作区，在别的工作区检索不到。
- 用户确认要写入正式 Wiki 的，才提交到主工作区：\`evolve kb add --root ${main} --kind constraint --title "<标题>" --content "<正文>" --evidence "<依据，如 文件:行号>"\`。必须遵守的规则用 \`constraint\`，供参考的用 \`reference\`。提案提交之后不能拒绝，没有得到用户确认的不要提交。
- 修改已有的条目之前，先用 \`evolve kb get "<条目 id>" --root ${main}\` 读主工作区中的原文，再用 \`evolve kb update\` 提交，同样写明 \`--root ${main}\` 与 \`--evidence\`。
- 不要加 \`--apply\`，也不要执行 \`evolve kb apply\`：由用户审核后写入。
- 任务完成，或工作区要重置、删除之前，列出值得长期保留的 episodic，由用户确认之后再按上面的方式提交。`;
}
