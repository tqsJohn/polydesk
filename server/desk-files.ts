// 书桌内的文件动作（模板、本地配置），以及残留 worktree 登记的清理。
// 用户的文件只复制、改名，不删除；检查没有通过时不改动任何内容，并返回原因。
import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { copyFile, lstat, mkdir, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { realpathLoose } from "./paths";
import type { Done, MountState, ServerDeps } from "./types";
import { assertSyncFileLocations, InputError } from "./validate";

const DONE: Done = { ok: true };
const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? String(error);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 不存在时为 null，其他错误（如无权限）照常抛出，不当作不存在。 */
export async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(errorCode(error))) return null;
    throw error;
  }
}

// ---- 根目录模板 ----

export type TemplateState = { kind: "copied" | "same" | "source_missing" | "different" } | { kind: "skipped" | "failed"; message: string };

/** 只在目标不存在时写入。 */
export async function syncTemplate(input: {
  mainDesk: string;
  deskPath: string;
  repoNames: readonly string[];
  relativePath: string;
}): Promise<TemplateState> {
  const { mainDesk, deskPath, repoNames, relativePath } = input;
  const source = path.join(mainDesk, relativePath);
  const target = path.join(deskPath, relativePath);
  try {
    // 注册之后父目录可能被换成 symlink，所以每次都重新核对
    for (const root of [deskPath, mainDesk]) await assertSyncFileLocations(root, repoNames, [relativePath]);
    const sourceStats = await lstatOrNull(source);
    if (sourceStats === null) return { kind: "source_missing" };
    if (!sourceStats.isFile()) return { kind: "skipped", message: `主工作区的 ${relativePath} 是 symlink 或不是普通文件，未同步` };
    const targetStats = await lstatOrNull(target);
    if (targetStats === null) {
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(source, target, constants.COPYFILE_EXCL);
      return { kind: "copied" };
    }
    if (!targetStats.isFile()) return { kind: "skipped", message: `目标 ${relativePath} 是 symlink 或不是普通文件，未覆盖` };
    const [expected, actual] = await Promise.all([readFile(source), readFile(target)]);
    return { kind: expected.equals(actual) ? "same" : "different" };
  } catch (error) {
    const message = error instanceof InputError ? `${error.message}，拒绝同步` : `无法同步根目录文件 ${relativePath}：${errorText(error)}`;
    return { kind: "failed", message };
  }
}

/** 调用前必须已备份原文件。先写临时文件再改名，中途失败时原文件不变。 */
export async function overwriteTemplate(input: { mainDesk: string; deskPath: string; relativePath: string }): Promise<Done> {
  const target = path.join(input.deskPath, input.relativePath);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await copyFile(path.join(input.mainDesk, input.relativePath), temporary, constants.COPYFILE_EXCL);
    await rename(temporary, target);
    return DONE;
  } catch (error) {
    // 清理失败不能盖过原来的原因
    await unlink(temporary).catch((cleanup: unknown) => {
      if (errorCode(cleanup) !== "ENOENT") console.warn(`无法删除临时文件 ${temporary}：${errorCode(cleanup)}`);
    });
    return { ok: false, message: `无法覆盖根目录文件 ${input.relativePath}：${errorText(error)}` };
  }
}

// ---- 子仓内的本地配置 ----

export type CopyIgnoredState = { kind: "copied" | "exists" } | { kind: "skipped" | "failed"; message: string };

const isWithin = (root: string, target: string): boolean => target === root || target.startsWith(root + path.sep);

/** 把主书桌子仓中被忽略的文件复制到书桌的同一位置，不覆盖已有文件。relativePath 相对子仓。 */
export async function copyIgnoredFile(
  deps: ServerDeps,
  input: { mainRepo: string; deskRepo: string; relativePath: string },
): Promise<CopyIgnoredState> {
  const { mainRepo, deskRepo, relativePath } = input;
  const label = path.posix.join(path.basename(deskRepo), relativePath);
  const failed = (reason: string): CopyIgnoredState => ({ kind: "failed", message: `${label}：${reason}` });
  const source = path.join(mainRepo, relativePath);
  const target = path.join(deskRepo, relativePath);
  try {
    if ((await lstatOrNull(source)) === null) return { kind: "skipped", message: `主工作区没有 ${label}` };
    const [mainRoot, deskRoot, realSource] = await Promise.all([realpath(mainRepo), realpath(deskRepo), realpath(source)]);
    const parent = await realpathLoose(path.dirname(target));
    if (!parent.ok) return failed(`${parent.message}，拒绝复制`);
    if (!isWithin(mainRoot, realSource) || !isWithin(deskRoot, parent.value)) return failed("源文件或目标目录在仓库之外，拒绝复制");
    if (!(await stat(realSource)).isFile()) return failed("不是普通文件，拒绝复制");
    // lstat 也能看到悬空的 symlink，不会经它写到别处
    if ((await lstatOrNull(target)) !== null) return { kind: "exists" };
    const ignored = await deps.repo.isIgnored(deskRepo, relativePath);
    if (!ignored.ok) return failed(`无法确认是否被 .gitignore 忽略：${ignored.message}`);
    if (!ignored.value) {
      // 检查的是目标工作区，所以只改主工作区的 .gitignore 不起作用；info/exclude 则由全部工作区共用
      const fix = "请在这个工作区该仓库的 .gitignore 或主工作区该仓库的 .git/info/exclude 中加入它，再对该编号执行一次「新建工作区」";
      return { kind: "skipped", message: `${label} 在这个工作区中没有被 .gitignore 忽略，未复制，避免被误提交。${fix}` };
    }
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(realSource, target, constants.COPYFILE_EXCL);
    return { kind: "copied" };
  } catch (error) {
    return failed(`无法复制：${errorText(error)}`);
  }
}

