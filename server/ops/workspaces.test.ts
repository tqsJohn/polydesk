import { rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RpcOutput } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerPoolRpc, registerWorkspacesRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../../test/support/harness";
import { deskKey } from "../locks";
import type { DeskRecord } from "../types";
import { reopenDirectory } from "./workspaces";

type Output = RpcOutput<typeof registerWorkspacesRpc>;

let harness: Harness;
let poolId: string;
beforeEach(async () => {
  harness = await createHarness();
  ({ id: poolId } = await harness.registerPool());
});
afterEach(async () => {
  vi.useRealTimers();
  await harness.cleanup();
});

const register = (): Promise<Output> => harness.call(registerWorkspacesRpc, { poolId });
const resultOf = (output: Output, desk: string): Output["results"][number] | undefined => output.results.find((result) => result.desk === desk);
/** 只取一张书桌的结果；主书桌也会一并注册，与多数用例无关。 */
const registerDesk = async (desk: string): Promise<Output["results"][number] | undefined> => resultOf(await register(), desk);

const record = (name: string): DeskRecord | undefined => harness.deps.registry.read().pools[0].desks.find((desk) => desk.name === name);
const patch = (name: string, fields: Partial<DeskRecord>): Promise<void> =>
  harness.deps.registry.mutate((draft) => {
    Object.assign(draft.pools[0].desks.find((desk) => desk.name === name) ?? {}, fields);
  });
/** open 与 create 收到的目录，按调用顺序。 */
const opened = (): unknown[] => harness.paseo.calls.filter(({ method }) => method === "workspaces.open").map(({ args }) => args[0]);
/** 不含为建立项目而登记的总目录，那一次是后台的。 */
const created = (): unknown[] =>
  harness.paseo.calls
    .filter(({ method }) => method === "workspaces.create")
    .map(({ args }) => args[0] as { source: { path: string }; background?: boolean })
    .filter(({ background }) => !background)
    .map(({ source }) => source.path);
const archive = async (...workspaceIds: string[]): Promise<void> => {
  for (const id of workspaceIds) await harness.paseo.api.workspaces.archive(id, {});
};
const activeIds = async (): Promise<string[]> => (await harness.paseo.api.workspaces.list({ includeBackground: true })).entries.map(({ id }) => id);

/** 已注册 Workspace 的 work2。 */
async function seedRegistered(): Promise<{ workspaceId: string; deskPath: string }> {
  await harness.seedDesk("work2");
  const workspaceId = (await registerDesk("work2"))?.workspaceId;
  if (workspaceId === undefined) throw new Error("work2 没有项目已添加");
  harness.paseo.calls.length = 0;
  return { workspaceId, deskPath: harness.deskPath("work2") };
}

/** 把下一次 open 挡住：entered 在 open 已经收到时完成，release 之后才执行。 */
function holdOpen(): { entered: Promise<void>; release(): void } {
  const { workspaces } = harness.paseo.api;
  const { open } = workspaces;
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    workspaces.open = async (...args) => {
      resolve();
      await released;
      return open(...args);
    };
  });
  return { entered, release: () => release() };
}

