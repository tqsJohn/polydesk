import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DeskSummary, listPoolsRpc, type PoolSummary } from "../shared/rpc";
import { notifyDesksChanged, startHeaderButtons } from "./header-buttons";

type Pools = RpcOutput<typeof listPoolsRpc>;

const desk = (name: string, fields: Partial<DeskSummary> = {}): DeskSummary => ({
  index: 1, name, path: `/pool/${name}`, isMain: false, state: "ready", health: "ok", ...fields,
});
const pool = (...desks: DeskSummary[]): PoolSummary => ({
  id: "pool-1", name: "测试系统", rootDir: "/pool", mainDeskName: "work1", deskPrefix: "work", repos: [], syncFiles: [],
  copyIgnoredFiles: [], cacheDirNames: [], desks, quarantine: [], createdAt: "", updatedAt: "",
});
const listed = (...pools: PoolSummary[]): Pools => ({ pools, backups: [] });

interface Button { title: string; icon: string; behavior: { kind: string; onPress(): void } }

/** 只含 startHeaderButtons 用到的成员。宿主对同一 id 与 workspaceId 的重复注册会抛错，这里同样如此。 */
function createClient() {
  const shown = new Map<string, Button>();
  const removed: string[] = [];
  const listeners = new Set<() => void>();
  const release = vi.fn(async () => undefined);
  const openPanel = vi.fn();
  const openScreen = vi.fn();
  const rpc = vi.fn<(contract: unknown, input: unknown) => Promise<Pools>>();
  const listWorkspaces = vi.fn(async (_options: unknown) => ({ subscription: { release } }));
  const client = {
    rpc,
    openScreen,
    workspaceLayout: (workspaceId: string) => ({ open: (target: unknown) => openPanel(workspaceId, target) }),
    paseo: {
      workspaces: {
        list: listWorkspaces,
        subscribe(handler: () => void) {
          listeners.add(handler);
          return () => listeners.delete(handler);
        },
      },
    },
    addHeaderButton({ id, workspaceId, button }: { id: string; workspaceId: string; button: Button }) {
      if (shown.has(workspaceId)) throw new Error(`Duplicate plugin button: ${id}`);
      shown.set(workspaceId, button);
      return {
        update: vi.fn(),
        remove() {
          shown.delete(workspaceId);
          removed.push(workspaceId);
        },
      };
    },
  } as unknown as PluginClientContext;
  return {
    client, rpc, release, openPanel, openScreen, listWorkspaces, shown, removed, listeners,
    emit: () => listeners.forEach((listener) => listener()),
  };
}

let fake: ReturnType<typeof createClient>;
let stop: () => void;
/** 等已经发出的读取处理完，不推进时间。 */
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);
async function start(output: Pools): Promise<void> {
  fake.rpc.mockResolvedValue(output);
  stop = startHeaderButtons(fake.client) as () => void;
  await settle();
}

