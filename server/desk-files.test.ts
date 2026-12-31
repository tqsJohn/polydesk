import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, readlink, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expandPoolRpc, type JobSnapshot, listPoolsRpc, type PoolSummary } from "../shared/rpc";
import { createHarness, type Harness } from "../test/support/harness";
import { copyIgnoredFile, detachStaleMount, overwriteTemplate, syncTemplate } from "./desk-files";
import type { Checked, MountState } from "./types";

type StaleMount = Extract<MountState, { kind: "missing" | "interrupted_add" }>;

const REPOS = ["backend", "frontend", "middleware"];
const FILE = "AGENTS.md";

let harness: Harness;
let pool: PoolSummary;

beforeEach(async () => {
  harness = await createHarness();
  await writeFile(path.join(harness.fixture.mainDesk, FILE), "主工作区\n");
  pool = await harness.registerPool({ syncFiles: [FILE] });
});
afterEach(() => harness.cleanup());

const desk = (...segments: string[]): string => path.join(harness.deskPath("work2"), ...segments);
const main = (...segments: string[]): string => path.join(harness.fixture.mainDesk, ...segments);
const read = (file: string): Promise<string> => readFile(file, "utf8");
const isWorktree = (action: string) => (args: readonly string[]): boolean => args[0] === "worktree" && args[1] === action;
const worktreeCalls = (action: string) => harness.gitCalls().filter(({ args }) => isWorktree(action)(args));
function valueOf<T>(checked: Checked<T>): T {
  if (!checked.ok) throw new Error(checked.message);
  return checked.value;
}

describe("根目录模板", () => {
  beforeEach(() => harness.seedDesk("work2"));

  const sync = (relativePath = FILE) =>
    syncTemplate({ mainDesk: main(), deskPath: desk(), repoNames: REPOS, relativePath });
  const forceSync = async (): Promise<JobSnapshot> => {
    const { jobId } = await harness.call(expandPoolRpc, { poolId: pool.id, startIndex: 2, endIndex: 2, forceOverwriteTemplates: true });
    return harness.waitJob(jobId ?? "");
  };

  it("目标不存在时复制，内容相同时为 same，主书桌没有时为 source_missing", async () => {
    await expect(sync()).resolves.toEqual({ kind: "copied" });
    await expect(read(desk(FILE))).resolves.toBe("主工作区\n");
    await expect(sync()).resolves.toEqual({ kind: "same" });
    await expect(sync("paseo.json")).resolves.toEqual({ kind: "source_missing" });
    await mkdir(main("docs"));
    await writeFile(main("docs", "guide.md"), "指南\n");
    await expect(sync("docs/guide.md")).resolves.toEqual({ kind: "copied" });
    await expect(read(desk("docs", "guide.md"))).resolves.toBe("指南\n");
  });

  it("T462 改过的 AGENTS.md 非强制时返回 different 且内容不变", async () => {
    await writeFile(desk(FILE), "我的改动\n");
    await expect(sync()).resolves.toEqual({ kind: "different" });
    await expect(read(desk(FILE))).resolves.toBe("我的改动\n");

    const { steps } = await harness.expand(2, 2);
    expect(steps).toContainEqual({ desk: "work2", status: "skipped", message: expect.stringContaining(`根目录文件 ${FILE} 与主工作区不同，未覆盖`) });
    await expect(read(desk(FILE))).resolves.toBe("我的改动\n");
  });

  it("T463 强制同步先备份再覆盖，pool.list 的 backups 中能看到", async () => {
    await writeFile(desk(FILE), "我的改动\n");
    const snapshot = await forceSync();
    expect(snapshot).toMatchObject({ status: "succeeded" });
    expect(snapshot.steps).toContainEqual({ desk: "work2", status: "done", message: `已备份并覆盖根目录文件 ${FILE}` });
    await expect(read(desk(FILE))).resolves.toBe("主工作区\n");
    const { backups } = await harness.call(listPoolsRpc, {});
    expect(backups).toEqual([{ poolId: pool.id, desk: "work2", path: expect.any(String), expiresAt: expect.any(String) }]);
    await expect(read(path.join(backups[0].path, FILE))).resolves.toBe("我的改动\n");
  });

  it("T463 备份失败时原文件不变且 step 为 failed", async () => {
    await writeFile(desk(FILE), "我的改动\n");
    await writeFile(path.join(harness.dataDir, "backups"), "占位");
    const { status, steps } = await forceSync();
    expect(status).toBe("failed");
    expect(steps).toContainEqual({ desk: "work2", status: "failed", message: expect.stringContaining(`备份失败，未覆盖 ${FILE}：`) });
    await expect(read(desk(FILE))).resolves.toBe("我的改动\n");
    expect(harness.deps.registry.read().pools[0].desks[1]).toMatchObject({ name: "work2", state: "ready" });
  });

  it("T463 目标是 symlink 时不覆盖", async () => {
    const outside = path.join(harness.fixture.root, "outside.md");
    await writeFile(outside, "工作区之外\n");
    await symlink(outside, desk(FILE));
    const { steps } = await forceSync();
    expect(steps).toContainEqual({ desk: "work2", status: "skipped", message: expect.stringContaining("是 symlink 或不是普通文件，未覆盖") });
    await expect(readlink(desk(FILE))).resolves.toBe(outside);
    await expect(read(outside)).resolves.toBe("工作区之外\n");
  });

  it("syncFiles 父目录经 symlink 指向子仓时拒绝", async () => {
    await mkdir(main("docs"));
    await writeFile(main("docs", "guide.md"), "指南\n");
    await symlink(desk("frontend"), desk("docs"));
    await expect(sync("docs/guide.md")).resolves.toEqual({ kind: "failed", message: expect.stringMatching(/指向仓库 frontend，拒绝同步$/) });
    expect(existsSync(desk("frontend", "guide.md"))).toBe(false);
  });

  it("主书桌的模板是 symlink 时不同步", async () => {
    await symlink(main("frontend", "README.md"), main("link.md"));
    await expect(sync("link.md")).resolves.toMatchObject({ kind: "skipped" });
    expect(existsSync(desk("link.md"))).toBe(false);
  });

  it("overwriteTemplate 失败时原文件不变，没有留下临时文件", async () => {
    await writeFile(desk("other.md"), "原文\n");
    await expect(overwriteTemplate({ mainDesk: main(), deskPath: desk(), relativePath: "other.md" })).resolves.toEqual({
      ok: false, message: expect.stringContaining("无法覆盖根目录文件 other.md"),
    });
    await expect(read(desk("other.md"))).resolves.toBe("原文\n");
    await mkdir(desk(FILE)); // 复制成功之后改名失败
    await expect(overwriteTemplate({ mainDesk: main(), deskPath: desk(), relativePath: FILE })).resolves.toMatchObject({ ok: false });
    expect((await readdir(desk())).sort()).toEqual([FILE, ...REPOS, "other.md"]);
  });
});

