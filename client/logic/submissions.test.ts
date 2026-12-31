import { describe, expect, it } from "vitest";
import * as submissions from "./submissions";
import { begun, dismissed, filled, left, notices, type Submission, type Unfinished, unfinishedSpeech, unfinishedTitle } from "./submissions";

type List = ReadonlyArray<Submission<string>>;
const failed = (text: string): Unfinished => ({ name: "新建分支", kind: "failed", text });
/** 除非另外写明，返回之后过了 5 秒才有下一次操作，用户已经看到结果。 */
const [RETURNED, SEEN] = [10_000, 15_000];
const opened = (list: List, id: number, dialog: string): List => submissions.opened(list, id, dialog, SEEN);
const closed = (list: List, id: number, now = SEEN): List => submissions.closed(list, id, now);
const reopened = (list: List, id: number): List => submissions.reopened(list, id, SEEN);
const ended = (list: List, id: number, unfinished: Unfinished | null): List => submissions.ended(list, id, unfinished, RETURNED);
/** 「编号 是否打开 是否在等待 原因」，逐个写出。 */
const brief = (list: List): string[] => list.map(({ id, open, pending, unfinished }) => [id, open ? "开" : "隐藏", pending ? "等待" : "", unfinished?.text ?? ""].filter((part) => part !== "").join(" "));
/** 打开、填写、提交，在请求途中关闭。 */
const submitted = (list: List, id: number): List => closed(begun(filled(opened(list, id, `对话框 ${id}`), id, true), id), id);

describe("请求途中关闭对话框", () => {
  it("只隐藏，失败后留下来提示；没有在等待的直接移除", () => {
    const waiting = submitted([], 1);
    expect(brief(waiting)).toEqual(["1 隐藏 等待"]);
    expect(notices(waiting)).toEqual([]);
    expect(notices(ended(waiting, 1, failed("超时")))).toEqual([{ id: 1, dialog: "对话框 1", unfinished: failed("超时"), reopenLabel: "继续填写" }]);
    expect(closed(opened([], 1, "对话框"), 1)).toEqual([]);
  });

  it("成功或转由进度卡显示时移除，不提示", () => {
    expect(ended(submitted([], 1), 1, null)).toEqual([]);
  });

  it("还开着的由对话框自己显示，不提示；看过之后关闭的不再提示", () => {
    const shown = ended(begun(opened([], 1, "对话框"), 1), 1, failed("超时"));
    expect(brief(shown)).toEqual(["1 开 超时"]);
    expect(notices(shown)).toEqual([]);
    expect(closed(shown, 1)).toEqual([]);
  });

  it("手机上的面板收起后再通知一次关闭，已经隐藏的不受影响", () => {
    const waiting = submitted([], 1);
    expect(closed(waiting, 1)).toEqual(waiting);
    const unfinished = ended(waiting, 1, failed("超时"));
    expect(closed(unfinished, 1)).toEqual(unfinished);
  });

  it("手机上的面板先收起、之后才通知关闭，这期间没有完成的也提示，打开另一个时相同", () => {
    const failing = ended(begun(opened([], 1, "对话框"), 1), 1, failed("超时"));
    for (const delay of [0, 700]) expect(brief(closed(failing, 1, RETURNED + delay)), String(delay)).toEqual(["1 隐藏 超时"]);
    expect(closed(failing, 1, RETURNED + 1_000)).toEqual([]);
    expect(brief(submissions.opened(failing, 2, "对话框", RETURNED))).toEqual(["1 隐藏 超时", "2 开"]);
    // 从提示中重新打开的已经看到原因，马上关闭也不再提示
    const again = submissions.reopened(closed(failing, 1, RETURNED), 1, RETURNED + 100);
    expect(closed(again, 1, RETURNED + 200)).toEqual([]);
    // 刚刚成功的没有要提示的
    expect(closed(ended(begun(opened([], 1, "对话框"), 1), 1, null), 1, RETURNED)).toEqual([]);
  });
});

