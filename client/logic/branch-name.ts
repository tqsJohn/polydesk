import { blockedText } from "./messages";

/**
 * 规则与 server/git/repo.ts 的 checkBranchName 相同，那里仍会再查。只能少拦，不能多拦：git 接受全角空格、a./b、a@ 这类名称。
 * 有几处不合法时，只写排在最前的一条。
 */
const RULES: ReadonlyArray<[RegExp, (found: string) => string]> = [
  [/^-/, () => "分支名不能以 - 开头"],
  [/[\0-\x1f\x7f]/, () => "分支名不能包含制表符等控制字符"],
  [/ /, () => "分支名不能包含空格"],
  [/[~^:?*[\\]|\.\.|@\{/, (found) => `分支名不能包含 ${found}`],
  [/^\/|\/$|\/\//, () => "分支名不能以 / 开头或结尾，也不能有连续的 /"],
  [/(^|\/)\./, () => "分支名的每一段都不能以 . 开头"],
  [/\.$/, () => "分支名不能以 . 结尾"],
  [/\.lock(\/|$)/, () => "分支名的每一段都不能以 .lock 结尾"],
  [/^(HEAD|@)$/, (found) => `分支名不能是 ${found}`],
];

/** name 已去掉前后的空格。合法时为 null，还没有填写的也是。 */
export function branchNameError(name: string): string | null {
  for (const [pattern, message] of RULES) {
    const found = pattern.exec(name);
    if (found !== null) return message(found[0]);
  }
  return null;
}

/** 继续输入也不会合法时的原因。「feat/」只是还没有写完，写成红字的话，每次输入都会闪一下。 */
export const typedNameError = (name: string): string | null => branchNameError(`${name}a`);

/** 插件没有接受的原因是不是分支名本身。工作区忙、检查失败等，改分支名没有用。 */
export const isBranchRefused = (reason: string): boolean => reason.startsWith("分支名") || reason === blockedText("branch_exists");
