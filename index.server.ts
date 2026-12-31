import path from "node:path";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createCodeIndex } from "./server/code-index";
import { resolveDataDir } from "./server/data-dir";
import { createGitFetcher } from "./server/git/fetch";
import { createGitRepo } from "./server/git/repo";
import { createGitRunner, createMaestroRunner } from "./server/git/run";
import { registerHandlers } from "./server/handlers";
import { createJobs } from "./server/jobs";
import { createDeskLocks, createKeyedQueue } from "./server/locks";
import { createRegistry } from "./server/registry";
import { runStartupCleanup } from "./server/startup";
import type { ServerDeps } from "./server/types";

function createDeps(): ServerDeps {
  const now = (): Date => new Date();
  const dataDir = resolveDataDir();
  const runner = createGitRunner();
  const repoLocks = createKeyedQueue(); // 主仓锁：repo 与 fetcher 必须共用，否则 fetch 与 worktree 改动不会互相排队
  const repo = createGitRepo({ runner, repoLocks });
  const maestro = createMaestroRunner();
  const jobs = createJobs();
  const registry = createRegistry({ filePath: path.join(dataDir, "registry.json"), now });
  return {
    dataDir,
    now,
    registry,
    runner,
    maestro,
    repo,
    fetcher: createGitFetcher({ runner, repo, repoLocks, now }),
    deskLocks: createDeskLocks(),
    poolQueue: createKeyedQueue(),
    jobs,
    codeIndex: createCodeIndex({ maestro, jobs, registry }),
  };
}

/** 必须同步返回清理函数，否则宿主拒绝加载；读取 registry 等启动工作在返回之后进行。 */
export default function contribute(server: PluginServerContext): PluginCleanup {
  const deps = createDeps();
  const ready = (async () => {
    await deps.registry.load();
    await deps.runner.version();
  })();
  registerHandlers(server, deps, ready);
  void ready
    .then(() => runStartupCleanup(deps))
    .catch((error: unknown) => console.error("[polydesk] 启动清理失败", error));
  // 索引可以重建，终止不丢内容；不终止，它会在插件停用之后继续占用内存。
  // 没有定时器与订阅需要取消。仍在运行的 git 不终止：中途结束会留下改到一半的工作区，由续做与继续拆除重新判定
  return () => deps.codeIndex.stop();
}
