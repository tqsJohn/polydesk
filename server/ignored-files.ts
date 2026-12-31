// 拆除之前检查被忽略的文件：git worktree remove 不检查它们，这里漏掉的会随书桌删除，没有备份也没有提示。
// 只读取，不改动任何内容。读取失败、名称无法访问、超出时间预算时一律返回 ok: false，不得当作「没有」或「相同」。
import type { Stats } from "node:fs";
import { type FileHandle, lstat, open, readdir, readlink } from "node:fs/promises";
import path from "node:path";
import { runForEach } from "./desk-ops";
import { toRepoRelative } from "./paths";
import type { Checked, ServerDeps } from "./types";

/** 路径均为 "<repo>/<相对路径>"，正斜杠，目录不带结尾斜杠。 */
export interface IgnoredInspection {
  files: string[]; // 与主书桌不同，或主书桌没有的散文件
  /** 被整个忽略的目录，不与主书桌比较。entries 为其中的文件与 symlink，相对于该目录；缓存目录不统计，为 null。 */
  dirs: Array<{ path: string; sizeBytes: number | null; isCache: boolean; entries: string[] | null }>;
  nestedRepos: string[]; // 在被忽略的目录或含受跟踪文件的目录中
}

const CHUNK_BYTES = 256 * 1024;
const LSTAT_LIMIT = 16;

const pass = <T>(value: T): Checked<T> => ({ ok: true, value });
const fail = (message: string): { ok: false; message: string } => ({ ok: false, message });
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isExpired = (deadline: number | undefined): boolean => deadline !== undefined && Date.now() >= deadline;

/** 不存在时为 null，其他错误照常抛出。 */
async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

/** 尽量读满 buffer，返回读到的字节数；没有读满即已到文件末尾。 */
async function readChunk(file: FileHandle, buffer: Buffer, position: number): Promise<number> {
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await file.read(buffer, filled, buffer.length - filled, position + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled;
}

/** 到 deadline 仍没有比较完时为 null。 */
async function sameContent(mainFile: FileHandle, deskFile: FileHandle, deadline?: number): Promise<boolean | null> {
  const main = Buffer.alloc(CHUNK_BYTES);
  const desk = Buffer.alloc(CHUNK_BYTES);
  for (let position = 0; ; position += CHUNK_BYTES) {
    if (isExpired(deadline)) return null;
    const mainBytes = await readChunk(mainFile, main, position);
    const deskBytes = await readChunk(deskFile, desk, position);
    if (!main.subarray(0, mainBytes).equals(desk.subarray(0, deskBytes))) return false;
    if (deskBytes < CHUNK_BYTES) return true;
  }
}

async function compareFiles(mainPath: string, deskPath: string, deadline?: number): Promise<boolean | null> {
  const mainFile = await open(mainPath, "r");
  try {
    const deskFile = await open(deskPath, "r");
    try {
      return await sameContent(mainFile, deskFile, deadline);
    } finally {
      await deskFile.close();
    }
  } finally {
    await mainFile.close();
  }
}

/**
 * 主书桌是否另有一份相同的内容。true 才能不备份就删除，所以拿不准的一律为 false 或 ok: false。
 * 书桌一侧不存在时也为 false：路径留在清单中，由调用方在备份之前重新列一次再决定。
 */
export async function sameAsMain(mainPath: string, deskPath: string, deadline?: number): Promise<Checked<boolean>> {
  const expired = fail(`比较忽略文件 ${deskPath} 时已超过 18 秒，没有检查完，请稍后重试；文件很大时可先手动清理`);
  if (isExpired(deadline)) return expired;
  try {
    const desk = await lstatOrNull(deskPath);
    if (desk === null) return pass(false);
    const main = await lstatOrNull(mainPath);
    if (main === null) return pass(false);
    // 主书桌的上级目录是指向本书桌的 symlink 时，两个路径是同一个文件，删除之后主书桌也没有了
    if (main.dev === desk.dev && main.ino === desk.ino) return pass(false);
    if (main.isSymbolicLink() && desk.isSymbolicLink()) {
      // 按字节比较：两个不同的非 UTF-8 目标解码后可能相同
      const [mainTarget, deskTarget] = await Promise.all([mainPath, deskPath].map((link) => readlink(link, { encoding: "buffer" })));
      return pass(mainTarget.equals(deskTarget));
    }
    if (!main.isFile() || !desk.isFile() || main.size !== desk.size) return pass(false);
    const same = await compareFiles(mainPath, deskPath, deadline);
    return same === null ? expired : pass(same);
  } catch (error) {
    return fail(`无法比较忽略文件 ${deskPath}：${errorText(error)}`);
  }
}

/** 查找目录中的 Git 仓，countBytes 为 true 时另外统计大小、列出文件。找到一个仓就返回，此时不给出这两项。 */
export async function scanIgnoredDir(
  dir: string,
  { countBytes, deadline }: { countBytes: boolean; deadline?: number },
): Promise<Checked<{ nestedRepo: string | null; sizeBytes: number | null; entries: string[] | null }>> {
  const expired = fail(`忽略目录 ${dir} 在 18 秒内没有检查完，请稍后重试；其中文件很多时可先手动清理`);
  const pending = [dir];
  const found: string[] = [];
  let bytes = 0;
  try {
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      if (isExpired(deadline)) return expired;
      const entries = await readdir(current, { withFileTypes: true });
      if (entries.some(({ name }) => name === ".git")) return pass({ nestedRepo: current, sizeBytes: null, entries: null });
      for (const entry of entries) {
        const target = path.join(current, entry.name);
        // 解码后的名称指向另一个路径：可能不存在，也可能恰好是另一个目录，进入它就漏掉了这一个
        if (entry.name.includes("\uFFFD")) return fail(`无法访问 ${target}：名称不是 UTF-8 编码（或含 U+FFFD 字符），请改名或移走后重试`);
        if (entry.isDirectory()) pending.push(target); // symlink 不算目录，不会走出书桌
        else if (countBytes) found.push(toRepoRelative(dir, target));
      }
      if (!countBytes) continue;
      const files = entries.filter((entry) => entry.isFile());
      const sizes = await runForEach(files, LSTAT_LIMIT, async ({ name }) =>
        isExpired(deadline) ? null : (await lstat(path.join(current, name))).size);
      for (const size of sizes) {
        if (size === null) return expired;
        bytes += size;
      }
    }
  } catch (error) {
    return fail(`无法检查忽略目录 ${dir}：${errorText(error)}`);
  }
  return pass({ nestedRepo: null, sizeBytes: countBytes ? bytes : null, entries: countBytes ? found.sort() : null });
}

