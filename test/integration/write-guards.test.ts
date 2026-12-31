// 每个写操作 RPC 都要经过三道守卫：registry 不可读、Git 版本过低、归属标记不符或缺失。
// 守卫只有一份实现，但是否每个写操作都调用了它，只有逐个调用才能确认。
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginRpcContract } from "@getpaseo/plugin";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGitRunner } from "../../server/git/run";
import type { GitRunner } from "../../server/types";
import * as rpc from "../../shared/rpc";
import { createHarness, type Harness } from "../support/harness";

const {
  expandPoolRpc, fetchAllRpc, listRescueRpc, registerPoolRpc, registerWorkspacesRpc, removeDeskRpc, resetDeskRpc, resolveRescueRpc,
  startTaskRpc, takeoverPoolRpc, unregisterPoolRpc,
} = rpc;

const REPOS = ["backend", "frontend", "middleware"];
const RESCUE_REF = "refs/polydesk/rescue/work2/20260101T000000000Z";
const OTHER_REGISTRY = "11111111-2222-4333-8444-555555555555";

// ---- 夹具：整个文件共用，每条用例前复原 registry.json 与归属标记 ----

interface GuardContext { poolId: string; desk: string; heads: Array<{ repo: string; headSha: string }>; rescueSha: string }

let harness: Harness;
let ctx: GuardContext;
let registryBytes: Buffer;
let ownerBytes: Buffer;
let realRunner: GitRunner;

const registryFile = (): string => path.join(harness.dataDir, "registry.json");
const ownerFile = (): string => path.join(harness.fixture.rootDir, ".polydesk-owner.json");
const git = (cwd: string, ...args: string[]): Promise<string> => harness.fixture.git(cwd, ...args);
/** 不存在时为 null，是目录时为其中的条目。 */
const readBytes = (file: string): Promise<Buffer | string[] | null> =>
  readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    if (error.code === "EISDIR") return readdir(file);
    throw error;
  });

beforeAll(async () => {
  harness = await createHarness();
  realRunner = harness.deps.runner;
  const { id: poolId } = await harness.registerPool();
  expect((await harness.expand(2, 2)).status).toBe("succeeded");
  const desk = harness.deskPath("work2");
  const frontend = path.join(desk, "frontend");
  const rescueSha = await harness.fixture.commit(frontend, "detached.txt", "detached\n");
  await git(frontend, "update-ref", RESCUE_REF, rescueSha);
  const heads = await Promise.all(REPOS.map(async (repo) => ({ repo, headSha: await git(path.join(desk, repo), "rev-parse", "HEAD") })));
  ctx = { poolId, desk, heads, rescueSha };
  [registryBytes, ownerBytes] = await Promise.all([readFile(registryFile()), readFile(ownerFile())]);
});
afterAll(() => harness.cleanup());

beforeEach(async () => {
  harness.deps.runner = realRunner;
  await rm(registryFile(), { recursive: true, force: true });
  await Promise.all([writeFile(registryFile(), registryBytes, { mode: 0o600 }), writeFile(ownerFile(), ownerBytes)]);
  await harness.restart();
});

// ---- 写操作表 ----

/** 标记属于其他 registryId（onForeign）或缺失（onMissing）时的预期。 */
interface WriteCase { contract: PluginRpcContract; input(): unknown; onForeign: "not_owner" | "ok"; onMissing: "not_owner" | "ok" }

const guarded = (contract: PluginRpcContract, input: () => unknown): WriteCase => ({
  contract, input, onForeign: "not_owner", onMissing: "not_owner",
});
const WRITES: WriteCase[] = [
  { ...guarded(registerPoolRpc, () => ({ name: "测试系统", rootDir: harness.fixture.rootDir })), onMissing: "ok" },
  { contract: takeoverPoolRpc, input: () => ({ rootDir: harness.fixture.rootDir }), onForeign: "ok", onMissing: "ok" },
  { ...guarded(unregisterPoolRpc, () => ({ poolId: ctx.poolId, confirmedDeskNames: ["work2"] })), onMissing: "ok" },
  guarded(expandPoolRpc, () => ({ poolId: ctx.poolId, startIndex: 2, endIndex: 3 })),
  guarded(registerWorkspacesRpc, () => ({ poolId: ctx.poolId })),
  guarded(fetchAllRpc, () => ({ workspaceDir: ctx.desk })),
  guarded(startTaskRpc, () => ({ workspaceDir: ctx.desk, mode: "new", branchName: "feat/guard", repos: ["frontend"] })),
  guarded(rpc.openBranchRpc, () => ({ workspaceDir: ctx.desk, branchName: "feat/guard", purpose: "develop", expectedRepos: ["frontend"] })),
  guarded(resetDeskRpc, () => ({ workspaceDir: ctx.desk, confirmedHeads: ctx.heads })),
  guarded(removeDeskRpc, () => ({ poolId: ctx.poolId, deskName: "work2", confirmedHeads: ctx.heads })),
  guarded(resolveRescueRpc, () => ({ poolId: ctx.poolId, repo: "frontend", ref: RESCUE_REF, sha: ctx.rescueSha, action: "delete" })),
  guarded(rpc.knowledgeCollectRpc, () => ({ poolId: ctx.poolId })),
];
const CASES = WRITES.map((write): [string, WriteCase] => [write.contract.name, write]);