describe("注册", () => {
  it("主书桌与分身书桌各注册一个，写入 registry，再次调用为 existing", async () => {
    await harness.seedDesk("work2");
    const first = await register();
    expect(first).toEqual({
      results: ["work1", "work2"].map((desk) => ({ desk, status: "registered", workspaceId: record(desk)?.paseoWorkspaceId })),
    });
    // 后登记的在 Paseo 侧栏中排在前面
    expect(created()).toEqual([harness.deskPath("work2"), harness.deskPath("work1")]);
    expect(record("work2")?.paseoWorkspaceId).toEqual(expect.any(String));
    await expect(register()).resolves.toEqual({ results: first.results.map((result) => ({ ...result, status: "existing" })) });
    expect(created()).toHaveLength(2);
    expect(opened()).toEqual([]);
  });

  it("已有多个 Workspace 时优先复用不是后台的，只剩后台的也复用", async () => {
    await harness.seedDesk("work2");
    const background = harness.paseo.addWorkspace(harness.deskPath("work2"), { background: true });
    const visible = harness.paseo.addWorkspace(harness.deskPath("work2"));
    const hidden = harness.paseo.addWorkspace(harness.deskPath("work1"), { background: true });
    const output = await register();
    expect(resultOf(output, "work2")).toEqual({ desk: "work2", status: "existing", workspaceId: visible });
    expect(visible).not.toBe(background);
    expect(resultOf(output, "work1")).toEqual({ desk: "work1", status: "existing", workspaceId: hidden });
    expect(created()).toEqual([]);
  });

  it("T481 creating 书桌跳过", async () => {
    await harness.seedDesk("work2", "creating");
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "skipped", message: "工作区不完整，请补全后再添加到 Paseo" });
    expect(created()).toEqual([harness.deskPath("work1")]);
    expect(record("work2")).not.toHaveProperty("paseoWorkspaceId");
  });

  it("T481 没有 paseoWorkspaceId 的 removing 书桌不会新建 Workspace", async () => {
    await harness.seedDesk("work2", "removing");
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "skipped", message: "删除未完成，且未添加到 Paseo" });
    expect([...created(), ...opened()]).toEqual([harness.deskPath("work1")]);
    expect(record("work2")).not.toHaveProperty("paseoWorkspaceId");
  });

  it("T481 desk-1 不匹配 desk-10 的 Workspace", async () => {
    await harness.seedDesk("desk-1");
    await harness.seedDesk("desk-10");
    const other = harness.paseo.addWorkspace(harness.deskPath("desk-10"));
    const child = harness.paseo.addWorkspace(path.join(harness.deskPath("desk-1"), "frontend"));
    const output = await register();
    expect(resultOf(output, "desk-10")).toEqual({ desk: "desk-10", status: "existing", workspaceId: other });
    const own = resultOf(output, "desk-1");
    expect(own).toMatchObject({ status: "registered", workspaceId: record("desk-1")?.paseoWorkspaceId });
    expect([other, child]).not.toContain(own?.workspaceId);
  });

  it("书桌目录不存在时跳过，不新建", async () => {
    await harness.seedDesk("work2");
    await rename(harness.deskPath("work2"), path.join(harness.fixture.root, "moved"));
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "skipped", message: "工作区目录不存在" });
    expect(created()).toEqual([harness.deskPath("work1")]);
  });

  it("写入 registry 失败时为 error，下次按路径找回同一个 Workspace", async () => {
    harness.failRegistryWrite(1);
    await expect(registerDesk("work1")).resolves.toEqual({
      desk: "work1", status: "error", message: "工作区已打开，但保存插件数据失败：模拟 registry 写入失败",
    });
    const [workspaceId] = await activeIds();
    await expect(registerDesk("work1")).resolves.toEqual({ desk: "work1", status: "existing", workspaceId });
    expect(created()).toHaveLength(1);
  });

  it("create 失败时只有该书桌为 error，message 为 Paseo 的说明", async () => {
    await register();
    await harness.seedDesk("work2");
    await harness.seedDesk("work3");
    harness.paseo.fail("workspaces.create", new Error("daemon 出错"));
    const output = await register();
    expect(resultOf(output, "work3")).toEqual({ desk: "work3", status: "error", message: "daemon 出错" });
    expect(resultOf(output, "work2")).toMatchObject({ status: "registered" });
  });
});

