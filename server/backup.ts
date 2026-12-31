// 忽略文件与模板的备份：<dataDir>/backups/<poolId>/<desk>/<stamp>/。
// 备份常常是用户文件的最后一份副本，任何一个文件失败都返回失败；整个仓库只有本文件可以递归删除。
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, readdir, readlink, rm, rmdir, symlink } from "node:fs/promises";
import path from "node:path";
import { parseUtcStamp } from "./data-dir";
import type { Done } from "./types";
import { assertRelativePath } from "./validate";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

interface BackupEntry { poolId: string; desk: string; path: string; expiresAt: string }

const backupsRoot = (dataDir: string): string => path.join(dataDir, "backups");
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function copyRegularFile(source: string, target: string): Promise<void> {
  await copyFile(source, target, constants.COPYFILE_EXCL);
  try {
    await chmod(target, FILE_MODE);
    const handle = await open(target, "r+");
    let size: number;
    try {
      await handle.sync(); // 备份成功之后原文件就会被删除，断电时不能只剩缓存中的副本
      size = (await handle.stat()).size;
    } finally {
      await handle.close();
    }
    const expected = (await lstat(source)).size;
    if (size !== expected) throw new Error(`大小不一致，原文件 ${expected} 字节，备份 ${size} 字节`);
  } catch (error) {
    await rm(target, { force: true }); // 不完整的副本不能以原名留在备份中
    throw error;
  }
}

async function backupFile(source: string, target: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true, mode: DIR_MODE });
  const stat = await lstat(source);
  if (stat.isSymbolicLink()) {
    // 按字节读取：目标不是 UTF-8 时，按字符串读取会改变它
    await symlink(await readlink(source, { encoding: "buffer" }), target);
  } else if (stat.isFile()) {
    await copyRegularFile(source, target);
  } else {
    throw new Error("既不是普通文件，也不是 symlink");
  }
}

/** 失败时已写的部分保留，由到期清理处理；只有返回 ok: true 才说明全部文件都已备份。 */
export async function createBackup(input: {
  dataDir: string;
  poolId: string;
  desk: string;
  stamp: string;
  files: ReadonlyArray<{ source: string; relativePath: string }>;
  /** 每备份完一个调用一次。 */
  onSaved?(count: number): void;
}): Promise<Done> {
  const deskDir = path.join(backupsRoot(input.dataDir), input.poolId, input.desk);
  const backupDir = path.join(deskDir, input.stamp);
  try {
    await mkdir(deskDir, { recursive: true, mode: DIR_MODE });
  } catch (error) {
    return { ok: false, message: `无法创建备份目录：${errorText(error)}` };
  }
  try {
    await mkdir(backupDir, { mode: DIR_MODE }); // 不带 recursive：同一时间戳不能写进已有的备份
  } catch (error) {
    if (errorCode(error) === "EEXIST") return { ok: false, message: `备份目录已存在：${backupDir}` };
    return { ok: false, message: `无法创建备份目录：${errorText(error)}` };
  }
  for (const [index, { source, relativePath }] of input.files.entries()) {
    try {
      assertRelativePath(relativePath, "备份路径");
      await backupFile(source, path.join(backupDir, relativePath));
    } catch (error) {
      return { ok: false, message: `备份 ${relativePath} 失败：${errorText(error)}` };
    }
    input.onSaved?.(index + 1);
  }
  return { ok: true };
}

/** 只认真实目录，不进入 symlink。 */
async function childDirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw new Error(`读取备份目录失败：${errorText(error)}`);
  }
}

export async function listBackups(dataDir: string): Promise<BackupEntry[]> {
  const root = backupsRoot(dataDir);
  const backups: BackupEntry[] = [];
  for (const poolId of await childDirs(root)) {
    for (const desk of await childDirs(path.join(root, poolId))) {
      for (const stamp of await childDirs(path.join(root, poolId, desk))) {
        const createdAt = parseUtcStamp(stamp);
        if (!createdAt) continue;
        const expiresAt = new Date(createdAt.getTime() + KEEP_MS).toISOString();
        backups.push({ poolId, desk, path: path.join(root, poolId, desk, stamp), expiresAt });
      }
    }
  }
  const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
  return backups.sort((left, right) => compare(left.expiresAt, right.expiresAt) || compare(left.path, right.path));
}

async function removeEmptyDir(dir: string): Promise<void> {
  try {
    await rmdir(dir);
  } catch (error) {
    if (errorCode(error) !== "ENOTEMPTY" && errorCode(error) !== "ENOENT") console.warn(`无法删除空目录 ${dir}：${errorText(error)}`);
  }
}

/** 插件启动时调用；单个删除失败时继续，下次启动再试。返回已删除的路径。 */
export async function cleanExpiredBackups(dataDir: string, now: Date): Promise<string[]> {
  const root = backupsRoot(dataDir);
  const removed: string[] = [];
  for (const backup of await listBackups(dataDir)) {
    if (Date.parse(backup.expiresAt) > now.getTime()) continue;
    const segments = path.relative(root, backup.path).split(path.sep);
    if (segments.length !== 3 || segments.includes("..")) continue; // 递归删除之前确认只会删到某一次备份
    try {
      await rm(backup.path, { recursive: true });
      removed.push(backup.path);
    } catch (error) {
      console.warn(`无法删除到期的备份 ${backup.path}：${errorText(error)}`);
    }
  }
  const deskDirs = new Set(removed.map((backupPath) => path.dirname(backupPath)));
  for (const dir of deskDirs) await removeEmptyDir(dir);
  for (const dir of new Set([...deskDirs].map((deskDir) => path.dirname(deskDir)))) await removeEmptyDir(dir);
  return removed;
}