/** 各写操作输出中共有的部分。 */
interface WriteOutput { ok?: boolean; blockedReason?: string; jobId?: string; warnings?: string[]; previousRegistryId?: string }
const run = async ({ contract, input }: WriteCase): Promise<WriteOutput> => (await harness.call(contract, input())) as WriteOutput;

// ---- 不变性 ----

/** 写操作可能改动的全部内容。用夹具的 git 读取，不经过插件的 runner。 */
async function snapshotAll() {
  const mains = REPOS.map((repo) => harness.fixture.mainRepo(repo));
  const [registry, owner, worktrees, refs, desks, backups] = await Promise.all([
    readBytes(registryFile()),
    readBytes(ownerFile()),
    Promise.all(mains.map((repo) => git(repo, "worktree", "list", "--porcelain"))),
    Promise.all(mains.map((repo) => git(repo, "for-each-ref", "--format=%(refname) %(objectname)"))),
    Promise.all(REPOS.map(async (repo) => {
      const cwd = path.join(ctx.desk, repo);
      return [await git(cwd, "rev-parse", "HEAD"), await git(cwd, "status", "--porcelain")];
    })),
    readdir(path.join(harness.dataDir, "backups"), { recursive: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }),
  ]);
  const workspaceCalls = harness.paseo.calls.filter(({ method }) => /^workspaces\.(open|create|archive)$/.test(method)).length;
  return { registry, owner, worktrees, refs, desks, backups: backups.sort(), workspaceCalls };
}

/** 拒绝，且没有改动任何内容。around 在取得调用前的快照之后执行调用。 */
async function expectRefused(write: WriteCase, reason: string, around = (call: () => Promise<WriteOutput>) => call()): Promise<void> {
  const before = await snapshotAll();
  const output = await around(() => run(write));
  expect(output.blockedReason).toBe(reason);
  expect(output.ok ?? false).toBe(false);
  expect(output.jobId).toBeUndefined();
  expect(await snapshotAll()).toEqual(before);
}

it("T489 T490 T491 表格覆盖全部写操作", () => {
  const reads: PluginRpcContract[] = [
    rpc.listPoolsRpc, rpc.deskStatusRpc, rpc.poolGitStatusRpc, listRescueRpc, rpc.knowledgeInboxRpc, rpc.listBranchesRpc,
    rpc.dismissJobsRpc, // 只改插件内存中的记录
  ];
  const writes = Object.entries(rpc)
    .filter(([name]) => name.endsWith("Rpc"))
    .map(([, contract]) => contract as PluginRpcContract)
    .filter((contract) => !reads.includes(contract));
  expect(WRITES.map(({ contract }) => contract.name).sort()).toEqual(writes.map(({ name }) => name).sort());
});

// ---- T491 ----

const editRegistry = async (change: (registry: Record<string, unknown>) => void): Promise<void> => {
  const registry = JSON.parse(registryBytes.toString("utf8")) as Record<string, unknown>;
  change(registry);
  await writeFile(registryFile(), JSON.stringify(registry));
};

/** root 不受文件权限限制，chmod 之后仍能读取，所以改用同名目录（EISDIR）。 */
const isRoot = process.getuid?.() === 0;
async function removePermission(): Promise<void> {
  if (!isRoot) return chmod(registryFile(), 0o000);
  await rm(registryFile());
  await mkdir(registryFile());
}

describe("T491 registry 不可读", () => {
  const damages: Array<[string, () => Promise<void>]> = [
    ["不是合法 JSON", () => writeFile(registryFile(), "{ broken")],
    ["不符合 schema", () => editRegistry((registry) => void (registry.pools = "work2"))],
    ["schemaVersion 更高", () => editRegistry((registry) => void (registry.schemaVersion = Number(registry.schemaVersion) + 1))],
    ["没有读取权限", removePermission],
  ];
  const table = damages.flatMap(([damageName, damage]) =>
    CASES.map(([name, write]) => [damageName, name, damage, write] as const));

  it.each(table)("T491 %s：%s 返回 registry_error 且文件逐字节不变", async (_damageName, _name, damage, write) => {
    await damage();
    const restorePermission = async (): Promise<void> => (isRoot ? undefined : chmod(registryFile(), 0o600));
    const { mode } = await stat(registryFile());
    await restorePermission(); // 快照要读取文件的字节
    await expectRefused(write, "registry_error", async (call) => {
      await chmod(registryFile(), mode);
      await harness.restart(); // 相当于插件重新启动时文件已损坏
      const output = await call();
      await restorePermission();
      return output;
    });
  });
});

// ---- T489 ----

const readRegistryId = async (file: string): Promise<string> => (JSON.parse(await readFile(file, "utf8")) as { registryId: string }).registryId;