describe("恢复已归档的 Workspace", () => {
  it.each(["ready", "removing"] as const)("T481 %s 书桌的 Workspace 被归档后恢复为同一 ID", async (state) => {
    const { workspaceId, deskPath } = await seedRegistered();
    await patch("work2", { state });
    await archive(workspaceId);
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "restored", workspaceId });
    expect(harness.paseo.archived(workspaceId)).toBe(false);
    expect(opened()).toEqual([deskPath]);
    expect(created()).toEqual([]);
    expect(record("work2")).toMatchObject({ state, paseoWorkspaceId: workspaceId });
  });

  it("open 失败时为 error，不带 workspaceId，也不改用 create", async () => {
    const { workspaceId } = await seedRegistered();
    await archive(workspaceId);
    harness.paseo.fail("workspaces.open", new Error("daemon 出错"));
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "error", message: "daemon 出错" });
    expect(created()).toEqual([]);
    expect(record("work2")?.paseoWorkspaceId).toBe(workspaceId);
  });

  it("T482 archivedDirs 中的书桌根目录与子目录都恢复，paseo.calls 中没有 create", async () => {
    const { workspaceId, deskPath } = await seedRegistered();
    const childPath = path.join(deskPath, "frontend");
    const child = harness.paseo.addWorkspace(childPath);
    const count = (await activeIds()).length;
    await archive(workspaceId, child);
    await patch("work2", { archivedDirs: [deskPath, childPath] });
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "restored", workspaceId });
    expect(opened()).toEqual([deskPath, childPath]);
    expect(created()).toEqual([]);
    const ids = await activeIds();
    expect(ids).toEqual(expect.arrayContaining([workspaceId, child]));
    expect(ids).toHaveLength(count);
    expect(record("work2")).not.toHaveProperty("archivedDirs");
  });

  it("T482 清单中只有子目录时，书桌根目录另行处理", async () => {
    const { workspaceId, deskPath } = await seedRegistered();
    const childPath = path.join(deskPath, "frontend");
    const child = harness.paseo.addWorkspace(childPath);
    await archive(workspaceId, child);
    await patch("work2", { archivedDirs: [childPath] });
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "restored", workspaceId });
    expect(opened()).toEqual([childPath, deskPath]);
    expect(record("work2")?.paseoWorkspaceId).toBe(workspaceId);
  });

  it("T482 目录已不存在的从清单移除，open 失败的保留并在下次成功", async () => {
    const { workspaceId, deskPath } = await seedRegistered();
    const childPath = path.join(deskPath, "frontend");
    const child = harness.paseo.addWorkspace(childPath);
    await archive(workspaceId, child);
    await patch("work2", { archivedDirs: [childPath, path.join(deskPath, "gone")] });
    harness.paseo.fail("workspaces.open", new Error("daemon 出错"));
    // 根目录随后恢复成功，仍可跳转
    await expect(registerDesk("work2")).resolves.toEqual({
      desk: "work2", status: "error", workspaceId, message: `${childPath} 未恢复：daemon 出错`,
    });
    expect(record("work2")?.archivedDirs).toEqual([childPath]);
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "restored", workspaceId });
    expect(harness.paseo.archived(child)).toBe(false);
    expect(record("work2")).not.toHaveProperty("archivedDirs");
    expect(created()).toEqual([]);
  });

  it("T482 根目录恢复失败时不带 workspaceId，也不为它新建", async () => {
    await harness.seedDesk("work2");
    const deskPath = harness.deskPath("work2");
    await archive(harness.paseo.addWorkspace(deskPath));
    await patch("work2", { archivedDirs: [deskPath] });
    harness.paseo.fail("workspaces.open", new Error("daemon 出错"));
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "error", message: `${deskPath} 未恢复：daemon 出错` });
    expect(created()).toEqual([harness.deskPath("work1")]);
    expect(record("work2")?.archivedDirs).toEqual([deskPath]);
  });

  it.each(["removing", "creating"] as const)("T482 state 为 %s 时同样先恢复 archivedDirs", async (state) => {
    await harness.seedDesk("work2", state);
    const deskPath = harness.deskPath("work2");
    const workspaceId = harness.paseo.addWorkspace(deskPath);
    await archive(workspaceId);
    await patch("work2", { archivedDirs: [deskPath] });
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "restored", workspaceId });
    expect(harness.paseo.archived(workspaceId)).toBe(false);
    expect(record("work2")).toEqual({ index: 2, name: "work2", state, paseoWorkspaceId: workspaceId });
  });

  it("T482 M1 同一目录有两个已归档 Workspace 时，open 返回的 ID 与登记不同，paseoWorkspaceId 随之更新", async () => {
    await harness.seedDesk("work2");
    const deskPath = harness.deskPath("work2");
    const earlier = harness.paseo.addWorkspace(deskPath);
    const registered = harness.paseo.addWorkspace(deskPath);
    await patch("work2", { paseoWorkspaceId: registered, archivedDirs: [deskPath] });
    await archive(earlier, registered);
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "restored", workspaceId: earlier });
    expect(earlier).not.toBe(registered);
    expect(record("work2")?.paseoWorkspaceId).toBe(earlier);
  });
});

