import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listPoolsRpc, unregisterPoolRpc } from "../shared/rpc";
import { createHarness, type Harness } from "../test/support/harness";
import { createBackup } from "./backup";
import { BOARD_FILE, seal, SLOT_FILE } from "./legacy-files";
import { runStartupCleanup } from "./startup";

// 只用来让指定的删除失败；没有设置时执行真实的函数
const faults = vi.hoisted(() => ({ unlink: undefined as ((target: string) => boolean) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    unlink: async (target: string) => {
      if (faults.unlink?.(target)) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      await actual.unlink(target);
    },
  };
});

const NOW = new Date("2026-03-01T00:00:00.000Z");
const EXPIRED = "20260130T000000000Z"; // 恰好 30 天
const RECENT = "20260130T000000001Z";

let harness: Harness;
let poolId: string;
let frontend: string;
const warnings: string[] = [];
beforeEach(async () => {
  warnings.length = 0;
  vi.spyOn(console, "warn").mockImplementation((message: string) => void warnings.push(message));
  harness = await createHarness();
  harness.deps.now = () => NOW;
  poolId = (await harness.registerPool()).id;
  frontend = harness.fixture.mainRepo("frontend");
});
afterEach(async () => {
  faults.unlink = undefined;
  vi.restoreAllMocks();
  await harness.cleanup();
});

const git = (...args: string[]): Promise<string> => harness.fixture.git(frontend, ...args);
const registryPath = (): string => path.join(harness.dataDir, "registry.json");
const ownerPath = (): string => path.join(harness.fixture.rootDir, ".polydesk-owner.json");
const exists = (target: string): Promise<boolean> => access(target).then(() => true, () => false);

async function addRescue(repo = "frontend"): Promise<{ sha: string; ref: string }> {
  const cwd = harness.fixture.mainRepo(repo);
  const sha = await harness.fixture.git(cwd, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "未推送的改动");
  const ref = "refs/polydesk/rescue/work2/20260102T030405678Z";
  await harness.fixture.git(cwd, "update-ref", ref, sha);
  return { sha, ref };
}

/** 已被本地分支包含，启动时会删除。 */
async function addRedundantRescue(repo = "frontend"): Promise<string> {
  const { sha, ref } = await addRescue(repo);
  await harness.fixture.git(harness.fixture.mainRepo(repo), "branch", "feat", sha);
  return ref;
}

const rescueRefs = (repo = "frontend"): Promise<string> =>
  harness.fixture.git(harness.fixture.mainRepo(repo), "for-each-ref", "--format=%(refname)", "refs/polydesk/rescue/");

async function addBackup(stamp: string, owner = poolId): Promise<string> {
  const source = path.join(frontend, ".env.local");
  await writeFile(source, "A=1\n");
  const files = [{ source, relativePath: "frontend/.env.local" }];
  await expect(createBackup({ dataDir: harness.dataDir, poolId: owner, desk: "work2", stamp, files })).resolves.toEqual({ ok: true });
  return path.join(harness.dataDir, "backups", owner, "work2", stamp);
}