/** 含受跟踪文件的目录中的 Git 仓：git status 不显示它们，移除 worktree 时连同历史一起删除。 */
async function findTrackedDirRepos(deps: ServerDeps, deskRepo: string, deadline?: number): Promise<Checked<string[]>> {
  const dirs = await deps.repo.listTrackedDirs(deskRepo, deadline);
  if (!dirs.ok) return dirs;
  try {
    const found = await runForEach(dirs.value, LSTAT_LIMIT, async (dir) =>
      isExpired(deadline) ? "expired" : (await lstatOrNull(path.join(deskRepo, dir, ".git"))) !== null);
    if (found.includes("expired")) return fail(`${deskRepo} 目录太多，18 秒内没有检查完，请稍后重试`);
    return pass(dirs.value.filter((_, index) => found[index] === true));
  } catch (error) {
    return fail(`无法检查 ${deskRepo} 中的嵌套 Git 仓库：${errorText(error)}`);
  }
}

/** 一个子仓中需要用户确认的忽略内容。缓存目录可以直接删除，不统计大小，但仍要查找其中的 Git 仓。 */
export async function inspectIgnored(
  deps: ServerDeps,
  input: { repoName: string; mainRepo: string; deskRepo: string; cacheDirNames: readonly string[]; deadline?: number },
): Promise<Checked<IgnoredInspection>> {
  const { repoName, mainRepo, deskRepo, cacheDirNames, deadline } = input;
  const listed = await deps.repo.listIgnored(deskRepo, deadline);
  if (!listed.ok) return listed;
  const files: IgnoredInspection["files"] = [];
  const dirs: IgnoredInspection["dirs"] = [];
  const embedded = await findTrackedDirRepos(deps, deskRepo, deadline);
  if (!embedded.ok) return embedded;
  const nestedRepos: IgnoredInspection["nestedRepos"] = embedded.value.map((dir) => `${repoName}/${dir}`);
  for (const file of listed.value.files) {
    const same = await sameAsMain(path.join(mainRepo, file), path.join(deskRepo, file), deadline);
    if (!same.ok) return same;
    if (!same.value) files.push(`${repoName}/${file}`);
  }
  for (const dir of listed.value.dirs) {
    const isCache = cacheDirNames.includes(path.posix.basename(dir));
    const scanned = await scanIgnoredDir(path.join(deskRepo, dir), { countBytes: !isCache, deadline });
    if (!scanned.ok) return scanned;
    const { nestedRepo, sizeBytes, entries } = scanned.value;
    if (nestedRepo !== null) nestedRepos.push(`${repoName}/${toRepoRelative(deskRepo, nestedRepo)}`);
    dirs.push({ path: `${repoName}/${dir}`, sizeBytes, isCache, entries });
  }
  return pass({ files, dirs, nestedRepos });
}