describe("reopenDirectory", () => {
  const reopen = (directory: string): ReturnType<typeof reopenDirectory> =>
    reopenDirectory(harness.deps, harness.paseo.api, { poolId, deskName: "work2", deskPath: harness.deskPath("work2"), directory });

  it("目录不存在时不调用 open", async () => {
    await harness.seedDesk("work2");
    const gone = path.join(harness.deskPath("work2"), "gone");
    await expect(reopen(gone)).resolves.toEqual({ ok: false, message: `目录不存在：${gone}` });
    expect(opened()).toEqual([]);
  });

  it("M1 子目录的 Workspace 不改动书桌登记的 ID", async () => {
    const { workspaceId, deskPath } = await seedRegistered();
    const childPath = path.join(deskPath, "frontend");
    const child = harness.paseo.addWorkspace(childPath);
    await archive(child);
    await expect(reopen(childPath)).resolves.toEqual({ ok: true, value: { workspaceId: child } });
    expect(record("work2")?.paseoWorkspaceId).toBe(workspaceId);
  });

  it("M1 写入 registry 失败时说明 Workspace 已恢复，重试后登记更新", async () => {
    await harness.seedDesk("work2");
    const deskPath = harness.deskPath("work2");
    const workspaceId = harness.paseo.addWorkspace(deskPath);
    await archive(workspaceId);
    harness.failRegistryWrite(1);
    await expect(reopen(deskPath)).resolves.toEqual({
      ok: false, message: "工作区已恢复，但保存插件数据失败：模拟 registry 写入失败",
    });
    await expect(reopen(deskPath)).resolves.toEqual({ ok: true, value: { workspaceId } });
    expect(record("work2")?.paseoWorkspaceId).toBe(workspaceId);
  });

  it("M2 目录原样传给 open，不改写", async () => {
    await harness.seedDesk("work2");
    const deskPath = harness.deskPath("work2");
    const link = path.join(harness.fixture.root, "link");
    await symlink(deskPath, link);
    const workspaceId = harness.paseo.addWorkspace(link);
    await archive(workspaceId);
    await expect(reopen(link)).resolves.toEqual({ ok: true, value: { workspaceId } });
    expect(opened()).toEqual([link]);
    expect(record("work2")?.paseoWorkspaceId).toBe(workspaceId);
  });
});

