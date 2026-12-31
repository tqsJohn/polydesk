import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  agentCreateRpc,
  agentsListRpc,
  wsArchiveRpc,
  wsCreateRpc,
  wsListRpc,
  wsOpenRpc,
  wsRefreshRpc,
} from "./shared/contracts";

// 测试用探针：把 context.paseo 的操作原样暴露为 RPC，不是产品代码
async function settle(work: () => Promise<unknown>) {
  try {
    const value: unknown = JSON.parse(JSON.stringify((await work()) ?? null));
    return { ok: true as const, value };
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
  }
}

interface Page<Entry> {
  entries: Entry[];
  pageInfo: { nextCursor: string | null };
}

async function collect<Entry>(fetchPage: (page: { limit: number; cursor?: string }) => Promise<Page<Entry>>) {
  const entries: Entry[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<Entry> = await fetchPage({ limit: 200, ...(cursor ? { cursor } : {}) });
    entries.push(...page.entries);
    cursor = page.pageInfo.nextCursor;
  } while (cursor);
  return entries;
}

export default function contribute(server: PluginServerContext) {
  server.handle(wsCreateRpc, ({ path, background }, { paseo }) =>
    settle(async () => {
      const handle = await paseo.workspaces.create({
        source: { kind: "directory", path },
        ...(background ? { background: true } : {}),
      });
      return { id: handle.id, directory: handle.directory };
    }),
  );

  server.handle(wsOpenRpc, ({ cwd }, { paseo }) =>
    settle(async () => {
      const handle = await paseo.workspaces.open(cwd);
      return { id: handle.id, directory: handle.directory };
    }),
  );

  server.handle(wsArchiveRpc, ({ workspaceId }, { paseo }) =>
    settle(() => paseo.workspaces.archive(workspaceId, {})),
  );

  server.handle(wsListRpc, (_input, { paseo }) =>
    settle(async () => {
      const entries = await collect((page) => paseo.workspaces.list({ includeBackground: true, page }));
      return entries.map((entry) => ({
        id: entry.id,
        workspaceDirectory: entry.workspaceDirectory,
        workspaceKind: entry.workspaceKind,
        background: entry.background,
        projectId: entry.projectId,
      }));
    }),
  );

  server.handle(wsRefreshRpc, ({ workspaceId }, { paseo }) =>
    settle(() => paseo.workspaces.ref(workspaceId).refresh()),
  );

  // 建好就返回，采样由 verify-background.mjs 调用 probe.agents.list 完成
  server.handle(agentCreateRpc, ({ workspaceId, prompt }, { paseo }) =>
    settle(async () => {
      const handle = await paseo.workspaces.ref(workspaceId).agents.create({
        // SDK 要求 provider/model 格式；这是 mock 的默认模型
        config: { provider: "mock/five-minute-stream" },
        title: "background probe",
        ...(prompt ? { prompt } : {}),
      });
      return handle.id;
    }),
  );

  server.handle(agentsListRpc, (_input, { paseo }) =>
    settle(async () => {
      const entries = await collect((page) => paseo.agents.list({ includeBackground: true, page }));
      return entries.map((entry) => {
        const agent = entry.agent ?? entry;
        return {
          id: agent.id,
          workspaceId: agent.workspaceId ?? null,
          cwd: agent.cwd,
          status: agent.status,
          pendingPermissions: agent.pendingPermissions.length,
          backgroundWork: agent.backgroundWork ?? null,
          waitingOn: agent.waitingOn ?? null,
        };
      });
    }),
  );

  // 0.22.4 要求入口返回清理函数，否则拒绝加载
  return () => {};
}