describe("子仓内的本地配置", () => {
  beforeEach(() => harness.seedDesk("work2"));

  const copy = (relativePath: string) =>
    copyIgnoredFile(harness.deps, { mainRepo: main("backend"), deskRepo: desk("backend"), relativePath });

  it("T460 源文件是指向子仓外的 symlink 时拒绝", async () => {
    const outside = path.join(harness.fixture.root, "secret");
    await writeFile(outside, "TOKEN=1\n");
    await symlink(outside, main("backend", ".env.local"));
    await expect(copy(".env.local")).resolves.toEqual({ kind: "failed", message: expect.stringContaining("源文件或目标目录在仓库之外，拒绝复制") });
    expect(existsSync(desk("backend", ".env.local"))).toBe(false);
  });

  it("T460 目标是悬空的 symlink 时视为已存在，不经它写到别处", async () => {
    await writeFile(main("backend", ".env.local"), "PORT=1\n");
    const outside = path.join(harness.fixture.root, "outside");
    await symlink(outside, desk("backend", ".env.local"));
    await expect(copy(".env.local")).resolves.toEqual({ kind: "exists" });
    expect(existsSync(outside)).toBe(false);
  });

  it("T460 建出缺少的父目录；主书桌没有的跳过，目录不拷贝", async () => {
    await mkdir(main("backend", "data", "conf"), { recursive: true });
    await writeFile(main("backend", "data", "conf", "app.yml"), "port: 1\n");
    await expect(copy("data/conf/app.yml")).resolves.toEqual({ kind: "copied" });
    await expect(read(desk("backend", "data", "conf", "app.yml"))).resolves.toBe("port: 1\n");
    await expect(copy("data/missing.yml")).resolves.toEqual({ kind: "skipped", message: "主工作区没有 backend/data/missing.yml" });
    await expect(copy("data")).resolves.toEqual({ kind: "failed", message: "backend/data：不是普通文件，拒绝复制" });
  });

  it("T460 无法确认是否被忽略时不拷贝", async () => {
    await writeFile(main("backend", ".env.local"), "PORT=1\n");
    harness.onGit((args) => args[0] === "check-ignore", async () => "fail");
    await expect(copy(".env.local")).resolves.toMatchObject({ kind: "failed" });
    expect(existsSync(desk("backend", ".env.local"))).toBe(false);
  });
});