describe("归到同一个 Paseo 项目", () => {
  const idOf = (name: string): string => {
    const id = record(name)?.paseoWorkspaceId;
    if (id === undefined) throw new Error(`${name} 没有添加到 Paseo`);
    return id;
  };
  const projectOf = (name: string): string => harness.paseo.projectOf(idOf(name));
  const rootProject = async (): Promise<string | undefined> =>
    (await harness.paseo.api.projects.list()).projects.find(({ projectRootPath }) => projectRootPath === harness.fixture.rootDir)?.projectId;

  it("全部书桌同组，以总目录为根；为建组登记的后台 Workspace 已归档", async () => {
    await harness.seedDesk("work3"); // 重新创建的书桌在记录中排在后面，仍按编号登记
    await harness.seedDesk("work2");
    await register();
    expect(created()).toEqual(["work3", "work2", "work1"].map(harness.deskPath));
    const project = await rootProject();
    expect(project).toEqual(expect.any(String));
    expect(["work1", "work2", "work3"].map(projectOf)).toEqual([project, project, project]);
    expect(record("work2")?.paseoProjectId).toBe(project);
    expect((await activeIds()).sort()).toEqual(["work1", "work2", "work3"].map(idOf).sort());
  });

  it("以后新建的、删除后重新创建的仍在同一组", async () => {
    await harness.seedDesk("work2");
    await register();
    const project = projectOf("work2");
    await archive(idOf("work2"));
    await harness.deps.registry.mutate((draft) => {
      draft.pools[0].desks = draft.pools[0].desks.filter(({ name }) => name !== "work2");
    });
    await rm(harness.deskPath("work2"), { recursive: true });
    for (const repo of ["frontend", "backend", "middleware"]) await harness.fixture.git(harness.fixture.mainRepo(repo), "worktree", "prune");
    await harness.seedDesk("work2");
    await harness.seedDesk("work3");
    await register();
    expect(["work2", "work3"].map(projectOf)).toEqual([project, project]);
  });

  it("主书桌已由用户添加到 Paseo 时，跟随它所在的项目", async () => {
    const main = harness.paseo.addWorkspace(harness.deskPath("work1"));
    await harness.seedDesk("work2");
    await register();
    expect(idOf("work1")).toBe(main);
    expect(projectOf("work2")).toBe(harness.paseo.projectOf(main));
    await expect(rootProject()).resolves.toBeUndefined();
  });

  it("归组之前登记的不移动，恢复时也不改变所在的项目", async () => {
    await harness.seedDesk("work2");
    const old = harness.paseo.addWorkspace(harness.deskPath("work2"));
    await patch("work2", { paseoWorkspaceId: old });
    const project = harness.paseo.projectOf(old);
    await register();
    await archive(old);
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "restored", workspaceId: old });
    expect(projectOf("work2")).toBe(project);
    expect(record("work2")).not.toHaveProperty("paseoProjectId");
  });

  it("整组被移除后重新建组，全部书桌仍在同一组", async () => {
    await harness.seedDesk("work2");
    await harness.seedDesk("work3");
    await register();
    const removed = projectOf("work1");
    harness.paseo.removeProject(removed);
    const output = await register();
    expect(output.results.map(({ status }) => status)).toEqual(["restored", "restored", "restored"]);
    expect(new Set(["work1", "work2", "work3"].map(projectOf)).size).toBe(1);
    expect(projectOf("work1")).not.toBe(removed);
    expect(record("work2")?.paseoProjectId).toBe(projectOf("work2"));
    expect(opened()).toEqual([]);

    // 此时同一目录有两条归档，最早的一条属于已移除的项目
    await archive(idOf("work2"));
    await register();
    expect(projectOf("work2")).toBe(projectOf("work1"));
    expect(await activeIds()).toHaveLength(3);
  });

  it("主书桌由用户添加的整组被移除后，其他书桌跟随恢复后的主书桌", async () => {
    harness.paseo.addWorkspace(harness.deskPath("work1"));
    await harness.seedDesk("work2");
    await harness.seedDesk("work3");
    await register();
    harness.paseo.removeProject(projectOf("work1"));
    await register();
    expect(new Set(["work1", "work2", "work3"].map(projectOf)).size).toBe(1);
  });

  /** work2 在归组之前登记过一次，那一条更早，open 会取回它。 */
  async function seedOlder(): Promise<{ older: string; current: string }> {
    await harness.seedDesk("work2");
    const older = harness.paseo.addWorkspace(harness.deskPath("work2"));
    await archive(older);
    await register();
    const current = idOf("work2");
    await archive(current);
    return { older, current };
  }

  it("open 取回归组之前的旧记录时重新归档它，在原来的组中新建", async () => {
    const { older, current } = await seedOlder();
    await expect(registerDesk("work2")).resolves.toMatchObject({ status: "restored" });
    expect([older, current].map(harness.paseo.archived)).toEqual([true, true]);
    expect(projectOf("work2")).toBe(projectOf("work1"));
  });

  it("取回的旧记录归档失败时继续使用它，不再新建", async () => {
    const { older } = await seedOlder();
    harness.paseo.blockArchive(older);
    const before = created().length;
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "restored", workspaceId: older });
    expect(created()).toHaveLength(before);
  });

  it("用户已自行打开该目录时直接使用，不归档也不新建", async () => {
    await harness.seedDesk("work2");
    await register();
    await archive(idOf("work2"));
    const own = harness.paseo.addWorkspace(harness.deskPath("work2"));
    const before = created().length;
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "restored", workspaceId: own });
    expect(harness.paseo.archived(own)).toBe(false);
    expect(created()).toHaveLength(before);
  });

  it("查询项目失败时为 error，不新建也不恢复，下次成功", async () => {
    await harness.seedDesk("work2");
    await register();
    const workspaceId = idOf("work2");
    await archive(workspaceId);
    const before = created().length;
    harness.paseo.fail("projects.list", new Error("连接已断开"));
    await expect(registerDesk("work2")).resolves.toEqual({
      desk: "work2", status: "error", message: "查询 Paseo 失败（项目）：连接已断开",
    });
    expect([opened().length, created().length]).toEqual([0, before]);
    await expect(registerDesk("work2")).resolves.toEqual({ desk: "work2", status: "restored", workspaceId });
  });
});

