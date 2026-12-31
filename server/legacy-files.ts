// 旧版的任务文件 POLYDESK_BOARD.md 与 .polydesk-slot.json：由 1.7.0 及以前的版本生成在工作区根目录，现在不再生成。
// 留着会误导 Agent，所以启动时删除内容没有改动过的；手改过的、不属于本项目的保留并列出，由用户自己处理。
// 启动清理与 RPC、删除工作区会同时进行，任何一步发现文件已经不在都不算失败。
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { PoolConfig } from "./types";

export const BOARD_FILE = "POLYDESK_BOARD.md";
export const SLOT_FILE = ".polydesk-slot.json";
const LEGACY_FILES: readonly string[] = [BOARD_FILE, SLOT_FILE];
/** 旧版重写之前为用户另存的手改副本。 */
const EDITED_COPY = /^(?:POLYDESK_BOARD\.edited-\d{8}T\d{9}Z\.md|\.polydesk-slot\.edited-\d{8}T\d{9}Z\.json)$/;

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
const errorText = (error: unknown): string => errorCode(error) ?? (error instanceof Error ? error.message : String(error));

async function orMissing<T>(reading: Promise<T>): Promise<T | null> {
  try {
    return await reading;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

// ---- 内容哈希 ----

const MARK = /polydesk-sha256:[0-9a-f]{64}/;
const EMPTY_MARK = `polydesk-sha256:${"0".repeat(64)}`;

/** 把文中第一个标记换成全文的哈希，计算时该处为 64 个 0。 */
export function seal(text: string): string {
  const blank = text.replace(MARK, EMPTY_MARK);
  return blank.replace(EMPTY_MARK, `polydesk-sha256:${createHash("sha256").update(blank).digest("hex")}`);
}

/** 自生成之后没有被改动过。 */
export const isIntact = (text: string): boolean => MARK.test(text) && seal(text) === text;

/** 只有 generated 可以删除。两种文件都写有 poolId：移除后重新添加的项目，留下的旧文件可能是任务记录的最后一份。 */
async function checkFile(target: string, poolId: string): Promise<"missing" | "generated" | "kept"> {
  const stats = await orMissing(lstat(target));
  if (stats === null) return "missing";
  if (!stats.isFile()) return "kept";
  const text = await orMissing(readFile(target, "utf8"));
  if (text === null) return "missing";
  return isIntact(text) && text.includes(poolId) ? "generated" : "kept";
}

// ---- 清理 ----

/** 清理一个工作区，启动时与删除工作区时共用。不抛错，返回失败的说明，已写明工作区。 */
export async function cleanDeskLegacyFiles(pool: PoolConfig, deskName: string): Promise<string[]> {
  const deskPath = path.join(pool.rootDir, deskName);
  try {
    // 主工作区由用户提供，可以是 symlink；其余是插件建的真实目录，经 symlink 会删除别处的文件
    const stats = await orMissing(deskName === pool.mainDeskName ? stat(deskPath) : lstat(deskPath));
    if (!stats?.isDirectory()) return [];
  } catch (error) {
    return [`${deskName}：无法检查工作区目录：${errorText(error)}`];
  }
  const failures: string[] = [];
  const attempt = async (name: string, step: (target: string) => Promise<void>): Promise<void> => {
    try {
      await step(path.join(deskPath, name));
    } catch (error) {
      failures.push(`${deskName}：${name} 未删除：${errorText(error)}`);
    }
  };
  for (const name of LEGACY_FILES) {
    await attempt(name, async (target) => {
      if ((await checkFile(target, pool.id)) === "generated") await orMissing(unlink(target));
    });
    // 旧版写到一半退出时留下的
    await attempt(`${name}.polydesk.tmp`, async (target) => {
      if ((await orMissing(lstat(target)))?.isFile()) await orMissing(unlink(target));
    });
  }
  return failures;
}

/** 清理全部工作区，返回失败的说明。正在删除的跳过，由删除工作区自己清理。 */
export async function cleanLegacyFiles(pool: PoolConfig): Promise<string[]> {
  const failures: string[] = [];
  for (const { name, state } of pool.desks) {
    if (state !== "removing") failures.push(...(await cleanDeskLegacyFiles(pool, name)));
  }
  return failures;
}

// ---- 列出 ----

/** 只用于显示：读不到时写日志并当作没有，不影响读取项目。 */
async function orUnlisted<T>(target: string, reading: Promise<T>, fallback: T): Promise<T> {
  try {
    return await reading;
  } catch (error) {
    console.warn(`无法查找旧版的任务文件，${target}：${errorText(error)}`);
    return fallback;
  }
}

/** 会一直保留的文件，绝对路径。可以删除而还没有清理的不列：读取项目与启动清理同时进行，列出会闪一下。 */
export async function listKeptLegacyFiles(pool: PoolConfig): Promise<string[]> {
  const kept = await Promise.all(pool.desks.map(async ({ name: deskName }) => {
    const deskPath = path.join(pool.rootDir, deskName);
    const names = (await orUnlisted(deskPath, orMissing(readdir(deskPath)), null)) ?? [];
    const found = await Promise.all(names.sort().map(async (name) => {
      const target = path.join(deskPath, name);
      if (EDITED_COPY.test(name)) return [target];
      if (!LEGACY_FILES.includes(name)) return [];
      return (await orUnlisted(target, checkFile(target, pool.id), "missing")) === "kept" ? [target] : [];
    }));
    return found.flat();
  }));
  return kept.flat();
}
