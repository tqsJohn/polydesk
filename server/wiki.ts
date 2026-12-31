// 把主书桌的 wiki/ 复制到其他书桌。evolve 不接受 symlink（检索不报错地返回空），所以复制真实文件；检索时它按内容自动重建索引。
// 书桌中的 wiki/ 是只读副本，用户或 Agent 仍可能改动它：复制之后记下内容的指纹，下次替换之前指纹不同的先移入隔离区，不覆盖也不删除。
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { lstatOrNull, moveToQuarantine } from "./desk-files";
import type { Checked } from "./types";

const WIKI = "wiki";
const STATE_DIR = ".evolve";
/** 上次复制之后整个 wiki/ 的指纹。 */
const recordFile = (deskPath: string): string => path.join(deskPath, STATE_DIR, "polydesk-wiki.sha256");

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// ---- 指纹 ----

/** 路径都相对根目录，用正斜杠。dirs 中上级在前。 */
interface Snapshot { mark: string; files: string[]; dirs: string[]; /** symlink 与 socket 等，不能复制。 */ special: string[] }

async function snapshot(root: string): Promise<Snapshot> {
  const found: Omit<Snapshot, "mark"> = { files: [], dirs: [], special: [] };
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
      const relative = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        found.dirs.push(relative);
        await walk(relative);
      } else (entry.isFile() ? found.files : found.special).push(relative);
    }
  };
  await walk("");
  const hash = createHash("sha256");
  for (const file of found.files.sort()) {
    hash.update(`${file}\0${createHash("sha256").update(await readFile(path.join(root, file))).digest("hex")}\n`);
  }
  for (const file of found.special.sort()) hash.update(`${file}\0special\n`);
  return { ...found, mark: hash.digest("hex") };
}

async function readRecord(deskPath: string): Promise<string | null> {
  const file = recordFile(deskPath);
  return (await lstatOrNull(file)) === null ? null : (await readFile(file, "utf8")).trim();
}

/** 只删除快照中列出的，之后新出现的文件使目录不为空而报错，不会被一起删除。 */
async function removeListed(root: string, { files, dirs }: Snapshot): Promise<void> {
  for (const file of files) await unlink(path.join(root, file));
  for (const dir of [...dirs].reverse()) await rmdir(path.join(root, dir));
  await rmdir(root);
}

/** 清理没有用上的临时目录，失败不能盖过原来的原因。 */
async function discard(root: string): Promise<void> {
  try {
    await removeListed(root, await snapshot(root));
  } catch (error) {
    console.warn(`未删除临时目录 ${root}：${errorText(error)}`);
  }
}

// ---- 主书桌的 wiki/ ----

type Source = { kind: "ok"; snapshot: Snapshot } | { kind: "missing" | "unusable"; message: string };

async function readSource(mainDesk: string): Promise<Source> {
  const root = path.join(mainDesk, WIKI);
  const unusable = (message: string): Source => ({ kind: "unusable", message });
  const stats = await lstatOrNull(root);
  if (stats === null) return { kind: "missing", message: "主工作区还没有 wiki/，没有可以同步的知识" };
  if (!stats.isDirectory()) return unusable("主工作区的 wiki/ 是 symlink 或不是目录，evolve 无法使用，未同步");
  if ((await lstatOrNull(path.join(root, ".git"))) !== null) return unusable("主工作区的 wiki/ 本身是 Git 仓库，未同步");
  const found = await snapshot(root);
  if (found.special.length > 0) return unusable(`主工作区的 wiki/ 中有 symlink 或特殊文件，未同步：${found.special.slice(0, 3).join("、")}`);
  return { kind: "ok", snapshot: found };
}

// ---- 同步 ----

/** same 为已是最新；missing 为主书桌还没有 wiki/；notice 与 skipped 都要让用户看到。 */
export interface WikiSync { result: "synced" | "same" | "missing" | "skipped"; message: string; isNotice?: boolean }

interface WikiPaths { mainDesk: string; deskPath: string; /** 放本书桌改动过的 wiki/ 的目录，不能已经存在。 */ quarantinePath: string }

