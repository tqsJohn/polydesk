import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  deskStatusRpc,
  dismissJobsRpc,
  expandPoolRpc,
  fetchAllRpc,
  jobWatchSubscription,
  knowledgeCollectRpc,
  knowledgeInboxRpc,
  listBranchesRpc,
  listPoolsRpc,
  listRescueRpc,
  openBranchRpc,
  poolGitStatusRpc,
  registerPoolRpc,
  registerWorkspacesRpc,
  removeDeskRpc,
  resetDeskRpc,
  resolveRescueRpc,
  startTaskRpc,
  takeoverPoolRpc,
  unregisterPoolRpc,
} from "../shared/rpc";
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

/** 注册全部 RPC 与订阅。ready 是启动工作（读取 registry 等）的完成信号，RPC 都等它完成才执行。 */
export function registerHandlers(server: Pick<PluginServerContext, "handle">, deps: ServerDeps, ready: Promise<void>): void {
  server.handle(listPoolsRpc, async (input, { paseo }) => {
    await ready;
    return listPools(deps, paseo, input);
  });
  server.handle(poolGitStatusRpc, async (input, { paseo }) => {
    await ready;
    return poolGitStatus(deps, paseo, input);
  });
  server.handle(registerPoolRpc, async (input, { paseo }) => {
    await ready;
    return registerPool(deps, paseo, input);
  });
  server.handle(takeoverPoolRpc, async (input, { paseo }) => {
    await ready;
    return takeoverPool(deps, paseo, input);
  });
  server.handle(unregisterPoolRpc, async (input, { paseo }) => {
    await ready;
    return unregisterPool(deps, paseo, input);
  });
  server.handle(expandPoolRpc, async (input, { paseo }) => {
    await ready;
    return expandPool(deps, paseo, input);
  });
  server.handle(registerWorkspacesRpc, async (input, { paseo }) => {
    await ready;
    return registerWorkspaces(deps, paseo, input);
  });
  server.handle(deskStatusRpc, async (input, { paseo }) => {
    await ready;
    return deskStatus(deps, paseo, input);
  });
  server.handle(fetchAllRpc, async (input, { paseo }) => {
    await ready;
    return fetchAll(deps, paseo, input);
  });
  server.handle(startTaskRpc, async (input, { paseo }) => {
    await ready;
    return startTask(deps, paseo, input);
  });
  server.handle(listBranchesRpc, async (input, { paseo }) => {
    await ready;
    return listBranches(deps, paseo, input);
  });
  server.handle(openBranchRpc, async (input, { paseo }) => {
    await ready;
    return openBranch(deps, paseo, input);
  });
  server.handle(resetDeskRpc, async (input, { paseo }) => {
    await ready;
    return resetDesk(deps, paseo, input);
  });
  server.handle(removeDeskRpc, async (input, { paseo }) => {
    await ready;
    return removeDesk(deps, paseo, input);
  });
  server.handle(listRescueRpc, async (input, { paseo }) => {
    await ready;
    return listRescue(deps, paseo, input);
  });
  server.handle(resolveRescueRpc, async (input, { paseo }) => {
    await ready;
    return resolveRescue(deps, paseo, input);
  });
  server.handle(knowledgeInboxRpc, async (input, { paseo }) => {
    await ready;
    return readKnowledgeInbox(deps, paseo, input);
  });
  server.handle(knowledgeCollectRpc, async (input, { paseo }) => {
    await ready;
    return collectKnowledge(deps, paseo, input);
  });
  server.handle(dismissJobsRpc, async (input, { paseo }) => {
    await ready;
    return dismissJobs(deps, paseo, input);
  });
  // job 表在内存中，不等 ready。订阅者已断开时 push 会 reject，由宿主随后调用返回的取消函数
  server.handle(jobWatchSubscription, ({ jobId }, { push }) =>
    deps.jobs.watch(jobId, (snapshot) => {
      void push(snapshot).catch(() => undefined);
    }),
  );
}
