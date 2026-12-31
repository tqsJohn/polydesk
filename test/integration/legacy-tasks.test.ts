// 1.7.0 及以前的 registry.json 中有 tasks。去掉任务功能之后不再读取它，但任何操作都不得改动，用户换回旧版时仍在。
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BOARD_FILE, SLOT_FILE } from "../../server/legacy-files";
import { openBranchRpc, registerPoolRpc, removeDeskRpc, resetDeskRpc, startTaskRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../support/harness";

const TASKS: readonly unknown[] = [
  {
    id: "T-01", title: "登录", status: "in_progress", assignedDesk: "work2", branch: "feat/old", repos: ["frontend"], notes: "备注",
    source: { kind: "maestro-issue", workspace: "/srv/pool/work1", issueId: "ISS-1", extra: 1 }, followUpTodos: ["补测试"], updatedAt: "2026-01-01T00:00:00.000Z",
  },
  { id: "T-02" }, // 缺字段
  { id: "T-03", title: "限流", status: "paused", repos: [], updatedAt: "" }, // 状态不认识
  { id: 4, title: null, status: "todo", repos: "frontend", updatedAt: 0 }, // 类型不对
  "不是对象",
];

let harness: Harness;
beforeEach(async () => {
  harness = await createHarness();
});
afterEach(() => harness.cleanup());

const registryPath = (): string => path.join(harness.dataDir, "registry.json");
const readSaved = async () => JSON.parse(await readFile(registryPath(), "utf8")) as { schemaVersion: number; pools: Array<{ cacheDirNames: string[]; tasks: unknown; desks: Array<{ name: string }> }> };
const exists = (file: string): Promise<boolean> => access(file).then(() => true, () => false);

it("修改设置、新建分支、打开已有分支、重置、删除工作区之后，旧的 tasks 逐字段不变，也不生成旧版的任务文件", async () => {
  const pool = await harness.registerPool();
  await harness.seedDesk("work2");
  await harness.fixture.commitRemote("frontend", "feat/a");
  await harness.fixture.git(harness.fixture.mainRepo("frontend"), "fetch", "--quiet");
  const saved = await readSaved();
  await writeFile(registryPath(), JSON.stringify({ ...saved, pools: [{ ...saved.pools[0], tasks: TASKS }] }));
  await harness.restart();
  expect(harness.deps.registry.error()).toBeNull();

  const workspaceDir = harness.deskPath("work2");
  const finish = async ({ jobId, ...rest }: { jobId?: string }): Promise<void> => {
    if (jobId === undefined) throw new Error(`job 没有启动：${JSON.stringify(rest)}`);
    expect(await harness.waitJob(jobId)).toMatchObject({ status: "succeeded" });
  };
  const confirmedHeads = (heads: Array<{ repo: string; headSha: string }>) => heads.map(({ repo, headSha }) => ({ repo, headSha }));

  const operations: Array<[string, () => Promise<void>]> = [
    ["修改设置", async () => {
      expect(await harness.call(registerPoolRpc, { name: pool.name, rootDir: pool.rootDir, cacheDirNames: ["dist"] })).toMatchObject({ ok: true });
    }],
    ["新建分支", async () => finish(await harness.call(startTaskRpc, { workspaceDir, mode: "new", branchName: "feat/new", repos: ["backend"] }))],
    ["打开已有分支", async () => {
      const request = { workspaceDir, branchName: "feat/a", purpose: "view" };
      await finish(await harness.call(openBranchRpc, { ...request, expectedRepos: ["frontend"] }));
    }],
    ["重置", async () => {
      const { heads } = await harness.call(resetDeskRpc, { workspaceDir });
      await finish(await harness.call(resetDeskRpc, { workspaceDir, confirmedHeads: confirmedHeads(heads) }));
    }],
    ["删除工作区", async () => {
      const target = { poolId: pool.id, deskName: "work2" };
      const { heads } = await harness.call(removeDeskRpc, target);
      await finish(await harness.call(removeDeskRpc, { ...target, confirmedHeads: confirmedHeads(heads) }));
    }],
  ];
  for (const [title, operate] of operations) {
    const before = await readFile(registryPath(), "utf8");
    await operate();
    expect(await readFile(registryPath(), "utf8"), `${title}写过 registry.json`).not.toBe(before);
    const { schemaVersion, pools } = await readSaved();
    expect({ schemaVersion, tasks: pools[0].tasks }, title).toEqual({ schemaVersion: 1, tasks: TASKS });
    for (const desk of ["work1", "work2"]) for (const name of [BOARD_FILE, SLOT_FILE]) {
      expect(await exists(path.join(harness.deskPath(desk), name)), `${title}：${desk} 中的 ${name}`).toBe(false);
    }
  }
  expect((await readSaved()).pools[0]).toMatchObject({ cacheDirNames: ["dist"], desks: [{ name: "work1" }] });
});
