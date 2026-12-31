import type { PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobSnapshot } from "../shared/rpc";
import { registerHandlers } from "./handlers";
import { listBranches } from "./ops/branches";
import { expandPool } from "./ops/expand";
import { fetchAll } from "./ops/fetch-all";
import { collectKnowledge, readKnowledgeInbox } from "./ops/knowledge";
import { dismissJobs, listPools } from "./ops/list";
import { openBranch } from "./ops/open-branch";
import { registerPool, takeoverPool, unregisterPool } from "./ops/register";
import { removeDesk } from "./ops/remove";
import { listRescue, resolveRescue } from "./ops/rescue";
import { resetDesk } from "./ops/reset";
import { startTask } from "./ops/start-task";
import { deskStatus, poolGitStatus } from "./ops/status";
import { registerWorkspaces } from "./ops/workspaces";
import type { ServerDeps } from "./types";

// 只验证注册与转发，与各 op 的实现无关
vi.mock("./ops/branches");
vi.mock("./ops/expand");
vi.mock("./ops/fetch-all");
vi.mock("./ops/knowledge");
vi.mock("./ops/list");
vi.mock("./ops/open-branch");
vi.mock("./ops/register");
vi.mock("./ops/remove");
vi.mock("./ops/rescue");
vi.mock("./ops/reset");
vi.mock("./ops/start-task");
vi.mock("./ops/status");
vi.mock("./ops/workspaces");

const OPS = {
  "polydesk.pool.list": listPools,
  "polydesk.pool.git-status": poolGitStatus,
  "polydesk.pool.register": registerPool,
  "polydesk.pool.unregister": unregisterPool,
  "polydesk.pool.takeover": takeoverPool,
  "polydesk.pool.expand": expandPool,
  "polydesk.pool.register-workspaces": registerWorkspaces,
  "polydesk.desk.status": deskStatus,
  "polydesk.desk.fetch-all": fetchAll,
  "polydesk.desk.start-task": startTask,
  "polydesk.desk.list-branches": listBranches,
  "polydesk.desk.open-branch": openBranch,
  "polydesk.desk.reset": resetDesk,
  "polydesk.desk.remove": removeDesk,
  "polydesk.rescue.list": listRescue,
  "polydesk.rescue.resolve": resolveRescue,
  "polydesk.knowledge.inbox": readKnowledgeInbox,
  "polydesk.knowledge.collect": collectKnowledge,
  "polydesk.job.dismiss": dismissJobs,
};
const OP_ENTRIES = Object.entries(OPS).map(([name, op]) => ({ name, op: vi.mocked(op as (...args: unknown[]) => Promise<unknown>) }));

type Handler = (input: unknown, context: unknown) => unknown;

function register(deps: Partial<ServerDeps>, ready: Promise<void>) {
  const handlers: Array<{ contract: PluginRpcContract | PluginSubscriptionContract; handler: Handler }> = [];
  const server = {
    handle: (contract: PluginRpcContract | PluginSubscriptionContract, handler: Handler) => void handlers.push({ contract, handler }),
  } as unknown as Pick<PluginServerContext, "handle">;
  registerHandlers(server, deps as ServerDeps, ready);
  const call = (name: string, input: unknown, context: unknown): unknown => {
    const found = handlers.find(({ contract }) => contract.name === name);
    if (!found) throw new Error(`没有注册 ${name}`);
    return found.handler(input, context);
  };
  return { handlers, call };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("registerHandlers", () => {
  it("注册的名称恰为 OPS 表中的全部 RPC 与 polydesk.job.watch，没有重复", () => {
    const { handlers } = register({}, Promise.resolve());
    expect(handlers.map(({ contract }) => contract.name).sort()).toEqual([...Object.keys(OPS), "polydesk.job.watch"].sort());
    expect(handlers.filter(({ contract }) => "event" in contract).map(({ contract }) => contract.name)).toEqual(["polydesk.job.watch"]);
  });

  it("ready 完成之前不调用任何 op，完成之后把参数与结果原样转交对应的 op", async () => {
    let finishStartup!: () => void;
    const ready = new Promise<void>((resolve) => {
      finishStartup = resolve;
    });
    const deps = {};
    const paseo = {};
    const { call } = register(deps, ready);
    const pending = OP_ENTRIES.map(({ name, op }) => {
      op.mockResolvedValue({ from: name });
      return call(name, { to: name }, { paseo });
    });
    await new Promise((resolve) => setImmediate(resolve));
    for (const { op } of OP_ENTRIES) expect(op).not.toHaveBeenCalled();

    finishStartup();
    expect(await Promise.all(pending)).toEqual(OP_ENTRIES.map(({ name }) => ({ from: name })));
    for (const { name, op } of OP_ENTRIES) {
      expect(op).toHaveBeenCalledTimes(1);
      expect(op.mock.calls[0]).toEqual([deps, paseo, { to: name }]);
      expect(op.mock.calls[0][0]).toBe(deps);
      expect(op.mock.calls[0][1]).toBe(paseo);
    }
  });

  it("启动失败时 RPC 以该错误返回，不调用 op", async () => {
    const { call } = register({}, Promise.reject(new Error("启动失败")));
    await expect(call("polydesk.pool.list", {}, { paseo: {} })).rejects.toThrow("启动失败");
    expect(listPools).not.toHaveBeenCalled();
  });

  it("job.watch 不等 ready，同步返回取消函数，推送失败不影响后续推送", async () => {
    const cancel = vi.fn();
    let emit!: (snapshot: JobSnapshot) => void;
    const watch = vi.fn((_jobId: string, push: (snapshot: JobSnapshot) => void) => {
      emit = push;
      return cancel;
    });
    const { call } = register({ jobs: { watch } as unknown as ServerDeps["jobs"] }, new Promise<void>(() => undefined));
    const push = vi.fn<(snapshot: JobSnapshot) => Promise<void>>().mockRejectedValueOnce(new Error("已断开")).mockResolvedValue();

    expect(call("polydesk.job.watch", { jobId: "job-1", attempt: 2 }, { push })).toBe(cancel);
    expect(watch).toHaveBeenCalledWith("job-1", expect.any(Function));
    const snapshot: JobSnapshot = { jobId: "job-1", status: "lost", steps: [] };
    emit(snapshot);
    await new Promise((resolve) => setImmediate(resolve));
    emit(snapshot);
    expect(push.mock.calls).toEqual([[snapshot], [snapshot]]);
  });
});
