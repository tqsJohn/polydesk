// 用户输入的名称与路径白名单。不通过时抛 InputError，由 RPC 以带说明的错误返回，不改动任何内容。
import path from "node:path";
import { realpathLoose } from "./paths";

export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

/** 开头的 field 同时用来找到界面中的输入框，见 client/logic/register-form.ts 的 REASON_OF。 */
export function reject(field: string, value: string, reason: string): never {
  throw new InputError(`${field}的值「${value}」无效：${reason}`);
}

function assertCommon(value: string, field: string): void {
  if (value === "") reject(field, value, "不能为空");
  if (value.includes("\\")) reject(field, value, "不能含反斜杠");
  if (/\p{Cc}/u.test(value)) reject(field, value, "不能含控制字符");
  if (value.startsWith("-")) reject(field, value, "不能以 - 开头");
}

/** 只检查能否作单个目录名；能否作 ref 的路径段由 repo.checkDeskNameAsRef 判断。 */
export function assertDeskNamePart(value: string, field: string): void {
  assertCommon(value, field);
  if (value !== value.trim()) reject(field, value, "首尾不能有空白");
  if (value.includes("/")) reject(field, value, "不能含路径分隔符");
  if (value === "." || value === "..") reject(field, value, "不能是 . 或 ..");
}

export function assertCacheDirName(value: string): void {
  const field = "缓存目录名";
  assertDeskNamePart(value, field);
  if (value.toLowerCase() === ".git") reject(field, value, "不能是 .git");
}

export function assertRelativePath(value: string, field: string): void {
  assertCommon(value, field);
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) reject(field, value, "必须是相对路径");
  for (const segment of value.split("/")) {
    if (segment === "" || segment === "." || segment === "..") reject(field, value, "不能含空的路径段、. 或 ..");
    if (segment.toLowerCase() === ".git") reject(field, value, "不能进入 .git");
  }
}

/** 旧版的任务文件，启动时会清理，不能当作模板复制到各工作区。与 server/legacy-files.ts 的 BOARD_FILE、SLOT_FILE 相同。 */
export const RESERVED_ROOT_FILES: readonly string[] = ["POLYDESK_BOARD.md", ".polydesk-slot.json"];

export function assertSyncFile(value: string): void {
  const field = "根目录文件";
  assertRelativePath(value, field);
  if (RESERVED_ROOT_FILES.some((name) => name.toLowerCase() === value.toLowerCase())) reject(field, value, "该文件名属于旧版 PolyDesk 的任务文件，不能填写在此处");
}

/** 用作 maestro 的链接名：main 是主书桌，current 是 maestro 的保留名。 */
export function assertKnowledgeSourceName(value: string): void {
  const field = "知识来源名称";
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(value)) reject(field, value, "名称只能含字母、数字、下划线与连字符，且不能以连字符开头");
  if (["main", "current"].includes(value.toLowerCase())) reject(field, value, "名称不能是 main 或 current");
}

/** 子仓名只在清单中精确查找。 */
export function assertCopyIgnoredPath(value: string, repoNames: readonly string[]): { repo: string; path: string } {
  const field = "本地配置文件";
  assertRelativePath(value, field);
  const [repo, ...rest] = value.split("/");
  if (!repoNames.includes(repo) || rest.length === 0) {
    reject(field, value, `必须写成 <仓库名>/<相对路径>，仓库名为 ${repoNames.join("、")}`);
  }
  return { repo, path: rest.join("/") };
}

/** 模板文件须在书桌之内、子仓之外；父目录可能是 symlink，按 realpath 核对。 */
export async function assertSyncFileLocations(deskPath: string, repoNames: readonly string[], syncFiles: readonly string[]): Promise<void> {
  const field = "根目录文件";
  const isWithin = (root: string, target: string): boolean => target === root || target.startsWith(root + path.sep);
  for (const value of syncFiles) {
    assertRelativePath(value, field);
    const first = value.split("/")[0].toLowerCase();
    const owner = repoNames.find((name) => name.toLowerCase() === first);
    if (owner !== undefined) reject(field, value, `位于仓库 ${owner} 之内`);

    const resolve = async (target: string): Promise<string> => {
      const real = await realpathLoose(target);
      return real.ok ? real.value : reject(field, value, real.message);
    };
    const parent = await resolve(path.dirname(path.join(deskPath, value)));
    if (!isWithin(await resolve(deskPath), parent)) reject(field, value, "父目录经 symlink 指向工作区之外");
    for (const repo of repoNames) {
      if (isWithin(await resolve(path.join(deskPath, repo)), parent)) reject(field, value, `父目录经 symlink 指向仓库 ${repo}`);
    }
  }
}
