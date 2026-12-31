// 服务端测试环境：真实 Git、真实 registry 与锁，只有 Paseo 是内存实现；RPC 走完整的契约校验。
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { PluginRpcContract, RpcOutput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createCodeIndex } from "../../server/code-index";
import { createGitFetcher } from "../../server/git/fetch";
import { createGitRepo } from "../../server/git/repo";
import { createGitRunner, createMaestroRunner } from "../../server/git/run";
import { registerHandlers } from "../../server/handlers";
import { createJobs } from "../../server/jobs";
import { createDeskLocks, createKeyedQueue } from "../../server/locks";
import { createRegistry } from "../../server/registry";
import { runStartupCleanup } from "../../server/startup";
import type {
  DeskRecord, Done, GitCommandClass, GitResult, GitRunner, MaestroRunner, PoolConfig, Registry, ServerDeps,
} from "../../server/types";
import { type DeskState, expandPoolRpc, type JobSnapshot, type PoolSummary, registerPoolRpc, type RepoConfig } from "../../shared/rpc";
import { createFakePaseo, type FakePaseo } from "./fake-paseo";
import { createGitFixture, type GitFixture } from "./git-fixture";

export interface GitCall { args: readonly string[]; cwd: string }
type GitHook = (call: GitCall) => Promise<void | "fail">;

export interface Harness {
  fixture: GitFixture;
  paseo: FakePaseo;
  /** 生命周期内是同一个对象，handler 每次都从它读取，测试可以直接替换其字段。repo 与 fetcher 持有创建时的 runner，换掉 deps.runner 不影响它们。 */
  deps: ServerDeps;
  dataDir: string;
  /** 入参与返回值都经契约的 schema 解析。 */
  call<C extends PluginRpcContract>(contract: C, input: unknown): Promise<RpcOutput<C>>;
  waitJob(jobId: string): Promise<JobSnapshot>;
  deskPath(name: string): string;
  registerPool(options?: {
    name?: string;
    copyIgnoredFiles?: string[];
    syncFiles?: string[];
    cacheDirNames?: string[];
    deskPrefix?: string;
    repos?: RepoConfig[];
  }): Promise<PoolSummary>;
  /** 等到随之建立的代码索引也结束，否则它会与后面的操作同时进行。 */
  expand(startIndex: number, endIndex: number): Promise<JobSnapshot>;
  /** 等到全部建立代码索引的 job 结束。 */
  waitIndex(): Promise<void>;
  /** 不经 expand 建一张分身书桌：直接挂载全部子仓并写入记录。编号取名称末尾的数字。 */
  seedDesk(name: string, state?: DeskState): Promise<DeskRecord>;
  /** 之后第 nth 次 mutate 直接失败，文件不变。 */
  failRegistryWrite(nth: number): void;
  /**
   * 在匹配的命令即将执行时调用 hook，返回 "fail" 则不执行命令。改动类命令的 hook 在调用方的 beforeStart 通过之后执行，
   * 此时已占用名额，可能还持有主仓锁：其中只用 fixture.git 与 fs，不得等待需要主仓锁或长命令名额的操作。
   */
  onGit(match: (args: readonly string[]) => boolean, hook: GitHook): void;
  /** 已经执行（或被 hook 改为失败）的命令，不含没有通过 beforeStart 的。 */
  gitCalls(): GitCall[];
  /** 交给 maestro runner 的命令，含没有启动进程的；available() 记为 --version，用到缓存时也记。实际启动的进程见 createFakeMaestro 的 calls()。 */
  maestroCalls(): Array<{ cwd: string; args: readonly string[] }>;
  /** 占住一个主仓的锁（同时占 1 个长命令名额）或若干长命令名额，全部占到后返回；调用返回的函数放行。 */
  holdGit(target: { mainRepo: string } | { slots: number }): Promise<() => Promise<void>>;
  /** 等到已启动的命令都已结束，且 200 毫秒内没有新的命令到达 runner；到达后仍在排队的只算到达，不等它。 */
  waitGitIdle(): Promise<void>;
  /** 模拟插件重启：内存中的 job、锁与 fetch 记录全部清空，重新读取 registry。 */
  restart(): Promise<void>;
  cleanup(): Promise<void>;
}

const HOOK_FAILURE = "模拟失败";
const FAILED_RESULT: GitResult = {
  ok: false, code: 1, stdout: "", stderr: HOOK_FAILURE, timedOut: false, truncated: false, message: HOOK_FAILURE,
};
const IDLE_MS = 200;

