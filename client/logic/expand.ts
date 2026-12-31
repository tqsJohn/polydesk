import { MAX_EXPAND_DESKS } from "../../shared/limits";
import type { JobSnapshot, PoolSummary } from "../../shared/rpc";
import { blockedText, type Hint } from "./messages";

const FIRST_INDEX = 2; // 1 固定是主书桌

/** 接在现有编号之后的 count 张。 */
export function nextRange(desks: ReadonlyArray<{ index: number }>, count: number): { startIndex: number; endIndex: number } {
  const startIndex = Math.max(1, ...desks.map(({ index }) => index)) + 1;
  return { startIndex, endIndex: startIndex + count - 1 };
}

type RangeField = "start" | "end";
const RANGE_LABEL: Record<RangeField, string> = { start: "起始编号", end: "结束编号" };

/** wrong 是填错的几项，还没有填写的不算。 */
type ParsedRange = { ok: true; startIndex: number; endIndex: number } | { ok: false; message: Hint; wrong: readonly RangeField[] };

export function parseRange(start: string, end: string): ParsedRange {
  const texts: Record<RangeField, string> = { start: start.trim(), end: end.trim() };
  const fieldsWhere = (test: (text: string) => boolean): RangeField[] => (["start", "end"] as const).filter((field) => test(texts[field]));
  const blank = fieldsWhere((text) => text === "");
  if (blank.length > 0) return { ok: false, message: { action: "填写", what: blank.map((field) => RANGE_LABEL[field]).join("、") }, wrong: [] };
  const strange = fieldsWhere((text) => !/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)));
  if (strange.length > 0) return { ok: false, message: "编号必须是整数", wrong: strange };
  const small = fieldsWhere((text) => Number(text) < FIRST_INDEX);
  if (small.length > 0) return { ok: false, message: `编号从 ${FIRST_INDEX} 开始，1 固定为主工作区`, wrong: small };
  const [startIndex, endIndex] = [Number(texts.start), Number(texts.end)];
  if (endIndex < startIndex) return { ok: false, message: "结束编号不能小于起始编号", wrong: ["end"] };
  if (endIndex - startIndex >= MAX_EXPAND_DESKS) return { ok: false, message: `单次最多 ${MAX_EXPAND_DESKS} 个工作区，请分批新建`, wrong: ["end"] };
  return { ok: true, startIndex, endIndex };
}

/** 已有编号沿用原来的名称，前缀只影响新编号。 */
export function rangeText({ desks, deskPrefix }: Pick<PoolSummary, "desks" | "deskPrefix">, startIndex: number, endIndex: number): string {
  const nameOf = (target: number): string => desks.find(({ index }) => index === target)?.name ?? `${deskPrefix}${target}`;
  const count = endIndex - startIndex + 1;
  return `将处理 ${count} 个工作区：${nameOf(startIndex)}${count > 1 ? `～${nameOf(endIndex)}` : ""}`;
}

/** problems 是没有成功的 step。没有说明的是 job 中止后没有执行的部分，原因在快照的 blockedReason 或 needsConfirm 中。 */
export function expandOutcome({ needsConfirm = [], steps }: JobSnapshot): { needsStaleConfirm: boolean; problems: string[] } {
  const problems = steps
    .filter(({ status }) => status === "failed" || status === "skipped")
    .map(({ desk, repo, status, blockedReason, message }) => {
      const fallback = blockedReason === undefined ? (status === "failed" ? "失败" : "未执行") : blockedText(blockedReason);
      return `${repo === undefined ? desk : `${desk}/${repo}`}：${message ?? fallback}`;
    });
  return { needsStaleConfirm: needsConfirm.includes("stale_base"), problems };
}
