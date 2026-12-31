import { describe, expect, it } from "vitest";
import { BAD_BRANCH_NAMES, GOOD_BRANCH_NAMES } from "../../test/support/branch-names";
import { branchNameError, isBranchRefused, typedNameError } from "./branch-name";
import { blockedText } from "./messages";

describe("branchNameError", () => {
  it.each(BAD_BRANCH_NAMES)("%j 不合法，写明原因", (name, reason) => {
    expect(branchNameError(name)).toBe(reason);
  });

  it("合法的与还没有填写的没有原因", () => {
    expect(["", ...GOOD_BRANCH_NAMES].filter((name) => branchNameError(name) !== null)).toEqual([]);
  });

  it("有几处不合法时只写一条，继续输入时不变", () => {
    expect(["a b", "a b~", "a b~/"].map(branchNameError)).toEqual(Array(3).fill("分支名不能包含空格"));
    expect(["a~", "a~^", "a~^.."].map(branchNameError)).toEqual(Array(3).fill("分支名不能包含 ~"));
  });
});

describe("typedNameError", () => {
  it("还没有写完的不写原因，合法与否仍以 branchNameError 为准", () => {
    const unfinished = ["feat/", "v1.", "a.lock", "HEAD", "@"];
    expect(unfinished.map(typedNameError)).toEqual(unfinished.map(() => null));
    expect(unfinished.filter((name) => branchNameError(name) === null)).toEqual([]);
  });

  it("后面写什么都不合法的，原因相同", () => {
    const wrong = BAD_BRANCH_NAMES.filter(([name]) => !/(^|[^/])\/$|\.$|\.lock$|^(HEAD|@)$/.test(name));
    expect(wrong.map(([name]) => typedNameError(name))).toEqual(wrong.map(([, reason]) => reason));
  });

  it("合法的与还没有填写的没有原因", () => {
    expect(["", ...GOOD_BRANCH_NAMES].filter((name) => typedNameError(name) !== null)).toEqual([]);
  });
});

it("isBranchRefused 只认分支名本身的问题", () => {
  expect(["分支名「a..b」不合法", blockedText("branch_exists")].map(isBranchRefused)).toEqual([true, true]);
  expect([blockedText("desk_busy"), blockedText("check_failed"), "没有名为 docs 的仓库"].map(isBranchRefused)).toEqual([false, false, false]);
});
