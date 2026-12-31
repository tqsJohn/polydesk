import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanExpiredBackups, createBackup, listBackups } from "./backup";

// 只用来在复制之后改动文件、让删除失败；没有设置时执行真实的函数
const hooks = vi.hoisted(() => ({
  afterCopy: undefined as ((source: string, target: string) => Promise<void>) | undefined,
  failRm: undefined as string | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    copyFile: async (source: string, target: string, mode?: number) => {
      await actual.copyFile(source, target, mode);
      await hooks.afterCopy?.(source, target);
    },
    rm: async (target: string, options?: Parameters<typeof actual.rm>[1]) => {
      if (target === hooks.failRm) throw new Error("EBUSY: resource busy or locked");
      await actual.rm(target, options);
    },
  };
});

const STAMP = "20261224T090000000Z";
const CREATED = Date.parse("2026-12-24T09:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

let root: string;
let dataDir: string;
let desk: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-backup-")));
  dataDir = path.join(root, "data");
  desk = path.join(root, "work2");
  await mkdir(path.join(desk, "frontend", "config"), { recursive: true });
  await writeFile(path.join(desk, "frontend", ".env.local"), "A=1\n", { mode: 0o644 });
  await writeFile(path.join(desk, "frontend", "config", "local.yml"), "b: 2\n", { mode: 0o444 });
});
afterEach(async () => {
  hooks.afterCopy = undefined;
  hooks.failRm = undefined;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const backupsDir = (...parts: string[]): string => path.join(dataDir, "backups", ...parts);
const backupDir = (...parts: string[]): string => backupsDir("pool-1", "work2", STAMP, ...parts);
const backup = (relativePaths: string[], stamp = STAMP, deskName = "work2") =>
  createBackup({
    dataDir, poolId: "pool-1", desk: deskName, stamp,
    files: relativePaths.map((relativePath) => ({ source: path.join(desk, relativePath), relativePath })),
  });
const modeOf = async (target: string): Promise<number> => (await stat(target)).mode & 0o777;

describe("createBackup", () => {
  it("T492 内容相同，各级目录权限为 0700、文件为 0600", async () => {
    expect(await backup(["frontend/.env.local", "frontend/config/local.yml"])).toEqual({ ok: true });
    expect(await readFile(backupDir("frontend", ".env.local"), "utf8")).toBe("A=1\n");
    expect(await readFile(backupDir("frontend", "config", "local.yml"), "utf8")).toBe("b: 2\n");
    for (const dir of [backupsDir(), backupsDir("pool-1"), backupsDir("pool-1", "work2"), backupDir(), backupDir("frontend"), backupDir("frontend", "config")]) {
      expect([dir, await modeOf(dir)]).toEqual([dir, 0o700]);
    }
    expect(await modeOf(backupDir("frontend", ".env.local"))).toBe(0o600);
    expect(await modeOf(backupDir("frontend", "config", "local.yml"))).toBe(0o600);
  });

  it("每备份完一个报告一次个数，失败的不算", async () => {
    const counts: number[] = [];
    const files = ["frontend/.env.local", "frontend/config/local.yml", "frontend/none"].map((relativePath) => ({ source: path.join(desk, relativePath), relativePath }));
    expect(await createBackup({ dataDir, poolId: "pool-1", desk: "work2", stamp: STAMP, files, onSaved: (count) => counts.push(count) })).toMatchObject({ ok: false });
    expect(counts).toEqual([1, 2]);
  });

  it("T492 symlink 按链接本身保存，不跟随，悬空的也一样", async () => {
    await symlink("config/local.yml", path.join(desk, "frontend", "link"));
    await symlink(path.join(root, "gone"), path.join(desk, "frontend", "dangling"));
    expect(await backup(["frontend/link", "frontend/dangling"])).toEqual({ ok: true });
    expect(await readlink(backupDir("frontend", "link"))).toBe("config/local.yml");
    expect(await readlink(backupDir("frontend", "dangling"))).toBe(path.join(root, "gone"));
  });

  it("T492 symlink 目标不是 UTF-8 时，备份中的目标字节不变", async () => {
    // 其他平台可能拒绝非 UTF-8 的名称，改用含 U+FFFD 字符的合法目标
    const target = process.platform === "linux" ? Buffer.from([0xd6, 0xc3]) : Buffer.from("\uFFFD");
    await symlink(target, path.join(desk, "frontend", "link"));
    expect(await backup(["frontend/link"])).toEqual({ ok: true });
    const saved = await readlink(backupDir("frontend", "link"), { encoding: "buffer" });
    expect(saved.toString("hex")).toBe(target.toString("hex"));
  });

  it("T492 同一 stamp 第二次返回 ok: false，已有的备份不变", async () => {
    await backup(["frontend/.env.local"]);
    await writeFile(path.join(desk, "frontend", ".env.local"), "A=2\n");
    expect(await backup(["frontend/.env.local"])).toEqual({ ok: false, message: `备份目录已存在：${backupDir()}` });
    expect(await readFile(backupDir("frontend", ".env.local"), "utf8")).toBe("A=1\n");
  });

  it("任一文件失败即返回 ok: false 并停止，已写的部分保留", async () => {
    await mkdir(path.join(desk, "frontend", "dir"));
    for (const [relativePath, reason] of [
      ["frontend/gone", "ENOENT"],
      ["frontend/dir", "既不是普通文件，也不是 symlink"],
      ["../work3/x", "不能含空的路径段、. 或 .."],
      ["frontend/.env.local", "EEXIST"], // 同一路径出现两次，不覆盖先写的那一份
    ]) {
      const result = await backup(["frontend/.env.local", relativePath, "frontend/config/local.yml"]);
      expect(result).toEqual({ ok: false, message: expect.stringContaining(reason) });
      expect(result).toEqual({ ok: false, message: expect.stringContaining(`备份 ${relativePath} 失败：`) });
      expect(await readdir(backupDir(), { recursive: true })).toEqual(["frontend", path.join("frontend", ".env.local")]);
      expect(await readFile(backupDir("frontend", ".env.local"), "utf8")).toBe("A=1\n");
      await rm(backupDir(), { recursive: true });
    }
  });

  it.each<[string, (source: string, target: string) => Promise<void>]>([
    ["副本不完整", (_source, target) => writeFile(target, "A")],
    ["复制期间原文件变长", (source) => writeFile(source, "A=1\nB=2\n")],
  ])("%s时返回 ok: false，不留下该文件的副本", async (_title, afterCopy) => {
    hooks.afterCopy = afterCopy;
    const result = await backup(["frontend/.env.local"]);
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/^备份 frontend\/\.env\.local 失败：大小不一致/) });
    expect(await readdir(backupDir("frontend"))).toEqual([]);
  });

  it("无法创建备份目录时返回 ok: false", async () => {
    await mkdir(backupsDir("pool-1"), { recursive: true });
    await writeFile(backupsDir("pool-1", "work2"), "");
    expect(await backup(["frontend/.env.local"])).toEqual({ ok: false, message: expect.stringMatching(/^无法创建备份目录：/) });
  });
});

