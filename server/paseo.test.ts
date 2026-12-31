import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePaseo, type FakePaseo } from "../test/support/fake-paseo";
import {
  archiveWorkspace, createWorkspace, ensureProject, hasProject, listWorkspaces, openWorkspace, readDeskActivity,
} from "./paseo";
import type { Checked, DeskActivity } from "./types";

let root: string; // 真实路径
let fake: FakePaseo;
const at = (...parts: string[]): string => path.join(root, ...parts);

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-paseo-")));
  await mkdir(at("pool", "desk-1", "frontend"), { recursive: true });
  await mkdir(at("pool", "desk-10"));
  await mkdir(at("elsewhere"));
  await symlink(at("pool"), at("link"));
  fake = createFakePaseo();
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

const read = (desk = at("pool", "desk-1")): Promise<Checked<DeskActivity>> => readDeskActivity(fake.api, desk);
async function activity(desk?: string): Promise<DeskActivity> {
  const result = await read(desk);
  if (!result.ok) throw new Error(result.message);
  return result.value;
}
const agentIds = async (desk?: string): Promise<string[]> => (await activity(desk)).activeAgents.map(({ agentId }) => agentId);

const useFakeTimeouts = (): void => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
const afterDelay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("readDeskActivity：路径规则", () => {
  it("T483 rootDir 经 symlink 而 cwd 为真实路径", async () => {
    const workspace = fake.addWorkspace(at("pool", "desk-1"));
    const agent = fake.addAgent(at("pool", "desk-1", "frontend"), { status: "running" });
    const terminal = fake.addTerminal(at("pool", "desk-1"));
    const found = await activity(at("link", "desk-1"));
    expect(found.activeAgents.map(({ agentId }) => agentId)).toEqual([agent]);
    expect(found.terminals.map(({ id }) => id)).toEqual([terminal]);
    expect(found.workspaces).toEqual([
      { workspaceId: workspace, directory: at("pool", "desk-1"), relation: "equal", background: false },
    ]);
  });

  it("T483 rootDir 为真实路径而 cwd 经 symlink", async () => {
    const workspace = fake.addWorkspace(at("link", "desk-1", "frontend"), { background: true });
    const agent = fake.addAgent(at("link", "desk-1"), { status: "running" });
    const terminal = fake.addTerminal(at("link", "desk-1"));
    const found = await activity();
    expect(found.activeAgents).toEqual([{ agentId: agent, title: `Agent ${agent}`, cwd: at("link", "desk-1") }]);
    expect(found.terminals).toEqual([{ id: terminal, name: "Terminal", cwd: at("link", "desk-1") }]);
    // directory 是 Paseo 记录的原文，恢复时要原样传回
    expect(found.workspaces[0]).toEqual({
      workspaceId: workspace, directory: at("link", "desk-1", "frontend"), relation: "inside", background: true,
    });
  });

  it.each(["Agent", "Workspace", "终端"])("T483 cwd 是悬空 symlink 时 ok: false：%s", async (kind) => {
    const dangling = at("elsewhere", "dangling");
    await symlink(at("nowhere"), dangling);
    const add = {
      Agent: () => fake.addAgent(dangling, { status: "running" }),
      Workspace: () => fake.addWorkspace(dangling),
      终端: () => {
        // 终端的目录与它所属 Workspace 的目录不同，才能单独检查终端
        fake.addTerminal(at("elsewhere"));
        const list = fake.api.terminals.list;
        vi.spyOn(fake.api.terminals, "list").mockImplementation(async (options) => {
          const result = await list(options);
          return { ...result, entries: result.entries.map((entry) => ({ ...entry, cwd: dangling })) };
        });
      },
    }[kind];
    add?.();
    const result = await read();
    expect(result).toEqual({ ok: false, message: expect.stringContaining(`的目录：悬空的 symlink：${dangling}`) });
    expect(result).toEqual({ ok: false, message: expect.stringContaining(`无法解析${kind === "终端" ? kind : ` ${kind}`} `) });
  });

  it("T483 非活动 Agent 的 cwd 是悬空 symlink 时不影响结果", async () => {
    await symlink(at("nowhere"), at("elsewhere", "dangling"));
    fake.addAgent(at("elsewhere", "dangling"), { status: "idle" });
    expect(await agentIds()).toEqual([]);
  });

  it("T483 其他项目的目录已删除时不受影响", async () => {
    fake.addWorkspace(at("elsewhere", "gone"));
    fake.addAgent(at("elsewhere", "gone"), { status: "running" });
    fake.addTerminal(at("elsewhere", "gone"));
    expect(await activity()).toEqual({ activeAgents: [], terminals: [], services: [], workspaces: [] });
  });

  it("R416 desk-1 不匹配 desk-10", async () => {
    fake.addWorkspace(at("pool", "desk-10"), { services: ["dev"] });
    const agent = fake.addAgent(at("pool", "desk-10"), { status: "running" });
    fake.addTerminal(at("pool", "desk-10"));
    expect(await activity()).toEqual({ activeAgents: [], terminals: [], services: [], workspaces: [] });
    expect(await agentIds(at("pool", "desk-10"))).toEqual([agent]);
  });
});

