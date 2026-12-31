import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// 测试用探针的 RPC 契约，不是产品代码
const output = z.union([
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export const wsCreateRpc = defineRpc({
  name: "probe.ws.create",
  input: z.object({ path: z.string(), background: z.boolean().optional() }),
  output,
});

export const wsOpenRpc = defineRpc({
  name: "probe.ws.open",
  input: z.object({ cwd: z.string() }),
  output,
});

export const wsArchiveRpc = defineRpc({
  name: "probe.ws.archive",
  input: z.object({ workspaceId: z.string() }),
  output,
});

export const wsListRpc = defineRpc({ name: "probe.ws.list", input: z.object({}), output });

export const wsRefreshRpc = defineRpc({
  name: "probe.ws.refresh",
  input: z.object({ workspaceId: z.string() }),
  output,
});

export const agentCreateRpc = defineRpc({
  name: "probe.agent.create",
  input: z.object({ workspaceId: z.string(), prompt: z.string().optional() }),
  output,
});

export const agentsListRpc = defineRpc({ name: "probe.agents.list", input: z.object({}), output });