describe("listBackups 与 cleanExpiredBackups", () => {
  it("T492 到期日为备份时间加 30 天，按到期日与路径排序，不能识别的目录跳过", async () => {
    await backup([], "20261225T090000000Z");
    await backup([], STAMP, "work3");
    await backup(["frontend/.env.local"]);
    await mkdir(backupsDir("pool-1", "work2", "notes"));
    await writeFile(backupsDir("readme.txt"), "");
    const expiresAt = "2027-01-23T09:00:00.000Z";
    expect(await listBackups(dataDir)).toEqual([
      { poolId: "pool-1", desk: "work2", path: backupDir(), expiresAt },
      { poolId: "pool-1", desk: "work3", path: backupsDir("pool-1", "work3", STAMP), expiresAt },
      { poolId: "pool-1", desk: "work2", path: backupsDir("pool-1", "work2", "20261225T090000000Z"), expiresAt: "2027-01-24T09:00:00.000Z" },
    ]);
  });

  it("T492 满 29 天不清理，满 30 天清理并删除变空的上级目录", async () => {
    await backup(["frontend/.env.local", "frontend/config/local.yml"]);
    expect(await cleanExpiredBackups(dataDir, new Date(CREATED + 29 * DAY))).toEqual([]);
    expect(await cleanExpiredBackups(dataDir, new Date(CREATED + 30 * DAY - 1))).toEqual([]);
    expect(await readFile(backupDir("frontend", ".env.local"), "utf8")).toBe("A=1\n");
    expect(await cleanExpiredBackups(dataDir, new Date(CREATED + 30 * DAY))).toEqual([backupDir()]);
    expect(await readdir(backupsDir())).toEqual([]);
  });

  it("T492 backups 下各级的 symlink 都不进入，也不删除", async () => {
    const outside = path.join(root, "outside");
    const inner = path.join(outside, "work2", STAMP);
    await mkdir(inner, { recursive: true });
    await writeFile(path.join(inner, "keep"), "用户文件");
    await mkdir(backupsDir("pool-1", "work2"), { recursive: true });
    const links = [backupsDir("pool-2"), backupsDir("pool-1", "work3"), backupDir()];
    await symlink(outside, links[0]);
    await symlink(path.join(outside, "work2"), links[1]);
    await symlink(inner, links[2]);
    expect(await listBackups(dataDir)).toEqual([]);
    expect(await cleanExpiredBackups(dataDir, new Date(CREATED + 365 * DAY))).toEqual([]);
    for (const link of links) expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(path.join(inner, "keep"), "utf8")).toBe("用户文件");
  });

  it("清理到期备份时不跟随其中的 symlink，未到期的备份与所在目录保留", async () => {
    await symlink(path.join(desk, "frontend", "config"), path.join(desk, "frontend", "link"));
    await backup(["frontend/link"]);
    await backup(["frontend/.env.local"], "20261225T090000000Z");
    expect(await cleanExpiredBackups(dataDir, new Date(CREATED + 30 * DAY))).toEqual([backupDir()]);
    expect(await readFile(path.join(desk, "frontend", "config", "local.yml"), "utf8")).toBe("b: 2\n");
    expect(await readdir(backupsDir("pool-1", "work2"))).toEqual(["20261225T090000000Z"]);
  });

  it("单个备份删除失败时告警并继续，只返回已删除的", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await backup(["frontend/.env.local"]);
    await backup(["frontend/.env.local"], STAMP, "work3");
    hooks.failRm = backupDir();
    const now = new Date(CREATED + 30 * DAY);
    expect(await cleanExpiredBackups(dataDir, now)).toEqual([backupsDir("pool-1", "work3", STAMP)]);
    expect(warn.mock.calls).toEqual([[`无法删除到期的备份 ${backupDir()}：EBUSY: resource busy or locked`]]);
    hooks.failRm = undefined;
    expect(await cleanExpiredBackups(dataDir, now)).toEqual([backupDir()]);
  });

  it("backups 不存在时为空，其他读取错误抛出", async () => {
    expect(await listBackups(dataDir)).toEqual([]);
    expect(await cleanExpiredBackups(dataDir, new Date(CREATED))).toEqual([]);
    await mkdir(dataDir);
    await writeFile(backupsDir(), "");
    await expect(listBackups(dataDir)).rejects.toThrow("读取备份目录失败：ENOTDIR");
  });
});
