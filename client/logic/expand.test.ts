import { describe, expect, it } from "vitest";
import type { DeskSummary, JobSnapshot, JobStep } from "../../shared/rpc";
import { expandOutcome, nextRange, parseRange, rangeText } from "./expand";

const at = (...indexes: number[]): Array<{ index: number }> => indexes.map((index) => ({ index }));
const snapshot = (steps: JobStep[], fields: Partial<JobSnapshot> = {}): JobSnapshot => ({ jobId: "job", kind: "expand", status: "failed", steps, ...fields });

describe("nextRange", () => {
  it.each([
    ["只有主工作区", at(1), 5, { startIndex: 2, endIndex: 6 }],
    ["没有任何记录", [], 1, { startIndex: 2, endIndex: 2 }],
    ["接在最大编号之后，不补中间的空缺", at(1, 7, 3), 5, { startIndex: 8, endIndex: 12 }],
  ])("%s", (_title, desks, count, expected) => {
    expect(nextRange(desks, count)).toEqual(expected);
  });
});

describe("parseRange", () => {
  it("接受不小于 2 的整数，忽略首尾空白", () => {
    expect(parseRange(" 2 ", "10")).toEqual({ ok: true, startIndex: 2, endIndex: 10 });
    expect(parseRange("4", "4")).toEqual({ ok: true, startIndex: 4, endIndex: 4 });
    expect(parseRange("11", "110")).toEqual({ ok: true, startIndex: 11, endIndex: 110 });
  });

  it.each([
    ["", "3", "起始编号"],
    ["2", "  ", "结束编号"],
    ["", "", "起始编号、结束编号"],
  ])("「%s」到「%s」写明还没有填写的一项", (start, end, what) => {
    expect(parseRange(start, end)).toEqual({ ok: false, message: { action: "填写", what }, wrong: [] });
  });

  it.each([
    ["2.5", "3", "必须是整数", ["start"]],
    ["2", "3x", "必须是整数", ["end"]],
    ["-2", "x", "必须是整数", ["start", "end"]],
    ["1e1", "20", "必须是整数", ["start"]],
    ["2", "99999999999999999999", "必须是整数", ["end"]],
    ["1", "3", "从 2 开始", ["start"]],
    ["0", "0", "从 2 开始", ["start", "end"]],
    ["5", "4", "不能小于起始编号", ["end"]],
    ["11", "111", "单次最多 100 个工作区", ["end"]],
  ])("拒绝「%s」到「%s」，指出填错的几项", (start, end, reason, wrong) => {
    expect(parseRange(start, end)).toEqual({ ok: false, message: expect.stringContaining(reason), wrong });
  });
});

describe("rangeText", () => {
  const desk = (index: number, name: string): DeskSummary => ({ index, name, path: `/pool/${name}`, isMain: index === 1, state: "ready", health: "ok" });
  const pool = { deskPrefix: "desk", desks: [desk(1, "work1"), desk(2, "work2")] };

  it("已有编号用原来的名称，新编号用当前前缀", () => {
    expect(rangeText(pool, 2, 4)).toBe("将处理 3 个工作区：work2～desk4");
  });

  it("只有一张时只写一个名称", () => {
    expect(rangeText(pool, 2, 2)).toBe("将处理 1 个工作区：work2");
  });
});

describe("expandOutcome", () => {
  it("needsConfirm 含 stale_base 时需要确认", () => {
    expect(expandOutcome(snapshot([], { needsConfirm: ["stale_base"] })).needsStaleConfirm).toBe(true);
    expect(expandOutcome(snapshot([], { blockedReason: "check_failed" })).needsStaleConfirm).toBe(false);
  });

  it("只收集失败与跳过的 step，写明书桌、子仓与原因", () => {
    const { problems } = expandOutcome(snapshot([
      { desk: "work2", repo: "frontend", status: "done", message: "已创建" },
      { desk: "work2", repo: "backend", status: "failed", message: "git 超时" },
      { desk: "work3", status: "skipped", message: "工作区正在执行其他操作" },
      { desk: "work4", status: "failed", blockedReason: "dir_exists" },
      { desk: "work5", repo: "frontend", status: "skipped" },
    ]));
    expect(problems).toEqual([
      "work2/backend：git 超时",
      "work3：工作区正在执行其他操作",
      "work4：目录或名称已被占用",
      "work5/frontend：未执行",
    ]);
  });

  it("全部成功时没有问题", () => {
    expect(expandOutcome(snapshot([{ desk: "work2", repo: "frontend", status: "done" }], { status: "succeeded" }))).toEqual({
      needsStaleConfirm: false, problems: [],
    });
  });
});
