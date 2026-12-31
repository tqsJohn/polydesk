import { rename, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../test/support/harness";
import { deskHealth, readDeskMounts, repoStates } from "./health";
import type { Checked, DeskLockHolder, DeskOperation, DeskRecord, MountState } from "./types";

const ok = (value: MountState): Checked<MountState> => ({ ok: true, value });
const READY = ok({ kind: "ready" });
const LOST = ok({ kind: "missing", registered: true, registeredHead: "a".repeat(40) });
const UNMOUNTED = ok({ kind: "missing", registered: false, registeredHead: null });
const INTERRUPTED = ok({ kind: "interrupted_add", registeredHead: null, dirExists: true });
const UNSUPPORTED = ok({ kind: "unsupported", message: "worktree 已被锁定" });
const FAILED: Checked<MountState> = { ok: false, message: "git worktree 超时" };

function health(state: DeskRecord["state"], mounts: Array<Checked<MountState>>, holder: DeskLockHolder | null = null) {
  const names = ["frontend", "backend", "middleware"];
  return deskHealth({ desk: { index: 2, name: "work2", state }, holder, mounts: mounts.map((mount, index) => ({ repo: names[index], state: mount })) });
}

describe("deskHealth", () => {
  it("全部就绪为 ok，不带 healthDetail", () => {
    expect(health("ready", [READY, READY])).toEqual({ health: "ok" });
  });

  it.each<[DeskOperation, string]>([
    ["expand", "新建工作区"], ["fetch-all", "获取远端更新"], ["start-task", "新建分支"], ["reset", "重置"],
    ["remove", "删除"], ["register-workspaces", "恢复工作区"], ["unregister", "移除项目"],
  ])("%s 占用时为 busy，写明正在执行：%s", (operation, name) => {
    expect(health("ready", [READY], { operation, signature: "" })).toEqual({ health: "busy", healthDetail: `正在执行：${name}` });
  });

  it("state 为 removing 时为 remove_unfinished", () => {
    expect(health("removing", [READY])).toEqual({ health: "remove_unfinished", healthDetail: "删除未完成，请继续删除" });
  });

  it("登记仍在而目录不存在时为 dir_missing，列出丢失的仓", () => {
    expect(health("ready", [LOST, READY, LOST])).toEqual({ health: "dir_missing", healthDetail: "目录缺失：frontend、middleware" });
  });

  it.each<[string, Checked<MountState>, string]>([
    ["既无登记也无目录", UNMOUNTED, "backend：尚未创建"],
    ["创建中断", INTERRUPTED, "backend：创建中断"],
    ["其余组合", UNSUPPORTED, "backend：worktree 已被锁定"],
  ])("%s 时为 incomplete，写明原因", (_title, mount, healthDetail) => {
    expect(health("ready", [READY, mount])).toEqual({ health: "incomplete", healthDetail });
  });

  it("只有检查失败时为 ok：没有查到不等于残缺；另有残缺的仓或还没有建好时，与其他原因一起列出", () => {
    expect(health("ready", [READY, FAILED])).toEqual({ health: "ok" });
    expect(health("ready", [UNMOUNTED, FAILED])).toEqual({ health: "incomplete", healthDetail: "frontend：尚未创建；backend：检查失败：git worktree 超时" });
    expect(health("creating", [READY, FAILED])).toEqual({ health: "incomplete", healthDetail: "backend：检查失败：git worktree 超时" });
  });

  it("state 为 creating 时为 incomplete，子仓全部就绪也一样", () => {
    expect(health("creating", [READY])).toEqual({ health: "incomplete", healthDetail: "创建尚未完成" });
    expect(health("creating", [LOST, UNMOUNTED])).toEqual({ health: "incomplete", healthDetail: "frontend：目录缺失；backend：尚未创建" });
  });

  it("同时成立时依次取 busy、remove_unfinished、dir_missing、incomplete", () => {
    expect(health("removing", [LOST, FAILED], { operation: "remove", signature: "remove" }).health).toBe("busy");
    expect(health("removing", [LOST, FAILED]).health).toBe("remove_unfinished");
    expect(health("ready", [FAILED, LOST]).health).toBe("dir_missing");
    expect(health("ready", [FAILED, UNSUPPORTED]).health).toBe("incomplete");
  });
});

describe("repoStates", () => {
  it.each<[string, Checked<MountState>, object]>([
    ["就绪", READY, { state: "ready" }],
    ["既无登记也无目录", UNMOUNTED, { state: "missing" }],
    ["登记仍在而目录不存在", LOST, { state: "lost" }],
    ["创建中断", INTERRUPTED, { state: "interrupted" }],
    ["其余组合，带原因", UNSUPPORTED, { state: "unsupported", message: "worktree 已被锁定" }],
    ["检查失败，带原因", FAILED, { state: "check_failed", message: "git worktree 超时" }],
  ])("%s", (_title, state, expected) => {
    expect(repoStates([{ repo: "backend", state }])).toStrictEqual([{ repo: "backend", ...expected }]);
  });
});

describe("readDeskMounts", () => {
  let harness: Harness;
  beforeEach(async () => {
    harness = await createHarness();
    await harness.registerPool();
    await harness.seedDesk("work2");
    await harness.seedDesk("work3");
  });
  afterEach(() => harness.cleanup());

  /** 各书桌检查失败的仓与原因。 */
  async function readFailures(deadline = Date.now() + 18_000): Promise<Record<string, string[]>> {
    const [pool] = harness.deps.registry.read().pools;
    const mounts = await readDeskMounts(harness.deps, pool, pool.desks, deadline);
    return Object.fromEntries([...mounts].map(([name, repos]) => [name, repos.flatMap(({ repo, state }) => (state.ok ? [] : [`${repo}：${state.message}`]))]));
  }

  async function readHealth(deadline = Date.now() + 18_000): Promise<Record<string, { health: string; healthDetail?: string }>> {
    const [pool] = harness.deps.registry.read().pools;
    const mounts = await readDeskMounts(harness.deps, pool, pool.desks, deadline);
    return Object.fromEntries(pool.desks.map((desk) => [desk.name, deskHealth({ desk, holder: null, mounts: mounts.get(desk.name) ?? [] })]));
  }

  it("每个主仓只列一次登记，结果供全部书桌使用", async () => {
    const before = harness.gitCalls().length;
    await expect(readHealth()).resolves.toEqual({ work1: { health: "ok" }, work2: { health: "ok" }, work3: { health: "ok" } });
    const listed = harness.gitCalls().slice(before).filter(({ args }) => args[0] === "worktree").map(({ cwd }) => cwd);
    expect(listed.sort()).toEqual(["backend", "frontend", "middleware"].map(harness.fixture.mainRepo));
  });

  it("目录丢失只影响该书桌；主书桌子仓损坏时主书桌与使用它的书桌都是检查失败", async () => {
    await rm(path.join(harness.deskPath("work2"), "backend"), { recursive: true });
    await expect(readHealth()).resolves.toMatchObject({
      work1: { health: "ok" }, work2: { health: "dir_missing", healthDetail: "目录缺失：backend" }, work3: { health: "ok" },
    });
    const gitDir = path.join(harness.fixture.mainRepo("middleware"), ".git");
    await rename(gitDir, `${gitDir}.moved`);
    const broken = await readFailures();
    expect(broken.work1).toEqual([expect.stringMatching(/^middleware：.*不是完整的 Git 仓库/)]);
    expect(broken.work3).toEqual([expect.stringMatching(/^middleware：/)]);
  });

  it("K-02 主仓查询失败时全部分身书桌为检查失败，不算残缺", async () => {
    harness.onGit((args) => args[0] === "worktree" && args[1] === "list", async ({ cwd }) => (cwd === harness.fixture.mainRepo("frontend") ? "fail" : undefined));
    await expect(readFailures()).resolves.toEqual({ work1: [], work2: ["frontend：模拟失败"], work3: ["frontend：模拟失败"] });
    await expect(readHealth()).resolves.toEqual({ work1: { health: "ok" }, work2: { health: "ok" }, work3: { health: "ok" } });
  });

  it("超出 deadline 时为检查失败；deadline 为无穷大时不限时", async () => {
    const expired = await readFailures(Date.now() - 1);
    expect(expired.work2).toHaveLength(3);
    expect(Object.values(expired).flat().join()).not.toContain("不是完整的 Git 仓库");
    await expect(readHealth(Number.POSITIVE_INFINITY)).resolves.toMatchObject({ work1: { health: "ok" }, work2: { health: "ok" }, work3: { health: "ok" } });
  });
});
