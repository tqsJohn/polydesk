import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type { Checked, PathRelation } from "./types";

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? String(error);
const isMissing = (code: string): boolean => code === "ENOENT" || code === "ENOTDIR";

/** 目录已不存在时，取最近的仍存在的上级目录的 realpath 再拼上其余部分。悬空的 symlink 与无权限都是解析失败，不算不存在。 */
export async function realpathLoose(target: string): Promise<Checked<string>> {
  let current = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    const failed = (code: string): Checked<string> => ({ ok: false, message: `无法解析路径 ${current}：${code}` });
    try {
      return { ok: true, value: path.join(await realpath(current), ...rest) };
    } catch (error) {
      if (!isMissing(errorCode(error))) return failed(errorCode(error));
    }
    try {
      await lstat(current);
      return { ok: false, message: `悬空的 symlink：${current}` };
    } catch (error) {
      if (!isMissing(errorCode(error))) return failed(errorCode(error));
    }
    const parent = path.dirname(current);
    if (parent === current) return failed("ENOENT");
    rest.unshift(path.basename(current));
    current = parent;
  }
}

/** candidate 相对 root 的位置：两侧各取原路径与 realpath，任一组合匹配即算；任一侧解析失败时不得当作 outside。 */
export async function comparePath(root: string, candidate: string): Promise<Checked<PathRelation>> {
  const [realRoot, realCandidate] = await Promise.all([realpathLoose(root), realpathLoose(candidate)]);
  if (!realRoot.ok) return realRoot;
  if (!realCandidate.ok) return realCandidate;
  const roots = [path.resolve(root), realRoot.value];
  const candidates = [path.resolve(candidate), realCandidate.value];
  const matches = (test: (root: string, candidate: string) => boolean): boolean =>
    roots.some((left) => candidates.some((right) => test(left, right)));
  if (matches((left, right) => left === right)) return { ok: true, value: "equal" };
  const withSeparator = (dir: string): string => (dir.endsWith(path.sep) ? dir : dir + path.sep);
  if (matches((left, right) => right.startsWith(withSeparator(left)))) return { ok: true, value: "inside" };
  return { ok: true, value: "outside" };
}

export function toRepoRelative(base: string, target: string): string {
  return path.relative(base, target).split(path.sep).join("/");
}