describe("路径经过 symlink 与并发", () => {
  it("T483 rootDir 经 symlink 注册、Paseo 记录真实路径时复用已有 Workspace", async () => {
    const link = path.join(harness.fixture.root, "pool-link");
    await symlink(harness.fixture.rootDir, link);
    const workspaceId = harness.paseo.addWorkspace(harness.deskPath("work1"));
    // 同一总目录不能注册两次，先去掉原来的记录
    await harness.deps.registry.mutate((draft) => {
      draft.pools = [];
    });
    const { pool } = await harness.call(registerPoolRpc, { name: "经 symlink", rootDir: link });
    expect(pool?.rootDir).toBe(link);
    await expect(harness.call(registerWorkspacesRpc, { poolId: pool?.id })).resolves.toEqual({
      results: [{ desk: "work1", status: "existing", workspaceId }],
    });
    expect(created()).toEqual([]);
    expect(record("work1")?.paseoWorkspaceId).toBe(workspaceId);
  });

  it("T483 rootDir 为真实路径、Paseo 记录经 symlink 时同样复用", async () => {
    const link = path.join(harness.fixture.root, "pool-link");
    await symlink(harness.fixture.rootDir, link);
    const workspaceId = harness.paseo.addWorkspace(path.join(link, "work1"));
    await expect(register()).resolves.toEqual({ results: [{ desk: "work1", status: "existing", workspaceId }] });
    expect(created()).toEqual([]);
  });

  it("T483 并发调用两次只创建一个 Workspace", async () => {
    const outputs = await Promise.all([register(), register()]);
    expect(created()).toEqual([harness.deskPath("work1")]);
    const workspaceId = record("work1")?.paseoWorkspaceId;
    // 两次调用都先经过异步的守卫，哪一次先进入队列并不固定
    const results = outputs.flatMap((output) => output.results).sort((left, right) => left.status.localeCompare(right.status));
    expect(results).toEqual([
      { desk: "work1", status: "existing", workspaceId },
      { desk: "work1", status: "registered", workspaceId },
    ]);
  });

  it("T483 记录的目录是悬空 symlink 时视为不相等，不影响注册", async () => {
    const dangling = path.join(harness.fixture.root, "dangling");
    await symlink(path.join(harness.fixture.root, "nowhere"), dangling);
    harness.paseo.addWorkspace(dangling);
    await expect(registerDesk("work1")).resolves.toMatchObject({ status: "registered" });
    expect(created()).toEqual([harness.deskPath("work1")]);
  });
});