async function expectFetchWorks(): Promise<void> {
  const { jobId } = await harness.call(fetchAllRpc, { workspaceDir: ctx.desk });
  if (jobId === undefined) throw new Error("fetch-all 没有启动");
  expect((await harness.waitJob(jobId)).status).toBe("succeeded");
}

/** 用只输出版本号的 sh 脚本代替 git，本机没有低于 2.38 的真实版本（K-13）；Windows 不能执行该脚本。 */
async function useOldGit(): Promise<void> {
  const script = path.join(harness.fixture.root, "old-git");
  await writeFile(script, "#!/bin/sh\necho 'git version 2.37.0'\n", { mode: 0o755 });
  const old = createGitRunner({ gitPath: script });
  harness.deps.runner = { run: realRunner.run, version: () => old.version() };
}

const setOwner = (registryId: string): Promise<void> => writeFile(ownerFile(), JSON.stringify({ registryId }));

describe("T489 Git 版本与归属", () => {
  it.each(CASES)("T489 Git 2.37.0：%s 返回 git_too_old", async (_name, write) => {
    await useOldGit();
    await expectRefused(write, "git_too_old");
  });

  it.each(CASES)("T489 标记属于其他 registryId：%s", async (_name, write) => {
    await setOwner(OTHER_REGISTRY);
    if (write.onForeign === "not_owner") return expectRefused(write, "not_owner");
    expect(await run(write)).toMatchObject({ ok: true, previousRegistryId: OTHER_REGISTRY });
    expect(await readRegistryId(ownerFile())).toBe(await readRegistryId(registryFile()));
  });

  it("T489 接管后 fetch-all 可继续", async () => {
    await setOwner(OTHER_REGISTRY);
    expect(await harness.call(fetchAllRpc, { workspaceDir: ctx.desk })).toEqual({ blockedReason: "not_owner" });
    expect((await harness.call(takeoverPoolRpc, { rootDir: harness.fixture.rootDir })).ok).toBe(true);
    await expectFetchWorks();
  });

  it("T489 rescue.list 在 git_too_old 与 not_owner 时仍返回列表且不删除", async () => {
    const frontend = harness.fixture.mainRepo("frontend");
    const redundant = "refs/polydesk/rescue/work2/20260102T000000000Z";
    await git(frontend, "update-ref", redundant, await git(frontend, "rev-parse", "refs/remotes/origin/main"));
    const before = await snapshotAll();
    const list = () => harness.call(listRescueRpc, { poolId: ctx.poolId });

    // 冗余的只是略过，不删除
    await useOldGit();
    expect(await list()).toMatchObject({ blockedReason: "git_too_old", items: [{ ref: RESCUE_REF, sha: ctx.rescueSha }] });
    expect(await snapshotAll()).toEqual(before);

    harness.deps.runner = realRunner;
    await setOwner(OTHER_REGISTRY);
    expect(await list()).toMatchObject({ blockedReason: "not_owner", items: [{ ref: RESCUE_REF, sha: ctx.rescueSha }] });
    expect((await snapshotAll()).refs).toEqual(before.refs);

    // 归属恢复后才删除冗余的那一个，说明前两次确实是守卫拦下的
    await writeFile(ownerFile(), ownerBytes);
    expect((await list()).blockedReason).toBeUndefined();
    expect(await git(frontend, "for-each-ref", "--format=%(refname)", "refs/polydesk/")).toBe(RESCUE_REF);
  });
});

// ---- T490 ----

describe("T490 归属标记缺失", () => {
  it.each(CASES)("T490 标记缺失：%s", async (name, write) => {
    await rm(ownerFile());
    if (write.onMissing === "not_owner") {
      await expectRefused(write, "not_owner"); // 快照中标记为 null，因此也说明没有重建
      expect(await readBytes(ownerFile())).toBeNull();
      return;
    }
    const output = await run(write);
    expect(output.ok).toBe(true);
    if (name === unregisterPoolRpc.name) {
      expect(await readBytes(ownerFile())).toBeNull();
      return;
    }
    expect(await readRegistryId(ownerFile())).toBe(await readRegistryId(registryFile()));
    if (name === registerPoolRpc.name) expect(output.warnings).toContain("归属文件缺失，已重新创建");
    else expect(output.previousRegistryId).toBeUndefined();
  });

  it("T490 标记内容不是合法 JSON 时除 takeover 外都返回 not_owner", async () => {
    await writeFile(ownerFile(), "{ broken");
    for (const write of WRITES.filter(({ contract }) => contract !== takeoverPoolRpc)) await expectRefused(write, "not_owner");
    expect(await harness.call(takeoverPoolRpc, { rootDir: harness.fixture.rootDir })).toEqual({ ok: true });
    expect(await readRegistryId(ownerFile())).toBe(await readRegistryId(registryFile()));
  });

  it("T490 重新注册后 fetch-all 可继续", async () => {
    await rm(ownerFile());
    expect(await harness.call(fetchAllRpc, { workspaceDir: ctx.desk })).toEqual({ blockedReason: "not_owner" });
    await harness.registerPool();
    await expectFetchWorks();
  });
});