describe("readDeskActivity：活动的范围", () => {
  it("R416 后台 Agent 与第 2 页的 Agent 都能检出", async () => {
    fake.pageSize = 1;
    const first = fake.addAgent(at("pool", "desk-1"), { status: "running" });
    const background = fake.addAgent(at("pool", "desk-1", "frontend"), { status: "running", background: true });
    fake.addAgent(at("elsewhere"), { status: "running" });
    expect(await agentIds()).toEqual([first, background]);
    const calls = fake.calls.filter(({ method }) => method === "agents.list");
    expect(calls).toHaveLength(3);
    // 默认按最近活动倒序，取两页之间开始运行的 Agent 会被漏掉（0.22.4 私有 daemon 实测）
    const sort = [{ key: "created_at", direction: "asc" }];
    for (const { args } of calls) expect(args[0]).toMatchObject({ includeBackground: true, sort, page: { limit: 200 } });
  });

  it("R416 后台 Workspace 与第 2 页的 Workspace 都能检出", async () => {
    fake.pageSize = 1;
    const ids = [fake.addWorkspace(at("pool", "desk-1")), fake.addWorkspace(at("pool", "desk-1"), { background: true })];
    expect((await activity()).workspaces.map(({ workspaceId }) => workspaceId)).toEqual(ids);
  });

  it("R416 待审批的 Agent 视为活动，空闲的不算", async () => {
    fake.addAgent(at("pool", "desk-1"), { status: "idle" });
    const waiting = fake.addAgent(at("pool", "desk-1"), { status: "idle", pendingPermissions: 1 });
    expect(await agentIds()).toEqual([waiting]);
  });

  it("R416 cwd 在书桌外、但属于书桌 Workspace 的 Agent 也算", async () => {
    const workspaceId = fake.addWorkspace(at("pool", "desk-1"));
    const inside = fake.addAgent(at("elsewhere"), { status: "running" });
    const list = fake.api.agents.list;
    vi.spyOn(fake.api.agents, "list").mockImplementation(async (options) => {
      const result = await list(options);
      return { ...result, entries: result.entries.map((entry) => ({ ...entry, agent: { ...entry.agent, workspaceId } })) };
    });
    expect(await agentIds()).toEqual([inside]);
  });

  it("K-07 initializing 视为活动", async () => {
    const agent = fake.addAgent(at("pool", "desk-1"), { status: "initializing" });
    expect(await agentIds()).toEqual([agent]);
  });

  it("K-07 idle 但有后台任务时不算活动 Agent", async () => {
    fake.addAgent(at("pool", "desk-1"), { status: "idle" });
    const list = fake.api.agents.list;
    const spy = vi.spyOn(fake.api.agents, "list").mockImplementation(async (options) => {
      const result = await list(options);
      return { ...result, entries: result.entries.map((entry) => ({ ...entry, agent: { ...entry.agent, backgroundWork: { count: 1 } } })) };
    });
    expect(await read()).toMatchObject({ ok: true, value: { activeAgents: [] } });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("服务取全部匹配的 Workspace（含子目录）中 running 的，已停止的与其他目录的不列", async () => {
    const desk = fake.addWorkspace(at("pool", "desk-1"), { services: ["dev"] });
    const inner = fake.addWorkspace(at("pool", "desk-1", "frontend"), { services: ["dev", "storybook"] });
    fake.addWorkspace(at("elsewhere"), { services: ["other"] });
    const list = fake.api.workspaces.list;
    vi.spyOn(fake.api.workspaces, "list").mockImplementation(async (options) => {
      const result = await list(options);
      for (const { scripts } of result.entries) {
        for (const script of scripts) if (script.scriptName === "storybook") script.lifecycle = "stopped";
      }
      return result;
    });
    expect((await activity()).services).toEqual([
      { scriptName: "dev", workspaceId: desk, directory: at("pool", "desk-1") },
      { scriptName: "dev", workspaceId: inner, directory: at("pool", "desk-1", "frontend") },
    ]);
  });

  it("terminals.list 不带条件：子仓目录中的终端属于另一个 Workspace，也要列出", async () => {
    fake.addWorkspace(at("pool", "desk-1"));
    const terminal = fake.addTerminal(at("pool", "desk-1", "frontend"), "dev server");
    const found = await activity();
    expect(found.terminals).toEqual([{ id: terminal, name: "dev server", cwd: at("pool", "desk-1", "frontend") }]);
    expect(found.workspaces.map(({ relation }) => relation)).toEqual(["equal", "inside"]);
  });
});

describe("查询失败", () => {
  const LABELS = { "agents.list": "Agent", "workspaces.list": "工作区", "terminals.list": "终端" } as const;
  const METHODS = Object.keys(LABELS) as Array<keyof typeof LABELS>;

  it.each(METHODS)("R416 %s 报错时 ok: false", async (method) => {
    fake.fail(method, new Error("daemon 已断开"));
    expect(await read()).toEqual({ ok: false, message: `查询 Paseo 失败（${LABELS[method]}）：daemon 已断开` });
    expect(await read()).toMatchObject({ ok: true });
  });

  it.each(["agents.list", "workspaces.list"] as const)("R416 %s 只有第 2 页报错时 ok: false", async (method) => {
    fake.pageSize = 1;
    for (let count = 0; count < 2; count += 1) {
      fake.addWorkspace(at("elsewhere"));
      fake.addAgent(at("elsewhere"), { status: "idle" });
    }
    const api = method === "agents.list" ? fake.api.agents : fake.api.workspaces;
    const list = api.list as (options?: { page?: { limit: number; cursor?: string } }) => Promise<never>;
    vi.spyOn(api, "list").mockImplementation(async (options?: Parameters<typeof list>[0]) => {
      if (options?.page?.cursor) throw new Error("第 2 页失败");
      return list(options);
    });
    expect(await read()).toEqual({ ok: false, message: `查询 Paseo 失败（${LABELS[method]}）：第 2 页失败` });
  });

  it.each(METHODS)("R416 查询超过 8 秒时 ok: false：%s", async (method) => {
    useFakeTimeouts();
    const api = { "agents.list": fake.api.agents, "workspaces.list": fake.api.workspaces, "terminals.list": fake.api.terminals }[method];
    vi.spyOn(api, "list").mockImplementation(() => new Promise<never>(() => undefined));
    const settled = vi.fn();
    const result = read().finally(settled);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ ok: false, message: `查询 Paseo 失败（${LABELS[method]}）：超过 8 秒没有返回` });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("查询返回之后不留定时器，成功与失败都一样", async () => {
    useFakeTimeouts();
    expect(await read()).toMatchObject({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
    for (const method of METHODS) fake.fail(method, new Error("daemon 已断开"));
    expect(await read()).toMatchObject({ ok: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("R416 各页合计超过 8 秒时 ok: false，且不再取下一页", async () => {
    fake.pageSize = 1;
    for (let count = 0; count < 5; count += 1) fake.addAgent(at("elsewhere"), { status: "idle" });
    useFakeTimeouts();
    const list = fake.api.agents.list;
    const spy = vi.spyOn(fake.api.agents, "list").mockImplementation(async (options) => {
      await afterDelay(3_000);
      return list(options);
    });
    const result = read();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await result).toMatchObject({ ok: false });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("cursor 与上一页相同时报错，不会一直循环", async () => {
    vi.spyOn(fake.api.agents, "list").mockResolvedValue({
      requestId: "", entries: [], pageInfo: { nextCursor: "same", prevCursor: null, hasMore: true },
    });
    expect(await read()).toEqual({ ok: false, message: "查询 Paseo 失败（Agent）：下一页的 cursor 与上一页相同" });
  });

  it("Workspace 没有目录信息时 listWorkspaces 抛错，readDeskActivity 返回 ok: false", async () => {
    const id = fake.addWorkspace("");
    await expect(listWorkspaces(fake.api)).rejects.toThrow(`Paseo 工作区 ${id} 没有目录信息`);
    expect(await read()).toEqual({ ok: false, message: `Paseo 工作区 ${id} 没有目录信息` });
  });
});

describe("listWorkspaces", () => {
  it("取完全部分页，含后台的，不含已归档的", async () => {
    fake.pageSize = 1;
    const first = fake.addWorkspace(at("elsewhere"), { services: ["dev"] });
    const archived = fake.addWorkspace(at("elsewhere"));
    const background = fake.addWorkspace(at("elsewhere"), { background: true });
    await archiveWorkspace(fake.api, archived);
    expect(await listWorkspaces(fake.api)).toEqual([
      { id: first, projectId: fake.projectOf(first), workspaceDirectory: at("elsewhere"), background: false, scripts: [{ scriptName: "dev", lifecycle: "running" }] },
      { id: background, projectId: fake.projectOf(background), workspaceDirectory: at("elsewhere"), background: true, scripts: [] },
    ]);
  });

  it("查询失败时抛错", async () => {
    fake.fail("workspaces.list", new Error("daemon 已断开"));
    await expect(listWorkspaces(fake.api)).rejects.toThrow("查询 Paseo 失败（工作区）：daemon 已断开");
  });
});

describe("archiveWorkspace", () => {
  let id: string;
  beforeEach(() => {
    id = fake.addWorkspace(at("pool", "desk-1"));
  });
  const replyWith = (reply: { error: string | null; warnings?: [] }): void => {
    vi.spyOn(fake.api.workspaces, "archive").mockResolvedValue({ requestId: "", workspaceId: id, archivedAt: null, ...reply });
  };

  it("archiveWorkspace 成功时返回 archivedAt，且没有要求强制归档", async () => {
    expect(await archiveWorkspace(fake.api, id)).toEqual({ workspaceId: id, archivedAt: expect.any(String) });
    expect(fake.archived(id)).toBe(true);
    expect(fake.calls).toEqual([{ method: "workspaces.archive", args: [id, {}] }]);
  });

  it("archiveWorkspace 抛错时 uncertain 为 true", async () => {
    fake.fail("workspaces.archive", new Error("连接断开"));
    expect(await archiveWorkspace(fake.api, id)).toEqual({ workspaceId: id, archivedAt: null, uncertain: true, message: "连接断开" });
    expect(fake.archived(id)).toBe(false);
  });

  it("archiveWorkspace 遇到 afterEffect 的 fail 时 uncertain 为 true 且 archived(id) 为 true", async () => {
    fake.fail("workspaces.archive", new Error("连接断开"), 1, { afterEffect: true });
    expect(await archiveWorkspace(fake.api, id)).toMatchObject({ archivedAt: null, uncertain: true });
    expect(fake.archived(id)).toBe(true);
  });

  it.each([{}, { warnings: [] as [] }])("archiveWorkspace 返回 error 而没有 warnings 时 uncertain 为 true：%j", async (extra) => {
    replyWith({ error: "teardown failed", ...extra });
    expect(await archiveWorkspace(fake.api, id)).toEqual({ workspaceId: id, archivedAt: null, uncertain: true, message: "teardown failed" });
  });

  it("archiveWorkspace 被 warnings 拦截时没有 uncertain", async () => {
    fake.addAgent(at("pool", "desk-1", "frontend"), { status: "running" });
    const result = await archiveWorkspace(fake.api, id);
    expect(result).toEqual({ workspaceId: id, archivedAt: null, message: "1 agent is still running and will be stopped." });
    expect(result).not.toHaveProperty("uncertain");
    expect(fake.archived(id)).toBe(false);
  });

  it("archiveWorkspace 没有得到任何原因时省略 message 与 uncertain", async () => {
    replyWith({ error: null });
    const result = await archiveWorkspace(fake.api, id);
    expect(Object.keys(result).sort()).toEqual(["archivedAt", "workspaceId"]);
  });

  it("archiveWorkspace 20 秒后才返回时仍取得 archivedAt", async () => {
    useFakeTimeouts();
    const archive = fake.api.workspaces.archive;
    vi.spyOn(fake.api.workspaces, "archive").mockImplementation(async (workspace) => {
      await afterDelay(20_000);
      return archive(workspace);
    });
    const settled = vi.fn();
    const result = archiveWorkspace(fake.api, id).finally(settled);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ workspaceId: id, archivedAt: expect.any(String) });
  });
});

describe("openWorkspace 与 createWorkspace", () => {
  it("openWorkspace 与 createWorkspace 20 秒后才返回时仍取得 ID", async () => {
    useFakeTimeouts();
    const { open, create } = fake.api.workspaces;
    vi.spyOn(fake.api.workspaces, "open").mockImplementation(async (input) => {
      await afterDelay(20_000);
      return open(input);
    });
    vi.spyOn(fake.api.workspaces, "create").mockImplementation(async (options) => {
      await afterDelay(20_000);
      return create(options);
    });
    const settled = vi.fn();
    const project = fake.projectOf(fake.addWorkspace(at("pool"), { background: true }));
    const results = Promise.all([
      openWorkspace(fake.api, at("elsewhere")), createWorkspace(fake.api, at("elsewhere"), project),
    ]).finally(settled);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const ids = (await results).map((result) => (result.ok ? result.value.workspaceId : result.message));
    expect(ids).toEqual((await listWorkspaces(fake.api)).filter(({ background }) => !background).map(({ id }) => id));
    expect(new Set(ids).size).toBe(2);
  });

  it("openWorkspace 与 createWorkspace 抛错或没有 ID 时 ok: false", async () => {
    const failed = { ok: false, message: "连接断开" };
    fake.fail("workspaces.open", new Error("连接断开"));
    fake.fail("workspaces.create", new Error("连接断开"));
    expect(await openWorkspace(fake.api, at("elsewhere"))).toEqual(failed);
    expect(await createWorkspace(fake.api, at("elsewhere"), "project-1")).toEqual(failed);
    const handle = await fake.api.workspaces.open(at("elsewhere"));
    vi.spyOn(fake.api.workspaces, "open").mockResolvedValue({ ...handle, id: "" });
    expect(await openWorkspace(fake.api, at("elsewhere"))).toEqual({ ok: false, message: "Paseo 未返回工作区 ID" });
  });
});

describe("ensureProject 与 hasProject", () => {
  it("没有时新建，只留下项目；再次调用返回同一个", async () => {
    const first = await ensureProject(fake.api, at("pool"));
    if (!first.ok) throw new Error(first.message);
    expect(await listWorkspaces(fake.api)).toEqual([]);
    expect(await ensureProject(fake.api, at("pool"))).toEqual(first);
    expect(await hasProject(fake.api, first.value)).toEqual({ ok: true, value: true });
    fake.removeProject(first.value);
    expect(await hasProject(fake.api, first.value)).toEqual({ ok: true, value: false });
  });

  it("用户已打开过该目录时使用已有的项目，经 symlink 也能认出", async () => {
    const link = at("pool-link");
    await symlink(at("pool"), link);
    const project = fake.projectOf(fake.addWorkspace(at("pool")));
    expect(await ensureProject(fake.api, link)).toEqual({ ok: true, value: project });
    expect(fake.calls.map(({ method }) => method)).toEqual(["projects.list"]);
  });

  it("归档失败时项目仍可用，留下的是后台 Workspace", async () => {
    fake.fail("workspaces.archive", new Error("连接断开"));
    expect(await ensureProject(fake.api, at("pool"))).toMatchObject({ ok: true });
    expect(await listWorkspaces(fake.api)).toMatchObject([{ workspaceDirectory: at("pool"), background: true }]);
  });

  it("查询或新建失败时 ok: false", async () => {
    fake.fail("projects.list", new Error("断开"), 2);
    expect(await hasProject(fake.api, "project-1")).toEqual({ ok: false, message: "查询 Paseo 失败（项目）：断开" });
    expect(await ensureProject(fake.api, at("pool"))).toEqual({ ok: false, message: "查询 Paseo 失败（项目）：断开" });
    fake.fail("workspaces.create", new Error("断开"));
    expect(await ensureProject(fake.api, at("pool"))).toEqual({ ok: false, message: "断开" });
  });
});

describe("fake-paseo", () => {
  const measured = JSON.parse(readFileSync(new URL("../test/private-daemon/open-behavior.json", import.meta.url), "utf8")) as {
    results: Array<{ id: string; actual: string }>;
  };

  /** 按 test/private-daemon/verify-open.mjs 的步骤在 fake 上重做，用同样的代号与文字描述结果。 */
  function createScene() {
    const names = new Map<string, string>();
    const nameOf = (id: string): string => names.get(id) ?? "NEW";
    return {
      add(name: string, directory: string, options?: Parameters<FakePaseo["addWorkspace"]>[1]): string {
        const id = fake.addWorkspace(directory, options);
        names.set(id, name);
        return id;
      },
      async archive(id: string): Promise<void> {
        expect((await archiveWorkspace(fake.api, id)).archivedAt).not.toBeNull();
      },
      async open(directory: string): Promise<string> {
        const result = await openWorkspace(fake.api, directory);
        return result.ok ? nameOf(result.value.workspaceId) : `报错「${result.message.replace(`${root}/`, "")}」`;
      },
      async activeAt(directory: string): Promise<string> {
        const entries = await listWorkspaces(fake.api);
        return entries.filter((entry) => entry.workspaceDirectory === directory).map(({ id }) => nameOf(id)).sort().join("、");
      },
    };
  }
  type Scene = ReturnType<typeof createScene>;

  const SCENARIOS: Record<string, (scene: Scene, directory: string) => Promise<string>> = {
    // 目录与 worktree 登记的部分不经过 Paseo API，只比较其后的部分
    async O1(scene, directory) {
      await scene.archive(scene.add("A", directory));
      const opened = [await scene.open(directory), await scene.open(directory)];
      return `两次 open(work2/frontend) 返回 ${opened.join("、")}；该目录的 Workspace：${await scene.activeAt(directory)}`;
    },
    async O2(scene, directory) {
      const ids = [scene.add("A", directory), scene.add("B", directory)];
      for (const id of ids) await scene.archive(id);
      const opened = [await scene.open(directory), await scene.open(directory)];
      return `两次 open 返回 ${opened.join("、")}；未归档的 Workspace：${await scene.activeAt(directory)}`;
    },
    async O3(scene, directory) {
      const a = scene.add("A", directory);
      scene.add("B", directory);
      await scene.archive(a);
      return `open 返回 ${await scene.open(directory)}；未归档的 Workspace：${await scene.activeAt(directory)}`;
    },
    async O4(scene, directory) {
      await scene.archive(scene.add("A", directory, { background: true }));
      return `open 返回 ${await scene.open(directory)}；未归档的 Workspace：${await scene.activeAt(directory)}`;
    },
    // 插件不使用 refresh，只比较其后的部分
    async O5(scene, directory) {
      const link = at("link5");
      await symlink(directory, link);
      const a = scene.add("A", link);
      await scene.archive(a);
      const original = await scene.open(link);
      await scene.archive(a);
      return `open(link5) 返回 ${original}；再次归档后 open(real5) 返回 ${await scene.open(directory)}`;
    },
    async O6(scene, directory) {
      await scene.archive(scene.add("A", directory, { projectArchived: true }));
      return `open 返回 ${await scene.open(directory)}`;
    },
    async O7(scene, directory) {
      await scene.archive(scene.add("A", directory));
      const opened = await Promise.all([scene.open(directory), scene.open(directory)]);
      return `并发 open 返回 ${opened.join("、")}；该目录的 Workspace：${await scene.activeAt(directory)}`;
    },
    async O8(scene) {
      await scene.archive(scene.add("A", at("d8")));
      return `open 返回 ${await scene.open(at("d8"))}`;
    },
  };
  const PARTIAL = { O1: "归档后目录仍在，worktree 登记仍在；", O5: "经 link5 登记，workspaceDirectory 为 link5；归档后 refresh(A) 返回 null；" };

  it.each(measured.results)("open 语义与实测一致：$id", async ({ id, actual }) => {
    const prefix = PARTIAL[id as keyof typeof PARTIAL] ?? "";
    expect(prefix + (await SCENARIOS[id](createScene(), at("elsewhere")))).toBe(actual);
  });

  it("open 只统一结尾斜杠；create 对同一目录重复登记", async () => {
    const id = fake.addWorkspace(at("elsewhere"));
    expect((await fake.api.workspaces.open(`${at("elsewhere")}/`)).id).toBe(id);
    const created = await createWorkspace(fake.api, at("elsewhere"), fake.projectOf(id));
    expect(created).toMatchObject({ ok: true, value: { projectId: fake.projectOf(id) } });
    expect(await listWorkspaces(fake.api)).toHaveLength(2);
  });

  it("归档结束该 Workspace 的终端与服务，其他 Workspace 的不变", async () => {
    const id = fake.addWorkspace(at("pool", "desk-1"), { services: ["dev"] });
    fake.addTerminal(at("pool", "desk-1"));
    const other = fake.addTerminal(at("pool", "desk-1", "frontend"));
    await archiveWorkspace(fake.api, id);
    await openWorkspace(fake.api, at("pool", "desk-1"));
    const found = await activity();
    expect(found.terminals.map((terminal) => terminal.id)).toEqual([other]);
    expect(found.services).toEqual([]);
    expect(found.workspaces.map(({ relation }) => relation)).toEqual(["equal", "inside"]);
  });

  it("blockArchive 之后归档被 agents.running 拦截", async () => {
    const id = fake.addWorkspace(at("elsewhere"));
    fake.blockArchive(id);
    expect(await fake.api.workspaces.archive(id, {})).toMatchObject({ archivedAt: null, warnings: [{ code: "agents.running" }] });
    expect(fake.archived(id)).toBe(false);
  });

  it("fail 只作用于接下来的 times 次", async () => {
    fake.fail("terminals.list", new Error("断开"), 2);
    const outcomes = [];
    for (let count = 0; count < 3; count += 1) outcomes.push((await read()).ok);
    expect(outcomes).toEqual([false, false, true]);
  });

  it("没有实现的方法与参数抛错", async () => {
    expect(() => fake.api.providers).toThrow("fake 未实现 providers");
    expect(() => fake.api.workspaces.ref("ws-1")).toThrow("fake 未实现 workspaces.ref");
    await expect(fake.api.terminals.list({ cwd: at("elsewhere") })).rejects.toThrow("fake 未实现 terminals.list 的参数 cwd");
  });
});