export async function createHarness(options: {
  repos?: Array<{ name: string; trunk?: string; remote?: boolean }>;
  /** 覆盖在夹具的环境变量之上。 */
  env?: NodeJS.ProcessEnv;
  gitPath?: string;
  timeouts?: Partial<Record<GitCommandClass, number | null>>;
  maxBuffer?: number;
  /** 默认指向不存在的文件，测试不会启动本机的 maestro。 */
  maestroPath?: string;
  maestroTimeoutMs?: number;
} = {}): Promise<Harness> {
  const { repos, env, maestroPath, maestroTimeoutMs, ...runnerOptions } = options;
  const fixture = await createGitFixture({ repos });
  const paseo = createFakePaseo();
  const dataDir = path.join(fixture.root, "data");

  // ---- runner ----
  const calls: GitCall[] = [];
  const hooks: Array<{ match: (args: readonly string[]) => boolean; hook: GitHook }> = [];
  let running = 0; // 已启动还没有结束的命令
  let lastActivity = 0;

  /** 记录命令，再依次执行匹配的 hook。返回 false 表示不执行该命令。 */
  async function enter(call: GitCall): Promise<boolean> {
    calls.push(call);
    for (const { match, hook } of hooks) {
      if (match(call.args) && (await hook(call)) === "fail") return false;
    }
    return true;
  }

  const realRunner = createGitRunner({ ...runnerOptions, env: { ...fixture.env, ...env } });
  const runner: GitRunner = {
    version: () => realRunner.version(),
    async run(args, runOptions) {
      lastActivity = Date.now();
      let started = false;
      const start = async (): Promise<boolean> => {
        started = await enter({ args, cwd: runOptions.cwd });
        if (started) running += 1;
        return started;
      };
      try {
        if (runOptions.class === "query") return (await start()) ? await realRunner.run(args, runOptions) : FAILED_RESULT;
        return await realRunner.run(args, {
          ...runOptions,
          async beforeStart(): Promise<Done> {
            const checked: Done = runOptions.beforeStart ? await runOptions.beforeStart() : { ok: true };
            if (!checked.ok) return checked;
            return (await start()) ? { ok: true } : { ok: false, message: HOOK_FAILURE };
          },
        });
      } finally {
        if (started) running -= 1;
        lastActivity = Date.now();
      }
    },
  };

  // ---- maestro ----
  const maestroCalls: Array<{ cwd: string; args: readonly string[] }> = [];
  const realMaestro = createMaestroRunner({
    maestroPath: maestroPath ?? path.join(fixture.root, "no-maestro"),
    timeoutMs: maestroTimeoutMs,
    kgSyncTimeoutMs: maestroTimeoutMs ?? 15_000,
    // HOME 已隔离，本机的 MAESTRO_HOME 也不能沿用
    env: { ...fixture.env, ...env, MAESTRO_HOME: undefined },
  });
  const maestro: MaestroRunner = {
    available() {
      maestroCalls.push({ cwd: os.tmpdir(), args: ["--version"] });
      return realMaestro.available();
    },
    run(args, runOptions) {
      maestroCalls.push({ cwd: runOptions.cwd, args });
      return realMaestro.run(args, runOptions);
    },
  };

  // ---- 依赖 ----
  let writesUntilFailure = 0;

  function openRegistry(): Registry {
    const registry = createRegistry({ filePath: path.join(dataDir, "registry.json"), now: () => deps.now() });
    return {
      ...registry,
      async mutate(fn) {
        if (writesUntilFailure > 0 && (writesUntilFailure -= 1) === 0) throw new Error("模拟 registry 写入失败");
        return registry.mutate(fn);
      },
    };
  }

  const repoLocks = createKeyedQueue();
  const repo = createGitRepo({ runner, repoLocks });

  /** 只在插件进程的内存中、重启即丢失的部分。 */
  function createVolatile(): Pick<ServerDeps, "registry" | "fetcher" | "deskLocks" | "poolQueue" | "jobs" | "codeIndex"> {
    const jobs = createJobs();
    const registry = openRegistry();
    return {
      registry,
      fetcher: createGitFetcher({ runner, repo, repoLocks, now: () => deps.now() }),
      deskLocks: createDeskLocks(),
      poolQueue: createKeyedQueue(),
      jobs,
      // 测试会替换 deps.maestro，用到时才读取
      codeIndex: createCodeIndex({ get maestro() { return deps.maestro; }, jobs, registry }),
    };
  }
  const deps: ServerDeps = { dataDir, now: () => new Date(), runner, maestro, repo, ...createVolatile() };

  // ---- RPC ----
  type Handler = (input: unknown, context: unknown) => unknown;
  const handlers = new Map<string, Handler>();
  const server = {
    handle: (contract: { name: string }, handler: Handler) => void handlers.set(contract.name, handler),
  } as unknown as Pick<PluginServerContext, "handle">;

  async function boot(): Promise<void> {
    const ready = deps.registry.load();
    registerHandlers(server, deps, ready);
    await ready;
  }

  async function call<C extends PluginRpcContract>(contract: C, input: unknown): Promise<RpcOutput<C>> {
    const handler = handlers.get(contract.name);
    if (!handler) throw new Error(`没有注册 ${contract.name}`);
    const output = await handler(contract.input.parse(input), { paseo: paseo.api });
    return contract.output.parse(output) as RpcOutput<C>;
  }

  // ---- 操作 ----
  const deskPath = (name: string): string => path.join(fixture.rootDir, name);

  function onlyPool(): PoolConfig {
    const { pools } = deps.registry.read();
    if (pools.length !== 1) throw new Error(`应当只有一个项目，实际有 ${pools.length} 个`);
    return pools[0];
  }

  const waitJob = (jobId: string): Promise<JobSnapshot> => new Promise((resolve) => {
    const stop = deps.jobs.watch(jobId, (snapshot) => {
      if (snapshot.status === "running") return;
      resolve(snapshot);
      queueMicrotask(() => stop()); // 首个快照在 watch 返回之前就会推送
    });
  });

  async function waitIndex(): Promise<void> {
    const running = deps.registry.read().pools.flatMap(({ id }) => deps.jobs.running(id));
    await Promise.all(running.filter((jobId) => deps.jobs.get(jobId)?.kind === "index").map(waitJob));
  }

  async function holdGit(target: { mainRepo: string } | { slots: number }): Promise<() => Promise<void>> {
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    // 放行后返回 ok: false，占位命令因此不会执行，也不进入 gitCalls()
    const occupy = (start: (beforeStart: () => Promise<Done>) => Promise<unknown>): { entered: Promise<void>; finished: Promise<unknown> } => {
      let finished: Promise<unknown> = Promise.resolve();
      const entered = new Promise<void>((resolve, reject) => {
        finished = start(async () => {
          resolve();
          await released;
          return { ok: false, message: "测试占位，未执行" };
        });
        // 没有进入 beforeStart 就结束的，说明没有占到
        void finished.then(() => reject(new Error("holdGit 没有占到名额")), reject);
      });
      return { entered, finished };
    };
    const holds = "mainRepo" in target
      ? [occupy((beforeStart) => repo.switchCreate(target.mainRepo, "hold", "HEAD", beforeStart))]
      : Array.from({ length: target.slots }, () =>
          occupy((beforeStart) => runner.run(["branch", "hold", "HEAD"], { cwd: anyMainRepo(), class: "mutate", beforeStart })));
    await Promise.all(holds.map(({ entered }) => entered));
    return async () => {
      release();
      await Promise.all(holds.map(({ finished }) => finished));
    };
  }

  const anyMainRepo = (): string => fixture.mainRepo(repos?.[0]?.name ?? "frontend");

  await boot();
  return {
    fixture,
    paseo,
    deps,
    dataDir,
    call,
    waitJob,
    deskPath,
    async registerPool(input = {}) {
      const output = await call(registerPoolRpc, { name: "测试系统", rootDir: fixture.rootDir, ...input });
      if (!output.ok || !output.pool) throw new Error(`注册没有成功：${JSON.stringify(output)}`);
      return output.pool;
    },
    async expand(startIndex, endIndex) {
      const output = await call(expandPoolRpc, { poolId: onlyPool().id, startIndex, endIndex });
      if (!output.jobId) throw new Error(`新建工作区没有启动：${JSON.stringify(output)}`);
      const snapshot = await waitJob(output.jobId);
      await waitIndex();
      return snapshot;
    },
    waitIndex,
    async seedDesk(name, state = "ready") {
      const pool = onlyPool();
      const index = Number(/\d+$/.exec(name)?.[0]);
      if (!Number.isInteger(index)) throw new Error(`工作区名须以数字结尾：${name}`);
      for (const { name: repoName, defaultRef } of pool.repos) {
        await fixture.git(fixture.mainRepo(repoName), "worktree", "add", "--detach", path.join(deskPath(name), repoName), defaultRef);
      }
      const desk: DeskRecord = { index, name, state };
      await deps.registry.mutate((draft) => {
        draft.pools.find(({ id }) => id === pool.id)?.desks.push(desk);
      });
      return desk;
    },
    failRegistryWrite(nth) {
      writesUntilFailure = nth;
    },
    onGit: (match, hook) => void hooks.push({ match, hook }),
    gitCalls: () => [...calls],
    maestroCalls: () => [...maestroCalls],
    holdGit,
    async waitGitIdle() {
      const start = Date.now();
      while (running > 0 || Date.now() - Math.max(start, lastActivity) < IDLE_MS) await sleep(20);
    },
    async restart() {
      await deps.codeIndex.stop();
      Object.assign(deps, createVolatile());
      await boot();
      await runStartupCleanup(deps);
    },
    async cleanup() {
      await deps.codeIndex.stop();
      await fixture.cleanup();
    },
  };
}
