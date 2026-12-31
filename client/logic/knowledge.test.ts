import { describe, expect, it } from "vitest";
import { type InboxOutput, inboxLines } from "./knowledge";

const textsOf = (output: InboxOutput | null, error: string | null = null): string[] => inboxLines({ output, error }).map(({ text }) => text);
const read = (pending: number, autoPending: number): InboxOutput => ({ pending, autoPending, instruction: "", warnings: [] });

describe("inboxLines", () => {
  it("N-05 待审条数为 0 时也显示；没有自动暂存的就没有第二行", () => {
    expect(inboxLines({ output: read(0, 0), error: null })).toEqual([{ text: "待审核知识 0 条", tone: "text" }]);
    expect(textsOf(read(2, 3))).toEqual(["待审核知识 2 条", "另有自动暂存的 3 条，默认不审核"]);
  });

  it("N-05 没有读到条数时只有原因，不当作 0 条", () => {
    expect(inboxLines({ output: { detail: "超时", warnings: [] }, error: null })).toEqual([{ text: "待审核知识读取失败：超时", tone: "warning" }]);
    for (const output of [{ blockedReason: "registry_error", warnings: [] }, { warnings: [] }] satisfies InboxOutput[]) {
      const texts = textsOf(output);
      expect(texts).toEqual([expect.stringMatching(/\S/)]);
      expect(texts[0]).not.toContain("待审知识");
    }
  });

  it("N-05 刷新失败时只有原因，不显示上一次的条数；还没有结果时没有内容", () => {
    expect(inboxLines({ output: read(2, 3), error: "连接已断开" })).toEqual([{ text: "待审核知识读取失败：连接已断开", tone: "warning" }]);
    expect(textsOf(null)).toEqual([]);
  });
});
