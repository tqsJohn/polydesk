import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAnnouncer, REPEAT_MS, SPEAK_DELAY_MS, spokenText } from "./announcer";

describe("createAnnouncer", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const setup = () => {
    const announcer = createAnnouncer();
    const [page, dialog]: [string[], string[]] = [[], []];
    announcer.attach((text) => page.push(text));
    return { announcer, page, dialog, openDialog: () => announcer.attach((text) => dialog.push(text)) };
  };

  it("稍后才写入，这段时间内取消的不写", () => {
    const { announcer, page } = setup();
    announcer.say("正在检查")();
    announcer.say("检查完成");
    expect(page).toEqual([]);
    vi.advanceTimersByTime(SPEAK_DELAY_MS);
    expect(page).toEqual(["检查完成"]);
  });

  it("对话框打开时只写进对话框，关闭后回到页面", () => {
    const { announcer, page, dialog, openDialog } = setup();
    const close = openDialog();
    announcer.say("新建分支，work3：进行中");
    vi.advanceTimersByTime(SPEAK_DELAY_MS);
    announcer.say("新建分支，work3：完成");
    close(); // 成功后立即关闭，结果由页面念
    vi.advanceTimersByTime(SPEAK_DELAY_MS);
    expect([page, dialog]).toEqual([["新建分支，work3：完成"], ["新建分支，work3：进行中"]]);
  });

  it("页面与对话框同时报告的只念一遍，过后再次出现的照常念", () => {
    const { announcer, page } = setup();
    announcer.say("重置，work3：完成");
    vi.advanceTimersByTime(100);
    announcer.say("重置，work3：完成");
    vi.advanceTimersByTime(REPEAT_MS + SPEAK_DELAY_MS);
    expect(page).toEqual(["重置，work3：完成"]);
    announcer.say("重置，work3：完成");
    vi.advanceTimersByTime(SPEAK_DELAY_MS);
    expect(page).toHaveLength(2);
  });

  it("没有播报区时不出错", () => {
    createAnnouncer().say("正在检查");
    expect(() => vi.advanceTimersByTime(SPEAK_DELAY_MS)).not.toThrow();
  });
});

describe("spokenText", () => {
  it.each([
    ["上次获取时间：2026-12-26 10:00（3 分钟前）", "上次获取时间：2026-12-26 10:00"],
    ["上次获取时间：2026-12-26 10:00（刚刚）。请确认", "上次获取时间：2026-12-26 10:00。请确认"],
    ["保存时间 2026-12-26 10:00（2 天前）", "保存时间 2026-12-26 10:00"],
    ["以下来源读取失败（work2）", "以下来源读取失败（work2）"],
  ])("去掉随时间变化的部分：%s", (text, expected) => {
    expect(spokenText(text)).toBe(expected);
  });
});