describe("runStartupCleanup", () => {
  it("T469 启动清理不删除只在远端分支上的提交", async () => {
    const { sha, ref } = await addRescue();
    await git("push", "--quiet", "origin", `${sha}:refs/heads/feat`);
    await harness.restart();
    await expect(rescueRefs()).resolves.toBe(ref);
  });

  it("T469 启动清理删除冗余的 rescue ref", async () => {
    await addRedundantRescue();
    await addRedundantRescue("backend");
    await harness.restart();
    await expect(rescueRefs()).resolves.toBe("");
    await expect(rescueRefs("backend")).resolves.toBe("");
    expect(warnings).toEqual([]);
    expect(harness.gitCalls().filter(({ args }) => args[0] === "fetch")).toEqual([]);
  });

  it("T491 registry.json 内容损坏时不清理备份与 rescue ref，原文件逐字节不变", async () => {
    const ref = await addRedundantRescue();
    const backup = await addBackup(EXPIRED);
    const broken = Buffer.concat([await readFile(registryPath()), Buffer.from([0x7b, 0xff])]);
    await writeFile(registryPath(), broken);
    await harness.restart();
    expect(harness.deps.registry.error()).not.toBeNull();
    await expect(exists(backup)).resolves.toBe(true);
    await expect(rescueRefs()).resolves.toBe(ref);
    expect((await readFile(registryPath())).equals(broken)).toBe(true);
  });

  it("归属标记缺失的池不清理 rescue ref，备份照常清理", async () => {
    const ref = await addRedundantRescue();
    const backup = await addBackup(EXPIRED);
    await rm(ownerPath());
    await harness.restart();
    await expect(rescueRefs()).resolves.toBe(ref);
    await expect(exists(backup)).resolves.toBe(false);
    await expect(exists(ownerPath())).resolves.toBe(false);
  });

  it("T492 pool.list 返回隔离区残留目录与备份，到期日为备份时间加 30 天", async () => {
    const quarantined = path.join(harness.fixture.rootDir, ".polydesk-quarantine", "work2-frontend-20260102T030405678Z");
    await mkdir(quarantined, { recursive: true });
    const backup = await addBackup("20260215T000000000Z");
    await harness.restart();
    const { pools, backups } = await harness.call(listPoolsRpc, {});
    expect(pools[0].quarantine).toEqual([{ path: quarantined, createdAt: "2026-01-02T03:04:05.678Z" }]);
    expect(backups).toEqual([{ poolId, desk: "work2", path: backup, expiresAt: "2026-03-17T00:00:00.000Z" }]);
  });

  it("T492 注销书桌池后仍返回它留下的备份", async () => {
    const backup = await addBackup("20260215T000000000Z");
    await expect(harness.call(unregisterPoolRpc, { poolId })).resolves.toEqual({ ok: true });
    await harness.restart();
    await expect(harness.call(listPoolsRpc, {})).resolves.toEqual({
      pools: [],
      backups: [{ poolId, desk: "work2", path: backup, expiresAt: "2026-03-17T00:00:00.000Z" }],
    });
  });

  it("满 30 天的备份在启动时删除，未满的保留；已注销的书桌池也一样", async () => {
    const expired = [await addBackup(EXPIRED), await addBackup(EXPIRED, "pool-unregistered")];
    const recent = [await addBackup(RECENT), await addBackup(RECENT, "pool-unregistered")];
    await harness.restart();
    await expect(Promise.all(expired.map(exists))).resolves.toEqual([false, false]);
    await expect(Promise.all(recent.map(exists))).resolves.toEqual([true, true]);
  });

  describe("清理旧版的任务文件", () => {
    const file = (desk: string, name: string): string => path.join(harness.deskPath(desk), name);
    /** 1.7.0 留在工作区中、没有改动过的两个文件。 */
    async function writeLegacy(...desks: string[]): Promise<void> {
      for (const desk of desks) for (const name of [BOARD_FILE, SLOT_FILE]) {
        await writeFile(file(desk, name), seal(`polydesk-sha256:${"0".repeat(64)}\n${poolId}\n正文\n`));
      }
    }
    const remaining = async (desk: string): Promise<string[]> => {
      const names = [BOARD_FILE, SLOT_FILE];
      const flags = await Promise.all(names.map((name) => exists(file(desk, name))));
      return names.filter((_, index) => flags[index]);
    };

    it("启动时删除各工作区中没有改动过的，不写日志", async () => {
      await harness.seedDesk("work2");
      await writeLegacy("work1", "work2");
      await harness.restart();
      expect([await remaining("work1"), await remaining("work2")]).toEqual([[], []]);
      expect(warnings).toEqual([]);
    });

    it("手改过的保留，pool.list 列出；再次重启仍列出，删除后不再列出", async () => {
      const listed = async () => (await harness.call(listPoolsRpc, {})).pools[0];
      expect(await listed()).not.toHaveProperty("keptTaskFiles");
      await writeLegacy("work1");
      await writeFile(file("work1", BOARD_FILE), "手写的内容\n");
      const copy = file("work1", "POLYDESK_BOARD.edited-20260301T000000000Z.md");
      await writeFile(copy, "以前的手动修改\n");
      for (let round = 0; round < 2; round += 1) {
        await harness.restart();
        expect((await listed()).keptTaskFiles).toEqual([copy, file("work1", BOARD_FILE)]);
      }
      expect(await remaining("work1")).toEqual([BOARD_FILE]);
      await expect(readFile(file("work1", BOARD_FILE), "utf8")).resolves.toBe("手写的内容\n");
      expect(warnings).toEqual([]);
      await Promise.all([copy, file("work1", BOARD_FILE)].map((target) => rm(target)));
      expect(await listed()).not.toHaveProperty("keptTaskFiles");
    });

    it("归属标记缺失或属于其他插件数据目录时不清理", async () => {
      await writeLegacy("work1");
      await rm(ownerPath());
      await harness.restart();
      await writeFile(ownerPath(), JSON.stringify({ registryId: "other" }));
      await harness.restart();
      expect(await remaining("work1")).toEqual([BOARD_FILE, SLOT_FILE]);
    });

    it("一处失败只写日志，写明项目与工作区，其余照常清理", async () => {
      await harness.seedDesk("work2");
      await writeLegacy("work1", "work2");
      faults.unlink = (target) => target === file("work1", BOARD_FILE);
      await expect(harness.restart()).resolves.toBeUndefined();
      expect([await remaining("work1"), await remaining("work2")]).toEqual([[BOARD_FILE], []]);
      expect(warnings).toEqual(["[polydesk] 清理项目「测试系统」的旧版任务文件失败：work1：POLYDESK_BOARD.md 未删除：EACCES"]);
    });
  });

  it("备份目录读不到时写日志，照常清理 rescue ref", async () => {
    await addRedundantRescue();
    await writeFile(path.join(harness.dataDir, "backups"), "不是目录");
    await expect(harness.restart()).resolves.toBeUndefined();
    await expect(rescueRefs()).resolves.toBe("");
    expect(warnings).toEqual([expect.stringMatching(/清理到期的备份失败：读取备份目录失败：ENOTDIR/)]);
  });

  it("某个池抛错时其他池照常清理", async () => {
    await addRedundantRescue();
    const broken = { ...harness.deps.registry.read().pools[0], id: "pool-broken", name: "坏掉的池" };
    vi.spyOn(harness.deps.registry, "read").mockReturnValue({
      ...harness.deps.registry.read(),
      pools: [{ ...broken, get repos(): never { throw new Error("模拟抛错"); } }, ...harness.deps.registry.read().pools],
    });
    await expect(runStartupCleanup(harness.deps)).resolves.toBeUndefined();
    await expect(rescueRefs()).resolves.toBe("");
    expect(warnings).toEqual([expect.stringMatching(/「坏掉的池」.*模拟抛错/)]);
  });

  it("某个仓读取失败时写明池名与仓名，其他仓照常清理", async () => {
    await addRedundantRescue();
    harness.onGit((args) => args[0] === "for-each-ref", async ({ cwd }) => (cwd === harness.fixture.mainRepo("backend") ? "fail" : undefined));
    await harness.restart();
    await expect(rescueRefs()).resolves.toBe("");
    expect(warnings).toEqual([expect.stringMatching(/「测试系统」.*backend：模拟失败/)]);
  });
});