describe("detachStaleMount", () => {
  const { mainRepo, deskRepo, away, quarantinePath } = {
    mainRepo: () => main("backend"),
    deskRepo: () => desk("backend"),
    away: () => path.join(harness.fixture.root, "away"),
    quarantinePath: () => path.join(harness.fixture.rootDir, ".polydesk-quarantine", "work2-backend-x"),
  };
  const adminFile = (name: string): string => path.join(mainRepo(), ".git", "worktrees", "backend", name);
  const isRegistered = async (): Promise<boolean> =>
    valueOf(await harness.deps.repo.listWorktrees(mainRepo())).some((entry) => entry.path === deskRepo());

  /** 书桌中放一个被忽略的文件，再把目录移走。 */
  async function moveAway(): Promise<void> {
    await writeFile(desk("backend", ".env.local"), "只此一份\n");
    await rename(deskRepo(), away());
  }
  async function classify(): Promise<StaleMount> {
    const mount = valueOf(await harness.deps.repo.classifyMount(deskRepo(), valueOf(await harness.deps.repo.listWorktrees(mainRepo()))));
    if (mount.kind !== "missing" && mount.kind !== "interrupted_add") throw new Error(`判定为 ${mount.kind}`);
    return mount;
  }
  const detach = (mount: StaleMount, beforeChange?: () => void) =>
    detachStaleMount(harness.deps, { mainRepo: mainRepo(), deskRepo: deskRepo(), mount, quarantinePath: quarantinePath(), beforeChange });
  async function expectUntouched(): Promise<void> {
    expect(worktreeCalls("remove")).toEqual([]);
    await expect(read(desk("backend", ".env.local"))).resolves.toBe("只此一份\n");
    await expect(isRegistered()).resolves.toBe(true);
  }

  beforeEach(() => harness.seedDesk("work2"));

  it("目录缺失的登记被移除，每次改动之前调用一次 beforeChange", async () => {
    await moveAway();
    const beforeChange = vi.fn();
    await expect(detach(await classify(), beforeChange)).resolves.toEqual({ ok: true, quarantined: null });
    expect(beforeChange).toHaveBeenCalledTimes(1);
    await expect(isRegistered()).resolves.toBe(false);
  });

  it("L260 判定之后登记中才出现 submodule 的仓：没有执行 worktree remove，没有改动", async () => {
    await moveAway();
    const mount = await classify();
    await mkdir(adminFile("modules/lib"), { recursive: true });
    const beforeChange = vi.fn();
    await expect(detach(mount, beforeChange)).resolves.toEqual({ ok: false, message: expect.stringContaining("未删除") });
    expect(beforeChange).not.toHaveBeenCalled();
    expect(worktreeCalls("remove")).toEqual([]);
    await expect(isRegistered()).resolves.toBe(true);
  });

  it("T465 被中断的挂载：残留目录改名进隔离区，再 unlock、remove", async () => {
    await writeFile(desk("backend", ".env.local"), "只此一份\n");
    await writeFile(adminFile("locked"), "initializing");
    const beforeChange = vi.fn();
    await expect(detach(await classify(), beforeChange)).resolves.toEqual({ ok: true, quarantined: quarantinePath() });
    expect(beforeChange).toHaveBeenCalledTimes(3);
    await expect(read(path.join(quarantinePath(), ".env.local"))).resolves.toBe("只此一份\n");
    await expect(isRegistered()).resolves.toBe(false);
  });

  it("T465 无法移入隔离区时不改动登记", async () => {
    await writeFile(adminFile("locked"), "initializing");
    await writeFile(path.join(harness.fixture.rootDir, ".polydesk-quarantine"), "占位");
    const beforeChange = vi.fn();
    await expect(detach(await classify(), beforeChange)).resolves.toEqual({ ok: false, message: expect.stringContaining("移到待清理目录") });
    expect(beforeChange).not.toHaveBeenCalled();
    expect(worktreeCalls("unlock")).toEqual([]);
    expect(existsSync(desk("backend", "README.md"))).toBe(true);
    await expect(classify()).resolves.toMatchObject({ kind: "interrupted_add", dirExists: true });
  });

  it("T465 移入隔离区之后 unlock 失败，说明中写明残留目录的位置", async () => {
    await writeFile(adminFile("locked"), "initializing");
    harness.onGit(isWorktree("unlock"), async () => "fail");
    const result = await detach(await classify());
    expect(result).toEqual({ ok: false, message: expect.stringContaining("模拟失败") });
    expect(result).toEqual({ ok: false, message: expect.stringContaining(quarantinePath()) });
    expect(worktreeCalls("remove")).toEqual([]);
  });

  it("T465 interrupted_add 且登记中的 HEAD 为全 0：unlock 与 remove 都成功，登记已清除", async () => {
    await moveAway();
    await writeFile(adminFile("locked"), "initializing");
    await writeFile(adminFile("HEAD"), `${"0".repeat(40)}\n`);
    const mount = await classify();
    expect(mount).toEqual({ kind: "interrupted_add", registeredHead: null, dirExists: false });
    await expect(detach(mount)).resolves.toEqual({ ok: true, quarantined: null });
    await expect(isRegistered()).resolves.toBe(false);
  });

  it("T465 interrupted_add 且目录缺失，unlock 之后目录又出现：没有执行 worktree remove，其中被忽略的文件仍在", async () => {
    await moveAway();
    await writeFile(adminFile("locked"), "initializing");
    harness.onGit(isWorktree("unlock"), () => rename(away(), deskRepo()));
    await expect(detach(await classify())).resolves.toEqual({ ok: false, message: expect.stringContaining("在检查之后又出现了，未删除") });
    await expectUntouched();
  });

  it("T466 判定为目录缺失之后目录又出现：detachStaleMount 返回 ok:false，目录、其中被忽略的文件与登记都在，beforeChange 没有被调用", async () => {
    await moveAway();
    const mount = await classify();
    await rename(away(), deskRepo());
    const beforeChange = vi.fn();
    await expect(detach(mount, beforeChange)).resolves.toEqual({ ok: false, message: expect.stringContaining("在检查之后又出现了，未删除") });
    expect(beforeChange).not.toHaveBeenCalled();
    await expectUntouched();
  });

  it("T466 等主仓锁期间目录被移回：没有执行 worktree remove，其中被忽略的文件与登记都在，beforeChange 没有被调用", async () => {
    await moveAway();
    const mount = await classify();
    const release = await harness.holdGit({ mainRepo: mainRepo() });
    const beforeChange = vi.fn();
    const detached = detach(mount, beforeChange);
    await harness.waitGitIdle();
    await rename(away(), deskRepo());
    await release();
    await expect(detached).resolves.toMatchObject({ ok: false });
    expect(beforeChange).not.toHaveBeenCalled();
    await expectUntouched();
  });

  it("T466 等名额期间登记被用户锁定：不移除，beforeChange 没有被调用", async () => {
    await moveAway();
    const mount = await classify();
    const release = await harness.holdGit({ slots: 3 });
    const beforeChange = vi.fn();
    const detached = detach(mount, beforeChange);
    await harness.waitGitIdle();
    await writeFile(adminFile("locked"), "用户锁定");
    await release();
    await expect(detached).resolves.toEqual({ ok: false, message: expect.stringContaining("的 worktree 记录在检查之后有变化，未删除") });
    expect(beforeChange).not.toHaveBeenCalled();
    expect(worktreeCalls("remove")).toEqual([]);
    await expect(isRegistered()).resolves.toBe(true);
  });

  it("T466 重新读取登记失败时不移除，写明原因", async () => {
    await moveAway();
    const mount = await classify();
    const release = await harness.holdGit({ slots: 3 });
    const detached = detach(mount);
    await harness.waitGitIdle();
    harness.onGit(isWorktree("list"), async () => "fail");
    await release();
    await expect(detached).resolves.toEqual({ ok: false, message: expect.stringMatching(/无法重新检查.*未删除：模拟失败/) });
    expect(worktreeCalls("remove")).toEqual([]);
  });
});