// ---- 残留登记 ----

async function confirmAbsent(deskRepo: string): Promise<Done> {
  try {
    if ((await lstatOrNull(deskRepo)) === null) return DONE;
  } catch (error) {
    return { ok: false, message: `无法确认 ${deskRepo} 是否存在，未删除：${errorCode(error)}` };
  }
  return { ok: false, message: `${deskRepo} 在检查之后又出现了，未删除，其中的内容未改动，请重新操作` };
}

/** 登记仍是判定时的那一条，其中的提交已由调用方保管。只用查询，可以在 beforeStart 中调用。 */
async function confirmRegistration(deps: ServerDeps, mainRepo: string, deskRepo: string, registeredHead: string | null): Promise<Done> {
  const unreadable = (message: string): Done => ({ ok: false, message: `无法重新检查 ${deskRepo} 的 worktree 记录，未删除：${message}` });
  const entries = await deps.repo.listWorktrees(mainRepo);
  if (!entries.ok) return unreadable(entries.message);
  const mount = await deps.repo.classifyMount(deskRepo, entries.value);
  if (!mount.ok) return unreadable(mount.message);
  if (mount.value.kind !== "missing" || !mount.value.registered) {
    return { ok: false, message: `${deskRepo} 的 worktree 记录在检查之后有变化，未删除，请重新操作` };
  }
  if (mount.value.registeredHead !== registeredHead) {
    return { ok: false, message: `${deskRepo} 的 worktree 记录中的提交在检查之后有变化（目录可能已移到别处并继续提交），未删除，请重新操作` };
  }
  return DONE;
}

/** 只改名，不删除。 */
export async function moveToQuarantine(deskRepo: string, quarantinePath: string, beforeChange?: () => void): Promise<Done> {
  try {
    await mkdir(path.dirname(quarantinePath), { recursive: true });
    beforeChange?.();
    await rename(deskRepo, quarantinePath);
    return DONE;
  } catch (error) {
    const hint = "请先停止占用该目录的程序，或自行移走该目录，然后重试";
    return { ok: false, message: `无法把目录 ${deskRepo} 移到待清理目录（${errorCode(error)}）：${hint}` };
  }
}

/**
 * 清除目录已不在（missing 且有登记）或 worktree add 被中断（interrupted_add）的登记，使该路径可以重新挂载。
 * 调用方须先用 findAlias 排除经 symlink 指向别处书桌的情况，并已保管 mount.registeredHead。
 *
 * git worktree remove 遇到又移回来的目录时退出码为 0，连同被忽略的文件一起删除；目录移到别处并继续提交时，
 * 新提交随登记一起失去引用。等主仓锁或名额可能很久，所以最后一次检查放在排队之后、git 启动之前。
 *
 * 每次改动之前调用一次 beforeChange；它没有被调用过就返回 ok: false 时，没有改动任何内容。
 */
export async function detachStaleMount(
  deps: ServerDeps,
  input: {
    mainRepo: string;
    deskRepo: string;
    mount: Extract<MountState, { kind: "missing" | "interrupted_add" }>;
    quarantinePath: string;
    beforeChange?: () => void;
  },
): Promise<{ ok: true; quarantined: string | null } | { ok: false; message: string }> {
  const { mainRepo, deskRepo, mount, quarantinePath, beforeChange } = input;
  let quarantined: string | null = null;
  const stop = (message: string): { ok: false; message: string } => ({
    ok: false,
    message: quarantined === null ? message : `${message}。残留目录已移到待清理目录：${quarantined}`,
  });

  if (mount.kind === "interrupted_add") {
    if (mount.dirExists) {
      const moved = await moveToQuarantine(deskRepo, quarantinePath, beforeChange);
      if (!moved.ok) return moved;
      quarantined = quarantinePath;
    }
    const absent = await confirmAbsent(deskRepo);
    if (!absent.ok) return stop(absent.message);
    beforeChange?.();
    const unlocked = await deps.repo.unlockWorktree(mainRepo, deskRepo);
    if (!unlocked.ok) return stop(unlocked.message);
  }

  const removed = await deps.repo.removeWorktree(mainRepo, deskRepo, async () => {
    const absent = await confirmAbsent(deskRepo);
    if (!absent.ok) return absent;
    const registration = await confirmRegistration(deps, mainRepo, deskRepo, mount.registeredHead);
    if (registration.ok) beforeChange?.();
    return registration;
  });
  return removed.ok ? { ok: true, quarantined } : stop(removed.message);
}
