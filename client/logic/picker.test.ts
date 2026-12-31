import { expect, it } from "vitest";
import { nextEnabled, tabStop } from "./picker";

const items = (...disabled: boolean[]) => disabled.map((off, index) => ({ key: String(index), disabled: off }));

it("Tab 停在选中且可选的一项，否则停在第一个可选的；都不可选时没有", () => {
  expect(tabStop([{ key: "a" }, { key: "b" }], "b")).toBe(1);
  expect(tabStop([{ key: "a" }, { key: "b" }], undefined)).toBe(0);
  expect(tabStop(items(true, false, false), undefined)).toBe(1);
  expect(tabStop(items(true, false, true), "2")).toBe(1);
  expect(tabStop(items(true, true), "0")).toBe(-1);
  expect(tabStop([], undefined)).toBe(-1);
});

it("方向键、Home 与 End 跳过不可选的，首尾相接", () => {
  const list = items(true, false, true, false, true);
  expect(nextEnabled(list, 2, 1)).toBe(3); // 从 1 向后
  expect(nextEnabled(list, 4, 1)).toBe(1); // 从 3 向后，绕回开头
  expect(nextEnabled(list, 0, -1)).toBe(3); // 从 1 向前，绕到末尾
  expect(nextEnabled(list, 0, 1)).toBe(1); // Home
  expect(nextEnabled(list, 4, -1)).toBe(3); // End
  expect(nextEnabled([{}, {}], 2, 1)).toBe(0);
  expect(nextEnabled([{}, {}], -1, -1)).toBe(1);
  expect(nextEnabled(items(true, true), 0, 1)).toBe(-1);
  expect(nextEnabled([], 0, 1)).toBe(-1);
});