/** 调用时须持有该书桌的锁。文件错误照常抛出，此时原来的 wiki/ 仍在原处、已在隔离区，或错误中写明了它在哪里。 */
export async function syncWiki({ mainDesk, deskPath, quarantinePath }: WikiPaths): Promise<WikiSync> {
  if ((await lstatOrNull(deskPath))?.isDirectory() !== true) return { result: "skipped", message: "工作区目录不在，未同步" }; // 不能把它建成空壳
  const source = await readSource(mainDesk);
  if (source.kind !== "ok") return { result: source.kind === "missing" ? "missing" : "skipped", message: source.message };

  const target = path.join(deskPath, WIKI);
  const stats = await lstatOrNull(target);
  if (stats !== null && (!stats.isDirectory() || (await lstatOrNull(path.join(target, ".git"))) !== null)) {
    return { result: "skipped", message: "本工作区的 wiki/ 是 symlink、文件或 Git 仓库，未改动，也未同步。请移走后再点「同步 Wiki」" };
  }
  const recorded = await readRecord(deskPath);
  const saveRecord = (mark: string): Promise<void> => writeFile(recordFile(deskPath), `${mark}\n`);
  await mkdir(path.join(deskPath, STATE_DIR), { recursive: true });
  if (stats !== null && (await snapshot(target)).mark === source.snapshot.mark) {
    if (recorded !== source.snapshot.mark) await saveRecord(source.snapshot.mark);
    return { result: "same", message: "Wiki 已是最新" };
  }

  // 先完整复制到同一文件系统，再改名换上：中途失败时原来的不变
  const id = randomUUID();
  const staging = path.join(deskPath, STATE_DIR, `polydesk-wiki-new-${id}`);
  const replaced = path.join(deskPath, STATE_DIR, `polydesk-wiki-old-${id}`);
  await mkdir(staging);
  try {
    for (const dir of source.snapshot.dirs) await mkdir(path.join(staging, dir));
    for (const file of source.snapshot.files) await copyFile(path.join(mainDesk, WIKI, file), path.join(staging, file));
    const { mark } = await snapshot(staging); // 复制期间主书桌可能又有改动，记下的是实际复制到的
    if (stats !== null) await rename(target, replaced);
    try {
      await rename(staging, target);
    } catch (error) {
      if (stats !== null) await rename(replaced, target).catch(() => Promise.reject(new Error(`无法换上新的 wiki/，原来的在 ${replaced}：${errorText(error)}`)));
      throw error;
    }
    // 先安置原来的，再写记录：写记录失败时它已不在临时位置。没有新记录只会使下次多移走一份副本
    const place = stats === null ? null : await settleReplaced(replaced, recorded, quarantinePath);
    await saveRecord(mark);
    if (place === null) return { result: "synced", message: "已同步主工作区的 Wiki" };
    return { result: "synced", isNotice: true, message: `已同步主工作区的 Wiki。原来的 wiki/ 有只在本工作区的改动，已${place}` };
  } catch (error) {
    if ((await lstatOrNull(staging)) !== null) await discard(staging);
    throw error;
  }
}

/** 没有改动过的删除并返回 null，其余移到隔离区并返回它在哪里。移开之后才判断，其间写入的也不会漏掉；检查或删除出错的按改动过处理。 */
async function settleReplaced(replaced: string, recorded: string | null, quarantinePath: string): Promise<string | null> {
  try {
    const old = await snapshot(replaced);
    if (old.mark === recorded) {
      await removeListed(replaced, old);
      return null;
    }
  } catch (error) {
    console.warn(`无法检查或删除原来的 wiki/，改为移到待清理目录：${errorText(error)}`);
  }
  const moved = await moveToQuarantine(replaced, quarantinePath);
  return moved.ok ? `移到待清理目录：${quarantinePath}` : `保留在 ${replaced}`;
}

// ---- 状态 ----

/** 主书桌的 wiki/ 不能同步的原因，可以同步时为 null。 */
export async function readSourceProblem(mainDesk: string): Promise<string | null> {
  const source = await readSource(mainDesk);
  return source.kind === "ok" ? null : source.message;
}

/** 只读。文件错误照常抛出。 */
export async function readWikiStatus({ mainDesk, deskPath }: Pick<WikiPaths, "mainDesk" | "deskPath">): Promise<{ synced: boolean; detail?: string }> {
  const source = await readSource(mainDesk);
  if (source.kind !== "ok") return { synced: false, detail: source.message };
  const target = path.join(deskPath, WIKI);
  const stats = await lstatOrNull(target);
  if (stats === null) return { synced: false, detail: "还没有同步主工作区的 Wiki，请点「同步 Wiki」" };
  if (!stats.isDirectory()) return { synced: false, detail: "本工作区的 wiki/ 是 symlink 或不是目录，请移走后再点「同步 Wiki」" };
  const { mark } = await snapshot(target);
  if (mark === source.snapshot.mark) return { synced: true };
  return mark === (await readRecord(deskPath))
    ? { synced: false, detail: "主工作区的 Wiki 已更新，请点「同步 Wiki」" }
    : { synced: false, detail: "本工作区的 wiki/ 有自己的改动。同步时会先把它移到待清理目录，再换成主工作区的" };
}

// ---- 删除书桌时 ----

/** 自复制之后没有改动过的 wiki/，返回删除它的函数；没有 wiki/、或它不是副本时为 null。 */
export async function findIntactWiki(deskPath: string): Promise<Checked<(() => Promise<void>) | null>> {
  const target = path.join(deskPath, WIKI);
  try {
    if (!(await lstatOrNull(target))?.isDirectory()) return { ok: true, value: null };
    const found = await snapshot(target);
    return { ok: true, value: found.mark === (await readRecord(deskPath)) ? () => removeListed(target, found) : null };
  } catch (error) {
    return { ok: false, message: `无法检查 ${target}：${errorText(error)}` };
  }
}