describe("书桌锁", () => {
  it("T487 书桌忙时 skipped 且 message 写明正在执行的操作，不恢复 archivedDirs", async () => {
    await harness.seedDesk("work2");
    const deskPath = harness.deskPath("work2");
    await patch("work2", { archivedDirs: [deskPath] });
    const lease = harness.deps.deskLocks.tryAcquire(deskKey(poolId, "work2"), { operation: "fetch-all", signature: "fetch-all" });
    lease?.setJobId("job-7");
    const output = await register();
    expect(resultOf(output, "work2")).toEqual({
      desk: "work2", status: "skipped", message: "工作区正在执行「获取远端更新」，结束后重试即可",
    });
    expect(resultOf(output, "work1")).toMatchObject({ status: "registered" });
    expect(opened()).toEqual([]);
    expect(record("work2")?.archivedDirs).toEqual([deskPath]);
    expect(harness.deps.deskLocks.holder(deskKey(poolId, "work2"))).toMatchObject({ operation: "fetch-all" });
  });

  it("T487 拆除正在归档时没有 jobId，message 不含 job", async () => {
    harness.deps.deskLocks.tryAcquire(deskKey(poolId, "work1"), { operation: "remove", signature: "remove" });
    await expect(registerDesk("work1")).resolves.toEqual({ desk: "work1", status: "skipped", message: "工作区正在执行「删除」，结束后重试即可" });
  });

  it("T487 M4 恢复期间书桌锁被 register-workspaces 持有且没有 jobId，结束后释放", async () => {
    const { workspaceId } = await seedRegistered();
    await archive(workspaceId);
    const held = holdOpen();
    const running = register();
    await held.entered;
    const holder = harness.deps.deskLocks.holder(deskKey(poolId, "work2"));
    expect(holder).toMatchObject({ operation: "register-workspaces" });
    expect(holder?.jobId).toBeUndefined();
    // 逐张持锁：已处理完的主书桌不受影响
    expect(harness.deps.deskLocks.holder(deskKey(poolId, "work1"))).toBeNull();
    held.release();
    expect(resultOf(await running, "work2")).toMatchObject({ status: "restored", workspaceId });
    expect(harness.deps.deskLocks.holder(deskKey(poolId, "work2"))).toBeNull();
  });

  it("T487 收到 job 结束快照后立即调用不会跳过该书桌", async () => {
    await harness.seedDesk("work2");
    const lease = harness.deps.deskLocks.tryAcquire(deskKey(poolId, "work2"), { operation: "expand", signature: "expand" });
    if (!lease) throw new Error("没有取到工作区锁");
    const jobId = harness.deps.jobs.start({ poolId: "pool", kind: "expand", steps: [], leases: [lease], run: async () => undefined });
    const output = await new Promise<Output>((resolve, reject) => {
      harness.deps.jobs.watch(jobId, ({ status }) => {
        if (status !== "running") register().then(resolve, reject);
      });
    });
    expect(resultOf(output, "work2")).toMatchObject({ status: "registered" });
  });
});

describe("拒绝与部分失败", () => {
  it("书桌池不存在时抛错", async () => {
    await expect(harness.call(registerWorkspacesRpc, { poolId: "pool-00000000" })).rejects.toThrow("项目不存在，可能已被删除，请刷新页面");
  });

  it("T490 归属标记缺失时返回 not_owner，不调用 Paseo", async () => {
    await rm(path.join(harness.fixture.rootDir, ".polydesk-owner.json"));
    await expect(register()).resolves.toEqual({ blockedReason: "not_owner", results: [] });
    expect(harness.paseo.calls).toEqual([]);
  });

  it("T491 registry.json 不可读时返回 registry_error，不调用 Paseo", async () => {
    await writeFile(path.join(harness.dataDir, "registry.json"), "{ broken");
    await harness.restart();
    await expect(register()).resolves.toEqual({ blockedReason: "registry_error", results: [] });
    expect(harness.paseo.calls).toEqual([]);
  });

  it("查询 Workspace 失败时，只恢复 archivedDirs 的书桌照常处理，其余为 error", async () => {
    const { workspaceId, deskPath } = await seedRegistered();
    await archive(workspaceId);
    await patch("work2", { archivedDirs: [deskPath] });
    harness.paseo.fail("workspaces.list", new Error("连接已断开"));
    await expect(register()).resolves.toEqual({
      results: [
        { desk: "work1", status: "error", message: "查询 Paseo 工作区失败：连接已断开" },
        { desk: "work2", status: "restored", workspaceId },
      ],
    });
  });

  it("超过时间预算后其余书桌返回 skipped，重试后完成", async () => {
    await harness.seedDesk("work2");
    const { workspaces } = harness.paseo.api;
    const { create } = workspaces;
    vi.useFakeTimers({ toFake: ["Date"] });
    workspaces.create = async (options) => {
      if (!options.background) vi.setSystemTime(Date.now() + 18_000);
      return create(options);
    };
    const output = await register();
    expect(output.results).toMatchObject([
      { desk: "work1", status: "skipped", message: "本次来不及处理，请重试" },
      { desk: "work2", status: "registered" },
    ]);
    await expect(registerDesk("work1")).resolves.toMatchObject({ status: "registered" });
  });
});
