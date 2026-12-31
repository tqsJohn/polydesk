// 重置、新建分支与打开已有分支都要切换代码，对代码索引的处理相同。
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type JobSnapshot, openBranchRpc, resetDeskRpc, startTaskRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../../test/support/harness";
import type { MaestroResult, PoolConfig } from "../types";

const OK: MaestroResult = { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, message: "" };
const SWITCHING = "工作区要切换代码，已停止，切换后重新建立";

let harness: Harness;
let poolId: string;
/** 已启动的 kg sync，按顺序；由测试或取消结束。 */
let syncs: Array<{ stopped: boolean; finish(): void }>;

const setEngine = (knowledgeEngine: PoolConfig["knowledgeEngine"]): Promise<void> => harness.deps.registry.mutate((draft) => {
  draft.pools[0].knowledgeEngine = knowledgeEngine;
});
const workspaceDir = (): string => harness.deskPath("work2");

const OPERATIONS: Array<[string, () => Promise<{ jobId?: string }>]> = [
  ["重置", async () => {
    const { heads } = await harness.call(resetDeskRpc, { workspaceDir: workspaceDir() });
    return harness.call(resetDeskRpc, { workspaceDir: workspaceDir(), confirmedHeads: heads.map(({ repo, headSha }) => ({ repo, headSha })) });
  }],
  ["新建分支", () => harness.call(startTaskRpc, { workspaceDir: workspaceDir(), mode: "new", branchName: "feat/new", repos: ["backend", "frontend"] })],
  ["打开已有分支", () => harness.call(openBranchRpc, { workspaceDir: workspaceDir(), branchName: "feat/a", purpose: "develop", expectedRepos: ["backend", "frontend"] })],
];
async function run(operate: () => Promise<{ jobId?: string }>): Promise<JobSnapshot> {
  const { jobId, ...rest } = await operate();
  if (jobId === undefined) throw new Error(`job 没有启动：${JSON.stringify(rest)}`);
  return harness.waitJob(jobId);
}

beforeEach(async () => {
  harness = await createHarness();
  poolId = (await harness.registerPool()).id;
  await harness.seedDesk("work2");
  await mkdir(path.join(workspaceDir(), ".workflow"));
  for (const repo of ["backend", "frontend"]) {
    await harness.fixture.commitRemote(repo, "feat/a");
    await harness.fixture.git(harness.fixture.mainRepo(repo), "fetch", "--quiet");
  }
  syncs = [];
  const { maestro } = harness.deps;
  harness.deps.maestro = {
    ...maestro,
    run: (args, options) => (args[0] !== "kg" ? maestro.run(args, options) : new Promise((resolve) => {
      const sync = { stopped: false, finish: () => resolve(OK) };
      syncs.push(sync);
      options.signal?.addEventListener("abort", () => {
        sync.stopped = true;
        resolve({ ...OK, ok: false, code: null });
      });
    })),
  };
  await setEngine("maestro");
});
afterEach(async () => {
  await harness.deps.codeIndex.stop();
  await harness.cleanup();
});

describe.each(OPERATIONS)("%s", (_name, operate) => {
  /** 该工作区正在建立索引，返回它的 jobId。 */
  async function indexing(): Promise<string> {
    await harness.deps.codeIndex.request(poolId, ["work2"]);
    await vi.waitFor(() => expect(syncs).toHaveLength(1), 5_000);
    return harness.deps.jobs.running(poolId)[0];
  }

  it("切换之前停止正在建立的索引，不算失败；切换之后重新建立", async () => {
    const old = await indexing();
    const seen: boolean[] = [];
    harness.onGit((args) => args[0] === "switch", async () => void seen.push(syncs[0].stopped));
    expect(await run(operate)).toMatchObject({ status: "succeeded" });
    expect(new Set(seen)).toEqual(new Set([true]));
    expect(harness.deps.jobs.get(old)).toMatchObject({ status: "succeeded", steps: [{ status: "done", message: SWITCHING }] });
    await vi.waitFor(() => expect(syncs).toHaveLength(2), 5_000);
    expect(harness.deps.codeIndex.failedJob(harness.deps.registry.read().pools[0])).toBeUndefined();
  });

  it.each([["backend", "一个仓都没有切换"], ["frontend", "已切换了一个仓"]])("%s 切换失败（%s）时，同样重新建立", async (repo) => {
    await indexing();
    harness.onGit((args) => args[0] === "switch", async ({ cwd }) => (cwd === path.join(workspaceDir(), repo) ? "fail" : undefined));
    expect(await run(operate)).toMatchObject({ status: "failed" });
    expect(syncs[0].stopped).toBe(true);
    await vi.waitFor(() => expect(syncs).toHaveLength(2), 5_000);
  });

  it.each([["none", 0], ["maestro", 1]] as const)("期间知识引擎改为 %s 时，按新的设置决定是否建立", async (engine, count) => {
    await setEngine(engine === "none" ? "maestro" : "none");
    harness.onGit((args) => args[0] === "fetch", async () => {
      if (harness.deps.registry.read().pools[0].knowledgeEngine !== engine) await setEngine(engine);
    });
    expect(await run(operate)).toMatchObject({ status: "succeeded" });
    expect(harness.deps.jobs.running(poolId)).toHaveLength(count);
  });
});