describe("从提示重新打开", () => {
  const unfinished = ended(submitted([], 1), 1, failed("超时"));

  it("提示消失，内容还在；再提交、再关闭、再失败仍然提示", () => {
    const again = reopened(unfinished, 1);
    expect(brief(again)).toEqual(["1 开 超时"]);
    expect([notices(again), again[0].dialog, again[0].filled]).toEqual([[], "对话框 1", true]);
    const waiting = closed(begun(again, 1), 1);
    expect(brief(waiting)).toEqual(["1 隐藏 等待"]); // 上一次的原因不再有效
    expect(notices(ended(waiting, 1, failed("又超时"))).map(({ unfinished: { text } }) => text)).toEqual(["又超时"]);
  });

  it("不再提交就关闭，或在提示中点「关闭」，都不留下", () => {
    expect(closed(reopened(unfinished, 1), 1)).toEqual([]);
    expect(dismissed(unfinished, 1)).toEqual([]);
  });

  it("没有填过内容的写「重新打开」", () => {
    expect(notices(filled(unfinished, 1, false))[0].reopenLabel).toBe("重新打开");
  });
});

describe("几次提交同时进行", () => {
  it("各自独立，一次失败一条提示", () => {
    const waiting = submitted(submitted([], 1), 2);
    const third = opened(waiting, 3, "对话框 3");
    expect(brief(ended(third, 1, failed("第一个")))).toEqual(["1 隐藏 第一个", "2 隐藏 等待", "3 开"]);
    const all = ended(ended(third, 1, failed("第一个")), 2, failed("第二个"));
    expect(notices(all).map(({ id }) => id)).toEqual([1, 2]);
    expect(brief(dismissed(all, 1))).toEqual(["2 隐藏 第二个", "3 开"]);
  });

  it("打开另一个时，原来显示着的照关闭处理", () => {
    expect(brief(opened(opened([], 1, "对话框"), 2, "对话框"))).toEqual(["2 开"]);
    expect(brief(opened(begun(opened([], 1, "对话框"), 1), 2, "对话框"))).toEqual(["1 隐藏 等待", "2 开"]);
    const unfinished = ended(submitted([], 1), 1, failed("超时"));
    expect(brief(reopened(opened(unfinished, 2, "对话框"), 1))).toEqual(["1 开 超时"]);
  });

  it("已经关闭提示的，返回得再晚也不处理", () => {
    expect(ended([], 1, failed("超时"))).toEqual([]);
  });
});

describe("filled", () => {
  it("没有变化或已经移除时返回原来的列表，页面不重新渲染", () => {
    const list = opened([], 1, "对话框");
    expect(filled(list, 1, false)).toBe(list);
    expect(filled(list, 2, true)).toBe(list);
    expect(filled(list, 1, true)[0].filled).toBe(true);
  });
});

describe("页面中没有对话框的操作", () => {
  it("能回到原处的按有没有填写写按钮，不能的只有「关闭」", () => {
    const run = (): void => undefined;
    const list = left(left(left([], 1, failed("甲"), null), 2, failed("乙"), { filled: true, run }), 3, failed("丙"), { filled: false, run });
    expect(notices(list).map(({ reopenLabel }) => reopenLabel)).toEqual([null, "继续填写", "重新打开"]);
  });
});

describe("提示的文字", () => {
  it.each<[Unfinished["kind"], string]>([
    ["failed", "重置工作区（work4）没有完成：原因"], ["unknown", "重置工作区（work4）没有收到结果：原因"], ["decide", "重置工作区（work4）还需要处理：原因"],
  ])("标题写明是哪一种：%s", (kind, expected) => {
    expect(unfinishedTitle({ name: "重置工作区（work4）", kind, text: "原因" })).toBe(expected);
  });

  it("有几个项目时写明是哪一个", () => {
    expect(unfinishedTitle(failed("超时"), "甲项目")).toBe("甲项目：新建分支没有完成：超时");
    expect(unfinishedSpeech(failed("超时"), "甲项目")).toBe("甲项目：新建分支没有完成：超时");
  });

  it("念出的与看得见的相同，逐仓的原因也念", () => {
    expect(unfinishedSpeech({ ...failed("有未提交的改动"), lines: ["backend：2 个文件", "frontend：1 个文件"] })).toBe("新建分支没有完成：有未提交的改动。backend：2 个文件。frontend：1 个文件");
    expect(unfinishedSpeech(failed("超时"))).toBe("新建分支没有完成：超时");
  });
});