const twoDesks = listed(pool(desk("work1", { paseoWorkspaceId: "ws-1" }), desk("work2", { paseoWorkspaceId: "ws-2" })));
const oneDesk = listed(pool(desk("work1", { paseoWorkspaceId: "ws-1" })));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  fake = createClient();
  stop = () => undefined;
});
afterEach(() => {
  stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("按书桌增减", () => {
  it("启动后每个有 workspaceId 的书桌各注册一次，creating 与没有注册的书桌不注册", async () => {
    await start(listed(
      pool(
        desk("work1", { paseoWorkspaceId: "ws-1" }),
        desk("work2", { paseoWorkspaceId: "ws-2", state: "removing" }),
        desk("work3", { paseoWorkspaceId: "ws-3", state: "creating" }),
        desk("work4"),
      ),
      pool(desk("work1", { paseoWorkspaceId: "ws-9" }), desk("work2", { paseoWorkspaceId: "ws-1" })),
    ));
    expect(fake.rpc.mock.calls).toEqual([[listPoolsRpc, {}]]);
    expect([...fake.shown.keys()]).toEqual(["ws-1", "ws-2", "ws-9"]);
    expect(fake.shown.get("ws-1")).toMatchObject({ title: "PolyDesk", icon: "GitBranch", behavior: { kind: "action" } });
    notifyDesksChanged();
    await settle();
    expect(fake.rpc).toHaveBeenCalledTimes(2);
    expect(fake.shown.size).toBe(3); // 重复注册会抛错并留下警告
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("书桌减少后对应注册对象的 remove 被调用一次", async () => {
    await start(twoDesks);
    fake.rpc.mockResolvedValue(oneDesk);
    notifyDesksChanged();
    await settle();
    notifyDesksChanged();
    await settle();
    expect(fake.removed).toEqual(["ws-2"]);
    expect([...fake.shown.keys()]).toEqual(["ws-1"]);
  });

  it("registryError 或读取失败时按钮不变", async () => {
    await start(twoDesks);
    fake.rpc.mockResolvedValue({ ...listed(), registryError: { path: "/registry.json", message: "不可读" } });
    notifyDesksChanged();
    await settle();
    fake.rpc.mockRejectedValue(new Error("连接已断开"));
    notifyDesksChanged();
    await settle();
    expect(fake.rpc).toHaveBeenCalledTimes(3);
    expect([...fake.shown.keys()]).toEqual(["ws-1", "ws-2"]);
    expect(fake.removed).toEqual([]);
    fake.rpc.mockResolvedValue(oneDesk);
    notifyDesksChanged();
    await settle();
    expect([...fake.shown.keys()]).toEqual(["ws-1"]);
  });
});

describe("读取的时机", () => {
  it("60 秒内 20 个 Workspace 事件只多读取一次，在窗口结束时", async () => {
    await start(oneDesk);
    for (let index = 0; index < 20; index += 1) {
      fake.emit();
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(fake.rpc).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(fake.rpc).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.rpc).toHaveBeenCalledTimes(2);
    // 之后没有事件就不再读取；窗口之外的第一个事件立即读取
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fake.rpc).toHaveBeenCalledTimes(2);
    fake.emit();
    await settle();
    expect(fake.rpc).toHaveBeenCalledTimes(3);
  });

  it("notifyDesksChanged 立即读取，不受 60 秒限制，此前合并的事件不再另行读取", async () => {
    await start(oneDesk);
    fake.emit();
    fake.rpc.mockResolvedValue(twoDesks);
    notifyDesksChanged();
    await settle();
    expect(fake.rpc).toHaveBeenCalledTimes(2);
    expect([...fake.shown.keys()]).toEqual(["ws-1", "ws-2"]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fake.rpc).toHaveBeenCalledTimes(2);
  });

  it("同一时刻只有一次读取，读取中的多次请求在结束后补一次", async () => {
    let finish = (_output: Pools): void => undefined;
    fake.rpc.mockReturnValueOnce(new Promise((resolve) => {
      finish = resolve;
    }));
    stop = startHeaderButtons(fake.client) as () => void;
    fake.rpc.mockResolvedValue(twoDesks);
    for (let index = 0; index < 3; index += 1) notifyDesksChanged();
    await settle();
    expect(fake.rpc).toHaveBeenCalledTimes(1);
    finish(oneDesk);
    await settle();
    expect(fake.rpc).toHaveBeenCalledTimes(2);
    expect([...fake.shown.keys()]).toEqual(["ws-1", "ws-2"]);
  });

  it("要求 daemon 推送 Workspace 事件，否则 subscribe 收不到；请求失败时按钮照常工作", async () => {
    fake.listWorkspaces.mockRejectedValue(new Error("连接已断开"));
    await start(oneDesk);
    expect(fake.listWorkspaces.mock.calls).toEqual([[{ subscribe: {}, page: { limit: 1 } }]]);
    expect([...fake.shown.keys()]).toEqual(["ws-1"]);
  });
});

describe("按下按钮", () => {
  it("打开该 Workspace 的多仓 Git 面板", async () => {
    await start(twoDesks);
    fake.shown.get("ws-2")?.behavior.onPress();
    expect(fake.openPanel.mock.calls).toEqual([["ws-2", { panelId: "polydesk-git" }]]);
    expect(fake.openScreen).not.toHaveBeenCalled();
  });

  it("App 不认识该 Workspace 时改为打开书桌池页", async () => {
    await start(oneDesk);
    fake.openPanel.mockImplementation(() => {
      throw new Error("The workspace is not available on this client.");
    });
    fake.shown.get("ws-1")?.behavior.onPress();
    expect(fake.openScreen.mock.calls).toEqual([[{ screenId: "polydesk" }]]);
  });
});

describe("清理", () => {
  it("清理后全部 remove 且不再读取，重复调用不报错", async () => {
    await start(twoDesks);
    fake.emit(); // 留下一次待读取
    stop();
    stop();
    await settle();
    expect(fake.removed).toEqual(["ws-1", "ws-2"]);
    expect(fake.listeners.size).toBe(0);
    expect(fake.release).toHaveBeenCalledTimes(1);
    notifyDesksChanged();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fake.rpc).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("清理后到达的读取结果被忽略，也不补读", async () => {
    let finish = (_output: Pools): void => undefined;
    fake.rpc.mockReturnValueOnce(new Promise((resolve) => {
      finish = resolve;
    }));
    stop = startHeaderButtons(fake.client) as () => void;
    notifyDesksChanged();
    stop();
    finish(twoDesks);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fake.shown.size).toBe(0);
    expect(fake.rpc).toHaveBeenCalledTimes(1);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("没有启动时调用 notifyDesksChanged 不做任何事", () => {
    expect(() => notifyDesksChanged()).not.toThrow();
  });
});
