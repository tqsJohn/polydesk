// 中止点的编号与应有结果见 remove-abort-matrix.md；S0 指归档前的 state。
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DeskState, fetchAllRpc, type JobSnapshot, registerPoolRpc, registerWorkspacesRpc, removeDeskRpc, resetDeskRpc, startTaskRpc,
} from "../../shared/rpc";
import { knowledgeCollectRpc } from "../../shared/rpc";
import { createFakeMaestro, type FakeMaestro, seedCandidate } from "../../test/support/fake-maestro";
import { createGitFixture, makeFifo } from "../../test/support/git-fixture";
import { createHarness, type Harness } from "../../test/support/harness";
import { listBackups } from "../backup";
import { DEFAULT_MAESTROIGNORE } from "../code-index";
import { utcStamp } from "../data-dir";
import { BOARD_FILE, seal, SLOT_FILE } from "../legacy-files";
import { readDeskActivity } from "../paseo";
import type { DeskLockHolder, DeskRecord } from "../types";
import type { PoolConfig } from "../types";

// 只用来让指定的改名失败；没有设置时执行真实的函数
const faults = vi.hoisted(() => ({ rename: undefined as ((source: string) => boolean) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (source: string, target: string) => {
      if (faults.rename?.(source)) throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
      await actual.rename(source, target);
    },
  };
});

type RemoveInput = RpcInput<typeof removeDeskRpc>;
type RemoveOutput = RpcOutput<typeof removeDeskRpc>;
interface Finished { snapshot: JobSnapshot; holder: DeskLockHolder | null; state: DeskState | undefined }

/** 注册后按名称排序，job 按这个顺序处理。 */
const REPOS = ["backend", "frontend", "middleware"];
const S0: DeskState[] = ["ready", "creating", "removing"];

let harness: Harness;
/** 测试自己建立的临时目录等，与 harness 一起清理。 */
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await harness.cleanup();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** 注册三仓系统，并挂载好书桌 work2。 */
async function use(state: DeskState = "ready", options: Parameters<typeof createHarness>[0] = {}): Promise<void> {
  harness = await createHarness(options);
  await harness.registerPool();
  await harness.seedDesk("work2", state);
}

// ---- 读取 ----

const git = (cwd: string, ...args: string[]): Promise<string> => harness.fixture.git(cwd, ...args);
const repoPath = (repo: string, ...names: string[]): string => path.join(harness.deskPath("work2"), repo, ...names);
const mainPath = (repo: string, ...names: string[]): string => path.join(harness.fixture.mainRepo(repo), ...names);
const awayPath = (name: string): string => path.join(harness.fixture.root, `away-${name}`);
const commit = (repo: string, file: string): Promise<string> => harness.fixture.commit(repoPath(repo), file, file);
const headOf = (cwd: string): Promise<string> => git(cwd, "rev-parse", "HEAD");
const registryText = (): Promise<string> => readFile(path.join(harness.dataDir, "registry.json"), "utf8");
const poolId = (): string => harness.deps.registry.read().pools[0].id;
const desk = (name = "work2"): DeskRecord | undefined =>
  harness.deps.registry.read().pools[0].desks.find((record) => record.name === name);
const holder = (name = "work2"): DeskLockHolder | null => harness.deps.deskLocks.holder(`${poolId()}/${name}`);

const callsOf = (...command: string[]) => harness.gitCalls().filter(({ args }) => command.every((word, index) => args[index] === word));
const paseoCalls = (method: string) => harness.paseo.calls.filter((call) => call.method === method);
/** work2 中新建的 Workspace。补注册时主书桌本来就会新建一个，不计入。 */
const created = () => paseoCalls("workspaces.create").filter(({ args }) => JSON.stringify(args).includes(harness.deskPath("work2")));
const isRegistered = async (repo: string, name = "work2"): Promise<boolean> =>
  (await git(harness.fixture.mainRepo(repo), "worktree", "list", "--porcelain")).split("\n").includes(`worktree ${path.join(harness.deskPath(name), repo)}`);
const registeredRepos = async (name = "work2"): Promise<string[]> => {
  const flags = await Promise.all(REPOS.map((repo) => isRegistered(repo, name)));
  return REPOS.filter((_, index) => flags[index]);
};
/** 主仓中为 work2 保管的提交，按时间排列。 */
const rescued = async (repo: string): Promise<string[]> =>
  (await git(harness.fixture.mainRepo(repo), "for-each-ref", "--format=%(objectname)", "refs/polydesk/rescue/work2/")).split("\n").filter(Boolean);
const backupsOf = () => listBackups(harness.dataDir);

// ---- 调用 ----

const remove = (input: Partial<RemoveInput> = {}): Promise<RemoveOutput> =>
  harness.call(removeDeskRpc, { poolId: poolId(), deskName: "work2", ...input });

/** 确认预检结果中的全部内容。 */
const confirming = ({ heads, terminals, services, ignoredFiles, ignoredDirs, otherWorkspaces }: RemoveOutput) => ({
  confirmedHeads: heads.map(({ repo, headSha }) => ({ repo, headSha })),
  confirmedTerminalIds: terminals.map(({ id }) => id),
  confirmedServiceNames: services.map(({ scriptName }) => scriptName),
  confirmedIgnoredFiles: ignoredFiles,
  confirmedIgnoredDirs: ignoredDirs.filter(({ isCache }) => !isCache).map(({ path: dir }) => dir),
  confirmedDirMarks: ignoredDirs.flatMap(({ path: dir, mark }) => (mark === undefined ? [] : [{ path: dir, mark }])),
  confirmedWorkspaceIds: otherWorkspaces.map(({ workspaceId }) => workspaceId),
  confirmStaleBase: true,
}) satisfies Partial<RemoveInput>;

/** 在推送结束快照的那一刻读取书桌锁与 state：界面收到快照后会立即发起下一次调用。 */
const finish = (jobId: string, name = "work2"): Promise<Finished> => new Promise((resolve) => {
  const stop = harness.deps.jobs.watch(jobId, (snapshot) => {
    if (snapshot.status === "running") return;
    resolve({ snapshot, holder: holder(name), state: desk(name)?.state });
    queueMicrotask(() => stop()); // 首个快照在 watch 返回之前就会推送
  });
});

/** 预检并全部确认后启动，返回 jobId。 */
async function start(input: Partial<RemoveInput> = {}): Promise<string> {
  const checked = await remove(input);
  if (!checked.ok) throw new Error(`预检未通过：${JSON.stringify(checked)}`);
  const output = await remove({ ...confirming(checked), ...input });
  if (output.jobId === undefined) throw new Error(`删除没有启动：${JSON.stringify(output)}`);
  return output.jobId;
}
const removeAll = async (input: Partial<RemoveInput> = {}): Promise<Finished> => finish(await start(input), input.deskName);

const registerWorkspaces = () => harness.call(registerWorkspacesRpc, { poolId: poolId() });
const resultOf = async (name = "work2") => (await registerWorkspaces()).results.find((result) => result.desk === name);
async function fetchAll(): Promise<JobSnapshot> {
  const { jobId } = await harness.call(fetchAllRpc, { workspaceDir: harness.deskPath("work2") });
  if (jobId === undefined) throw new Error("fetch-all 没有启动");
  return harness.waitJob(jobId);
}

// ---- 断言 ----

const stepOf = ({ snapshot }: Finished, repo: string) => snapshot.steps.find((step) => step.repo === repo);
const deskMessages = ({ snapshot }: Finished): string[] =>
  snapshot.steps.filter(({ repo }) => repo === undefined).map(({ message = "" }) => message);

/** 拆除已完成：目录、登记与书桌记录都不在了。 */
async function expectRemoved(finished: Finished): Promise<void> {
  expect(finished.snapshot).toMatchObject({ kind: "remove", status: "succeeded" });
  expect(finished.holder).toBeNull();
  expect(finished.state).toBeUndefined();
  expect(await registeredRepos()).toEqual([]);
  expect(existsSync(harness.deskPath("work2"))).toBe(false);
}

/** 没有改动过任何子仓就中止：state 回到 state0，锁已释放，全部仓仍在。 */
async function expectUntouched(finished: Finished, state0: DeskState = "ready"): Promise<void> {
  expect(finished).toMatchObject({ snapshot: { kind: "remove", status: "failed" }, holder: null, state: state0 });
  expect(callsOf("worktree", "remove")).toEqual([]);
  expect(await registeredRepos()).toEqual(REPOS);
}

/** 预检或执行调用当场被拒绝：没有写 registry，没有归档，没有改动任何仓，锁已释放。 */
async function expectRefused(input: Partial<RemoveInput>, expected: object): Promise<RemoveOutput> {
  const [text, archives, changes] = [await registryText(), paseoCalls("workspaces.archive").length, changeCalls().length];
  const output = await remove(input);
  expect(output).toMatchObject({ ok: false, archived: [], ...expected });
  expect(output.jobId).toBeUndefined();
  expect(await registryText()).toBe(text);
  expect(paseoCalls("workspaces.archive")).toHaveLength(archives);
  expect(changeCalls()).toHaveLength(changes);
  expect(holder()).toBeNull();
  return output;
}
const changeCalls = () => [...callsOf("worktree", "remove"), ...callsOf("worktree", "unlock"), ...callsOf("update-ref")];

// ---- 途中改动 ----

/** 在第 nth 条 command 即将执行时调用 inject；它返回 "fail" 则该命令失败。 */
function onNth(command: string[], nth: number, inject: () => Promise<unknown> | "fail"): void {
  let seen = 0;
  harness.onGit((args) => command.every((word, index) => args[index] === word), async () => {
    seen += 1;
    return seen === nth && (await inject()) === "fail" ? "fail" : undefined;
  });
}
/** 归档之后，job 的第一条 git 命令执行之前改动一次；并行的命令也等它完成。 */
function afterArchive(inject: () => Promise<unknown>): void {
  let injected: Promise<unknown> | undefined;
  harness.onGit(() => paseoCalls("workspaces.archive").length > 0, async () => void (await (injected ??= inject())));
}
/** 下一次归档即将执行时调用一次。 */
function beforeArchive(inject: () => Promise<unknown>): void {
  const { workspaces } = harness.paseo.api;
  const { archive } = workspaces;
  workspaces.archive = async (workspace) => {
    workspaces.archive = archive;
    await inject();
    return archive(workspace);
  };
}
/** job 列完忽略文件、取时间戳准备备份时改动一次。须有 Workspace，否则分不清是哪一次取时间。 */
function onBackupStart(change: () => void): void {
  const { now } = harness.deps;
  harness.deps.now = () => {
    if (paseoCalls("workspaces.archive").length > 0) {
      harness.deps.now = now;
      change();
    }
    return now();
  };
}
/** 等到最后一条 rescue ref 已写完，job 停在等锁或等名额处。 */
async function waitQueued(): Promise<void> {
  await vi.waitFor(() => expect(callsOf("update-ref")).toHaveLength(REPOS.length), { timeout: 20_000 });
  await harness.waitGitIdle();
}

// ---- 夹具 ----

/** 书桌根目录与 frontend 目录各登记一个 Workspace。 */
const addWorkspaces = (): { root: string; child: string } => ({
  root: harness.paseo.addWorkspace(harness.deskPath("work2")),
  child: harness.paseo.addWorkspace(repoPath("frontend")),
});
/** 中止之后补注册：两个 Workspace 都恢复为原来的 ID，没有新建，待恢复清单已清空。 */
async function expectRestorable({ root, child }: { root: string; child: string }): Promise<void> {
  expect(await resultOf()).toEqual({ desk: "work2", status: "restored", workspaceId: root });
  expect([root, child].map((id) => harness.paseo.archived(id))).toEqual([false, false]);
  expect(created()).toEqual([]);
  expect(desk()?.archivedDirs).toBeUndefined();
}

async function writeFiles(files: Record<string, string>): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
}
/** 与 git worktree add 被 SIGKILL 后的样子相同：登记带 locked initializing，目录里没有 .git 文件。 */
async function interruptAdd(repo: string): Promise<void> {
  const adminDir = await git(repoPath(repo), "rev-parse", "--absolute-git-dir");
  await writeFile(path.join(adminDir, "locked"), "initializing");
  await rm(repoPath(repo, ".git"));
}
/** 名称不是 UTF-8、并被 .gitignore 忽略的文件。macOS 不允许这类名称，改用含 U+FFFD 字符的合法名称，走同一条拒绝规则。 */
async function useNonUtf8(): Promise<{ file: Buffer; create(): Promise<void> }> {
  const ignore = path.join(harness.fixture.home, "ignore");
  await writeFile(ignore, "*.local\n");
  await git(harness.fixture.mainRepo("frontend"), "config", "core.excludesFile", ignore);
  const name = process.platform === "linux" ? Buffer.from([0xc5, 0xe4, 0xd6, 0xc3]) : Buffer.from("\uFFFD\uFFFD\uFFFD\uFFFD");
  const file = Buffer.concat([Buffer.from(repoPath("frontend") + path.sep), name, Buffer.from(".local")]);
  return { file, create: () => writeFile(file, "只此一份") };
}
const DECODED_NAME = "\uFFFD\uFFFD\uFFFD\uFFFD.local";
const isFile = async (file: string | Buffer): Promise<boolean> => (await lstat(file)).isFile();
/** 使 frontend 含已初始化的 submodule，其中的分支 own 有一个未推送的提交；返回它的 sha。 */
async function addSubmodule(): Promise<string> {
  const main = harness.fixture.mainRepo("frontend");
  await git(main, "submodule", "--quiet", "add", harness.fixture.bare("backend"), "lib");
  await git(main, "commit", "--quiet", "-m", "add submodule");
  await git(repoPath("frontend"), "switch", "--quiet", "--detach", await headOf(main));
  await git(repoPath("frontend"), "submodule", "--quiet", "update", "--init");
  const library = repoPath("frontend", "lib");
  await git(library, "switch", "--quiet", "-c", "own");
  const sha = await harness.fixture.commit(library, "own.txt", "只此一份\n");
  await git(library, "switch", "--quiet", "--detach", "HEAD~1"); // 停在 frontend 记录的提交上，否则先因 dirty 被拒绝
  return sha;
}

// ---- 中止点 1～5：还没有 job ----

describe("中止点：执行调用之内", () => {
  beforeEach(() => use());

  it("T481 中止点1 预检只返回结果，没有待确认项也不启动 job，state 不变且未归档", async () => {
    expect(await fetchAll()).toMatchObject({ status: "succeeded" });
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    const before = await registryText();
    const output = await remove();
    expect(output).toEqual({
      ok: true, lastFetchAt: expect.any(String), blockedRepos: [], terminals: [], services: [], ignoredFiles: [], ignoredDirs: [],
      otherWorkspaces: [], archived: [],
      heads: await Promise.all(REPOS.map(async (repo) => ({ repo, headSha: await headOf(repoPath(repo)), unpushed: false, detachedCommits: 0, unpushedCommits: 0 }))),
    });
    expect(await registryText()).toBe(before);
    expect(paseoCalls("workspaces.archive")).toEqual([]);
    expect(changeCalls()).toEqual([]);
    expect(holder()).toBeNull();
  });

  it("T487 中止点2 fetch-all 占用时返回 desk_busy 与 activeJobId，state 不变且未归档", async () => {
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    const input = confirming(await remove());
    const before = await registryText();
    const release = await harness.holdGit({ slots: 3 });
    const { jobId } = await harness.call(fetchAllRpc, { workspaceDir: harness.deskPath("work2") });
    for (const request of [{}, input]) {
      expect(await remove(request)).toMatchObject({ ok: false, blockedReason: "desk_busy", activeJobId: jobId, heads: [], archived: [] });
    }
    expect(await registryText()).toBe(before);
    expect(paseoCalls("workspaces.archive")).toEqual([]);
    await release();
    expect(await harness.waitJob(jobId ?? "")).toMatchObject({ kind: "fetch-all" });
    await expectRemoved(await finish((await remove(input)).jobId ?? ""));
  });

  it("T480 P9a 中止点3 预检后注入提交，执行返回 head_changed，state 不变、未归档、锁已释放", async () => {
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    const checked = await remove();
    const sha = await commit("frontend", "late.txt");
    const output = await expectRefused(confirming(checked), { blockedReason: "head_changed" });
    expect(output.heads.find(({ repo }) => repo === "frontend")).toMatchObject({ headSha: sha, detachedCommits: 1 });
    expect(await headOf(repoPath("frontend"))).toBe(sha);
  });

  it("T482 中止点4 写 removing 失败：registry.json 逐字节不变，paseo.calls 没有归档，锁已释放，重试成功", async () => {
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    const input = confirming(await remove());
    const before = await registryText();
    harness.failRegistryWrite(1);
    await expect(remove(input)).rejects.toThrow("保存插件数据失败，未作任何改动：模拟 registry 写入失败");
    expect(await registryText()).toBe(before);
    expect(desk()?.state).toBe("ready");
    expect(paseoCalls("workspaces.archive")).toEqual([]);
    expect(changeCalls()).toEqual([]);
    expect(holder()).toBeNull();
    await expectRemoved(await removeAll());
  });

  it("T481 中止点5 归档被 running Agent 拦截：已归档的当场恢复为同一 ID，state 恢复，archivedDirs 为空", async () => {
    const child = harness.paseo.addWorkspace(repoPath("backend"));
    const root = harness.paseo.addWorkspace(harness.deskPath("work2"));
    const input = confirming(await remove());
    beforeArchive(async () => harness.paseo.addAgent(repoPath("frontend"), { status: "running" }));
    const output = await remove(input);
    expect(output).toMatchObject({
      ok: false, blockedReason: "active_agent",
      archived: [{ workspaceId: child, archivedAt: expect.any(String) }, { workspaceId: root, archivedAt: null }],
    });
    expect(output.jobId).toBeUndefined();
    expect([child, root].map((id) => harness.paseo.archived(id))).toEqual([false, false]);
    expect(paseoCalls("workspaces.open").map(({ args }) => args)).toEqual([[repoPath("backend")]]);
    expect(created()).toEqual([]);
    expect(desk()).toEqual({ index: 2, name: "work2", state: "ready" });
    expect(holder()).toBeNull();
    expect(changeCalls()).toEqual([]);
  });

  it("T487 中止点5 归档中再次调用拆除返回 desk_busy 且没有 activeJobId，register-workspaces 跳过；抛错后锁已释放可重试", async () => {
    const root = harness.paseo.addWorkspace(harness.deskPath("work2"));
    await registerWorkspaces(); // 主书桌先登记好：下面设定的失败要留给 work2 的归档
    const input = confirming(await remove());
    const busy: RemoveOutput[] = [];
    let skipped: unknown;
    beforeArchive(async () => {
      expect(desk()).toMatchObject({ state: "removing", archivedDirs: [harness.deskPath("work2")] });
      busy.push(await remove(input), await remove());
      skipped = await resultOf();
    });
    harness.paseo.fail("workspaces.archive", new Error("连接已断开"));
    expect(await remove(input)).toMatchObject({ ok: false, blockedReason: "check_failed", archived: [{ workspaceId: root, archivedAt: null }] });
    expect(busy).toHaveLength(2);
    for (const output of busy) {
      expect(output).toMatchObject({ ok: false, blockedReason: "desk_busy" });
      expect(output.activeJobId).toBeUndefined();
    }
    expect(skipped).toMatchObject({ status: "skipped", message: expect.stringContaining("工作区正在执行") });
    expect(holder()).toBeNull();
    expect(desk()?.state).toBe("ready");
    await expectRemoved(await removeAll());
  });

  it("T482 中止点5 恢复时 open 失败的目录留在 archivedDirs，之后 register-workspaces 能恢复", async () => {
    const child = harness.paseo.addWorkspace(repoPath("backend"));
    const root = harness.paseo.addWorkspace(harness.deskPath("work2"));
    harness.paseo.blockArchive(root);
    harness.paseo.fail("workspaces.open", new Error("连接已断开"));
    expect(await remove(confirming(await remove()))).toMatchObject({ ok: false, blockedReason: "check_failed" });
    expect(desk()).toMatchObject({ state: "ready", archivedDirs: [repoPath("backend")] });
    expect(harness.paseo.archived(child)).toBe(true);
    expect(holder()).toBeNull();
    expect(await resultOf()).toMatchObject({ status: "restored" });
    expect(harness.paseo.archived(child)).toBe(false);
    expect(created()).toEqual([]);
    expect(desk()?.archivedDirs).toBeUndefined();
  });

  it("T482 中止点5 归档已生效但调用抛错：子目录 Workspace 恢复为同一 ID", async () => {
    const child = harness.paseo.addWorkspace(repoPath("frontend"));
    harness.paseo.fail("workspaces.archive", new Error("连接已断开"), 1, { afterEffect: true });
    expect(await remove(confirming(await remove()))).toMatchObject({
      ok: false, blockedReason: "check_failed", archived: [{ workspaceId: child, archivedAt: null }],
    });
    expect(harness.paseo.archived(child)).toBe(false);
    expect(desk()).toEqual({ index: 2, name: "work2", state: "ready" });
    expect(created()).toEqual([]);
    expect(holder()).toBeNull();
  });

  it("已归到同一个 Paseo 项目的书桌，归档中止后恢复为同一 ID，仍在原来的项目", async () => {
    const root = (await resultOf())?.workspaceId ?? "";
    const project = harness.paseo.projectOf(root);
    harness.paseo.fail("workspaces.archive", new Error("连接已断开"), 1, { afterEffect: true });
    expect(await remove(confirming(await remove()))).toMatchObject({ ok: false, blockedReason: "check_failed" });
    expect(harness.paseo.archived(root)).toBe(false);
    expect(desk()).toEqual({ index: 2, name: "work2", state: "ready", paseoWorkspaceId: root, paseoProjectId: project });
    expect(harness.paseo.projectOf(root)).toBe(project);
    expect(created()).toHaveLength(1);
  });

  it("T482 中止点5 归档已生效但调用抛错，open 也失败：目录留在 archivedDirs，之后 register-workspaces 恢复为同一 ID", async () => {
    const child = harness.paseo.addWorkspace(repoPath("frontend"));
    harness.paseo.fail("workspaces.archive", new Error("连接已断开"), 1, { afterEffect: true });
    harness.paseo.fail("workspaces.open", new Error("连接已断开"));
    expect(await remove(confirming(await remove()))).toMatchObject({ ok: false, blockedReason: "check_failed" });
    expect(harness.paseo.archived(child)).toBe(true);
    expect(desk()).toMatchObject({ state: "ready", archivedDirs: [repoPath("frontend")] });
    expect(holder()).toBeNull();
    await registerWorkspaces();
    expect(harness.paseo.archived(child)).toBe(false);
    expect(desk()?.archivedDirs).toBeUndefined();
  });
});

// ---- 中止点 6～8：job 已启动，还没有改动任何子仓 ----

describe("中止点：移除第 1 个仓之前", () => {
  it.each(S0)("T482 中止点6 归档后注入提交：S0 为 %s 时恢复，没有移除任何仓，锁已释放，补注册后 Workspace 都恢复", async (state0) => {
    await use(state0);
    const workspaces = addWorkspaces();
    let added = "";
    afterArchive(async () => {
      added = await commit("frontend", "late.txt");
    });
    const finished = await removeAll();
    await expectUntouched(finished, state0);
    expect(finished.snapshot.blockedReason).toBe("head_changed");
    expect(finished.snapshot.steps.map(({ repo, status, blockedReason }) => [repo, status, blockedReason])).toEqual([
      ["backend", "skipped", undefined], ["frontend", "failed", "head_changed"], ["middleware", "skipped", undefined],
    ]);
    expect(await headOf(repoPath("frontend"))).toBe(added);
    expect(callsOf("update-ref")).toEqual([]);
    await expectRestorable(workspaces);
  });

  it.each(S0)("T482 中止点7 备份失败：S0 为 %s 时恢复，没有移除任何仓，锁已释放，补注册后 Workspace 都恢复", async (state0) => {
    await use(state0);
    const workspaces = addWorkspaces();
    await writeFile(repoPath("frontend", ".env.local"), "mine");
    const fixed = new Date("2026-12-24T01:02:03.004Z");
    harness.deps.now = () => fixed;
    await mkdir(path.join(harness.dataDir, "backups", poolId(), "work2", utcStamp(fixed)), { recursive: true });
    const finished = await removeAll();
    await expectUntouched(finished, state0);
    expect(finished.snapshot).not.toHaveProperty("blockedReason");
    expect(deskMessages(finished)).toEqual([expect.stringMatching(/^备份失败，未删除任何仓库：备份目录已存在/)]);
    expect(callsOf("update-ref")).toEqual([]);
    expect(await readFile(repoPath("frontend", ".env.local"), "utf8")).toBe("mine");
    await expectRestorable(workspaces);
  });

  it.each(S0)("T482 中止点8 第 2 个仓的 rescue ref 写入失败，第 1 个仓已写的保留：S0 为 %s 时恢复，补注册后 Workspace 都恢复", async (state0) => {
    await use(state0);
    const workspaces = addWorkspaces();
    onNth(["update-ref"], 2, () => "fail");
    const finished = await removeAll();
    await expectUntouched(finished, state0);
    expect(finished.snapshot.blockedReason).toBe("check_failed");
    expect(stepOf(finished, "frontend")).toMatchObject({
      status: "failed", blockedReason: "check_failed", message: "保存当前提交失败，未删除任何仓库：模拟失败",
    });
    expect(await rescued("backend")).toEqual([await headOf(repoPath("backend"))]);
    expect(await rescued("frontend")).toEqual([]);
    await expectRestorable(workspaces);
  });

  it("T482 中止点8 恢复 S0 也写入失败时书桌停在 removing，并说明原因", async () => {
    await use();
    onNth(["update-ref"], 1, () => "fail");
    harness.failRegistryWrite(2);
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed", blockedReason: "check_failed" }, holder: null, state: "removing" });
    expect(deskMessages(finished)).toEqual(["恢复工作区状态失败，仍显示为删除未完成：模拟 registry 写入失败"]);
    expect(await registeredRepos()).toEqual(REPOS);
    await expectRemoved(await removeAll());
  });

  it("T482 原为 ready 的书桌中止后可以复位，也可以重新拆除", async () => {
    await use();
    onNth(["update-ref"], 1, () => "fail");
    await expectUntouched(await removeAll());
    const workspaceDir = harness.deskPath("work2");
    const { heads } = await harness.call(resetDeskRpc, { workspaceDir });
    const { jobId } = await harness.call(resetDeskRpc, { workspaceDir, confirmedHeads: heads.map(({ repo, headSha }) => ({ repo, headSha })) });
    expect(await harness.waitJob(jobId ?? "")).toMatchObject({ kind: "reset", status: "succeeded" });
    await expectRemoved(await removeAll());
  });

  it("T482 中止点7 刚列出的忽略文件无法读取，重新列出后仍在清单中：没有移除任何仓，state 恢复为 S0，锁已释放", async () => {
    await use();
    const file = repoPath("frontend", ".env.local");
    await writeFile(file, "mine");
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    onBackupStart(() => {
      unlinkSync(file);
      let restored = false;
      harness.onGit((args) => args.includes("--ignored=matching"), async () => {
        if (!restored) writeFileSync(file, "mine");
        restored = true;
      });
    });
    const finished = await removeAll();
    await expectUntouched(finished);
    expect(deskMessages(finished)).toEqual(["备份失败，未删除任何仓库：frontend/.env.local 在 git 的清单中，但无法读取"]);
    expect(callsOf("update-ref")).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("mine");
  });

  it("T476 中止点6 归档后出现文件名不是 UTF-8 的忽略文件：job 复查返回 check_failed，没有移除任何仓，state 恢复为 S0", async () => {
    await use();
    const { file, create } = await useNonUtf8();
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    afterArchive(create);
    const finished = await removeAll();
    await expectUntouched(finished);
    expect(finished.snapshot.blockedReason).toBe("check_failed");
    expect(stepOf(finished, "frontend")).toMatchObject({ status: "failed", message: expect.stringContaining(DECODED_NAME) });
    expect(await isFile(file)).toBe(true);
  });

  it("T476 中止点6 备份之后、移除第 1 个仓之前，已备份的 .env.local 又被修改：没有移除任何仓，state 恢复为 S0，锁已释放", async () => {
    await use();
    const file = repoPath("backend", ".env.local");
    await writeFile(file, "old");
    onNth(["update-ref"], 3, () => writeFile(file, "changed"));
    const finished = await removeAll();
    await expectUntouched(finished);
    expect(finished.snapshot.needsConfirm).toEqual(["ignored_files"]);
    expect(finished.snapshot).not.toHaveProperty("blockedReason");
    expect(stepOf(finished, "backend")).toMatchObject({ status: "failed", message: "删除前出现没有备份的内容：backend/.env.local" });
    expect(await readFile(file, "utf8")).toBe("changed");
  });

  it("T476 中止点6 备份之后、移除第 1 个仓之前，出现没有确认过的忽略目录：没有移除任何仓，state 恢复为 S0", async () => {
    await use();
    onNth(["update-ref"], 3, () => writeFiles({ [repoPath("backend", "data/a.db")]: "mine" }));
    const finished = await removeAll();
    await expectUntouched(finished);
    expect(finished.snapshot.needsConfirm).toEqual(["ignored_files"]);
    expect(stepOf(finished, "backend")).toMatchObject({ message: "删除前出现没有备份的内容：backend/data" });
    expect(await readFile(repoPath("backend", "data/a.db"), "utf8")).toBe("mine");
  });

  it("T476 中止点6 等主仓锁期间第 1 个仓新增被忽略的文件：没有执行 worktree remove，该文件与登记都在，state 恢复为 S0", async () => {
    await use();
    const release = await harness.holdGit({ mainRepo: harness.fixture.mainRepo("backend") });
    const jobId = await start();
    await waitQueued();
    await writeFile(repoPath("backend", ".env.local"), "mine");
    await release();
    const finished = await finish(jobId);
    await expectUntouched(finished);
    expect(finished.snapshot.needsConfirm).toEqual(["ignored_files"]);
    expect(await readFile(repoPath("backend", ".env.local"), "utf8")).toBe("mine");
  });

  it.each<[string, (inject: () => Promise<unknown>) => void]>([
    ["写最后一条 rescue ref 时", (inject) => onNth(["update-ref"], 3, inject)],
    ["删除前重新列出忽略文件时", (inject) => {
      let injected = false;
      harness.onGit((args) => args.includes("--ignored=matching") && callsOf("update-ref").length === 3, async () => {
        if (!injected) await inject();
        injected = true;
      });
    }],
  ])("T480 中止点6 %s第 1 个仓又有新提交：没有移除任何仓，返回 head_changed，新提交仍是该仓的 HEAD", async (_title, during) => {
    await use();
    let added = "";
    during(async () => {
      added = await commit("backend", "late.txt");
    });
    const finished = await removeAll();
    await expectUntouched(finished);
    expect(finished.snapshot.blockedReason).toBe("head_changed");
    expect(stepOf(finished, "backend")).toMatchObject({ message: "保存提交之后 HEAD 又有变化，未删除该仓库" });
    expect(added).toMatch(/^[0-9a-f]{40}$/);
    expect(await headOf(repoPath("backend"))).toBe(added);
  });

  /** backend 有登记而目录已移走，其中有一个被忽略的文件；返回移回目录的函数。 */
  async function moveBackendAway(): Promise<() => Promise<void>> {
    await writeFile(repoPath("backend", ".env.local"), "mine");
    await rename(repoPath("backend"), awayPath("backend"));
    return () => rename(awayPath("backend"), repoPath("backend"));
  }
  async function expectKeptBackend(finished: Finished): Promise<void> {
    await expectUntouched(finished);
    expect(finished.snapshot.blockedReason).toBe("check_failed");
    expect(stepOf(finished, "backend")).toMatchObject({ status: "failed", blockedReason: "check_failed", message: expect.stringContaining("又出现了") });
    expect(await readFile(repoPath("backend", ".env.local"), "utf8")).toBe("mine");
  }

  it("T466 中止点6 有登记、目录缺失的第 1 个仓在写最后一条 rescue ref 时目录被移回：没有执行 worktree remove，其中被忽略的文件仍在", async () => {
    await use();
    const moveBack = await moveBackendAway();
    onNth(["update-ref"], 3, moveBack);
    await expectKeptBackend(await removeAll());
  });

  it("T466 中止点6 等主仓锁期间，有登记、目录缺失的第 1 个仓的目录被移回：没有执行 worktree remove，其中被忽略的文件与登记都在", async () => {
    await use();
    const moveBack = await moveBackendAway();
    const release = await harness.holdGit({ mainRepo: harness.fixture.mainRepo("backend") });
    const jobId = await start();
    await waitQueued();
    await moveBack();
    await release();
    await expectKeptBackend(await finish(jobId));
  });

  it("T466 中止点6 排队期间在移走的目录里提交：没有执行 worktree remove，再次拆除能完成，新提交可由 rescue ref 找到", async () => {
    await use();
    await rename(repoPath("backend"), awayPath("backend"));
    const occupied = new Promise<() => Promise<void>>((resolve, reject) => {
      // 等它会死锁：名额还被这条命令占着
      onNth(["update-ref"], 3, async () => void harness.holdGit({ slots: 3 }).then(resolve, reject));
    });
    const jobId = await start();
    const release = await occupied;
    await harness.waitGitIdle();
    const added = await harness.fixture.commit(awayPath("backend"), "late.txt", "late");
    await release();
    const finished = await finish(jobId);
    await expectUntouched(finished);
    expect(finished.snapshot.blockedReason).toBe("check_failed");
    expect(stepOf(finished, "backend")).toMatchObject({ message: expect.stringContaining("worktree 记录中的提交在检查之后有变化") });

    await expectRemoved(await removeAll());
    expect(await rescued("backend")).toContain(added);
  });
});

// ---- 中止点 9～13：已经改动过子仓，或进程重启 ----

describe("执行之后已确认的目录又有新文件", () => {
  beforeEach(async () => {
    await use();
    await writeFiles({ [repoPath("frontend", "data/a.db")]: "12345", [repoPath("frontend", "data/a.db-wal")]: "临时" });
  });
  const note = (index: number): string => repoPath("frontend", `data/new-${index}.md`);

  it("归档之后放进来：没有移除任何仓，恢复原状态，说明中列出文件名，只列前 5 个", async () => {
    const workspaces = addWorkspaces();
    afterArchive(() => writeFiles(Object.fromEntries([1, 2, 3, 4, 5, 6].map((index) => [note(index), "笔记"]))));
    const finished = await removeAll();
    await expectUntouched(finished);
    expect(finished.snapshot.needsConfirm).toEqual(["ignored_files"]);
    const names = [1, 2, 3, 4, 5].map((index) => `frontend/data/new-${index}.md`).join("、");
    expect(deskMessages(finished)).toEqual([`确认之后出现新的忽略文件或目录，未删除任何仓库：${names} 等 6 个文件`]);
    expect(await readFile(note(6), "utf8")).toBe("笔记");
    await expectRestorable(workspaces);
  });

  it("前面的仓已移除之后放进来：停在 removing，该仓没有移除；再次确认后删完", async () => {
    onNth(["worktree", "remove"], 1, () => writeFiles({ [note(1)]: "笔记" }));
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed", needsConfirm: ["ignored_files"] }, state: "removing", holder: null });
    expect(stepOf(finished, "frontend")).toMatchObject({ status: "failed", message: "删除前出现没有备份的内容：frontend/data/new-1.md" });
    expect(await registeredRepos()).toEqual(["frontend", "middleware"]);
    expect(await readFile(note(1), "utf8")).toBe("笔记");
    await expectRemoved(await removeAll());
  });

  it("归档时服务删掉自己的临时文件、改写已有的文件：照常删除", async () => {
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    afterArchive(async () => {
      await rm(repoPath("frontend", "data/a.db-wal"));
      await writeFile(repoPath("frontend", "data/a.db"), "更长的内容");
    });
    await expectRemoved(await removeAll());
  });
});

describe("中止点：开始移除之后", () => {
  it("T482 中止点9 第 1 个仓 worktree remove 失败后 state 为 removing", async () => {
    await use();
    const workspaces = addWorkspaces();
    onNth(["worktree", "remove"], 1, () => "fail");
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed" }, holder: null, state: "removing" });
    expect(finished.snapshot).not.toHaveProperty("blockedReason");
    expect(finished.snapshot.steps).toEqual([
      { desk: "work2", repo: "backend", status: "failed", message: "模拟失败" },
      { desk: "work2", repo: "frontend", status: "skipped" },
      { desk: "work2", repo: "middleware", status: "skipped" },
      { desk: "work2", status: "failed", message: "已删除：无；未删除：backend、frontend、middleware。只能继续删除，再次执行会重新做全部检查" },
    ]);
    expect(await registeredRepos()).toEqual(REPOS);
    await expectRestorable(workspaces);
    expect(desk()?.state).toBe("removing");
    await expectRemoved(await removeAll());
  });

  it("T466 中止点9 登记已清除而目录有残留时写明路径，state 为 removing，移走后重跑完成", async () => {
    await use();
    onNth(["worktree", "remove"], 1, async () => {
      await git(harness.fixture.mainRepo("backend"), "worktree", "remove", repoPath("backend"));
      await writeFiles({ [repoPath("backend", "left.txt")]: "mine" });
      return "fail";
    });
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed" }, holder: null, state: "removing" });
    expect(stepOf(finished, "backend")).toMatchObject({
      status: "failed", message: `worktree 记录已清除，但目录仍有残留：${repoPath("backend")}。插件不会递归删除，请自行处理后再继续删除（模拟失败）`,
    });
    await expectRefused({}, { blockedReason: "check_failed", blockedRepos: [{ repo: "backend", reason: "check_failed" }] });
    expect(await readFile(repoPath("backend", "left.txt"), "utf8")).toBe("mine");
    await rename(repoPath("backend"), awayPath("backend"));
    await expectRemoved(await removeAll());
  });

  it("T466 中止点9 interrupted_add 已移入隔离区后 unlock 失败，state 为 removing，重跑能完成", async () => {
    await use();
    await writeFile(repoPath("backend", "notes.txt"), "mine");
    await interruptAdd("backend");
    onNth(["worktree", "unlock"], 1, () => "fail");
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed" }, holder: null, state: "removing" });
    const quarantine = path.join(harness.fixture.rootDir, ".polydesk-quarantine");
    const [moved] = await readdir(quarantine);
    expect(moved).toMatch(/^work2-backend-\d{8}T\d{9}Z$/);
    expect(stepOf(finished, "backend")).toMatchObject({ status: "failed", message: expect.stringContaining(path.join(quarantine, moved)) });
    expect(await readFile(path.join(quarantine, moved, "notes.txt"), "utf8")).toBe("mine");
    expect(await isRegistered("backend")).toBe(true);
    await expectRemoved(await removeAll());
  });

  it("T481 中止点10 拆除中途第 2 个仓被锁定，state 为 removing，解锁后重跑完成", async () => {
    await use();
    const main = harness.fixture.mainRepo("frontend");
    onNth(["worktree", "remove"], 1, () => git(main, "worktree", "lock", "--reason", "usb disk", repoPath("frontend")));
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed" }, holder: null, state: "removing" });
    expect(finished.snapshot.steps.map(({ repo, status }) => [repo, status])).toEqual([
      ["backend", "done"], ["frontend", "failed"], ["middleware", "skipped"], [undefined, "failed"],
    ]);
    expect(deskMessages(finished)[0]).toMatch(/^已删除：backend；未删除：frontend、middleware。只能继续删除/);
    expect(await registeredRepos()).toEqual(["frontend", "middleware"]);

    expect(await remove()).toMatchObject({
      ok: false, blockedReason: "check_failed", blockedRepos: [{ repo: "frontend", message: expect.stringContaining("usb disk") }],
    });
    await git(main, "worktree", "unlock", repoPath("frontend"));
    await expectRemoved(await removeAll());
  });

  it("T476 中止点10 第 1 个仓移除后第 2 个仓新增 .env.local：第 2 个仓与该文件保留，继续拆除的预检列出它，确认后备份并完成", async () => {
    await use();
    const file = repoPath("frontend", ".env.local");
    onNth(["worktree", "remove"], 1, () => writeFile(file, "mine"));
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed", needsConfirm: ["ignored_files"] }, holder: null, state: "removing" });
    expect(finished.snapshot).not.toHaveProperty("blockedReason");
    expect(deskMessages(finished)).toEqual([
      "已删除：backend；未删除：frontend、middleware。删除前出现没有备份的内容：frontend/.env.local。" +
      "只能继续删除，再次执行会重新做全部检查，新出现的内容会列出并要求确认",
    ]);
    expect(await registeredRepos()).toEqual(["frontend", "middleware"]);
    expect(await readFile(file, "utf8")).toBe("mine");
    expect(callsOf("worktree", "remove")).toHaveLength(1);

    const checked = await remove();
    expect(checked).toMatchObject({ ok: true, needsConfirm: expect.arrayContaining(["ignored_files"]), ignoredFiles: ["frontend/.env.local"] });
    expect(checked.heads.map(({ repo }) => repo)).toEqual(["frontend", "middleware"]);
    await expectRemoved(await removeAll());
    const [backup] = await backupsOf();
    expect(await readFile(path.join(backup.path, "frontend/.env.local"), "utf8")).toBe("mine");
  });

  it("T466 中止点10 第 1 个仓移除时，有登记、目录缺失的第 2 个仓的目录被移回：第 2 个仓与其中被忽略的文件仍在，再次预检按完整的仓检查", async () => {
    await use();
    await writeFile(repoPath("frontend", ".env.local"), "mine");
    await rename(repoPath("frontend"), awayPath("frontend"));
    onNth(["worktree", "remove"], 1, () => rename(awayPath("frontend"), repoPath("frontend")));
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed", blockedReason: "check_failed" }, holder: null, state: "removing" });
    expect(await registeredRepos()).toEqual(["frontend", "middleware"]);
    expect(await readFile(repoPath("frontend", ".env.local"), "utf8")).toBe("mine");
    const checked = await remove();
    expect(checked).toMatchObject({ ok: true, ignoredFiles: ["frontend/.env.local"] });
    expect(checked.heads.map(({ repo }) => repo)).toEqual(["frontend", "middleware"]);
  });

  it("T461 中止点11 根目录剩余内容写在不带 repo 的 step，书桌记录已删除", async () => {
    await use();
    await writeFile(harness.deskPath("work2/notes.txt"), "mine");
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "succeeded" }, holder: null, state: undefined });
    expect(finished.snapshot.steps.filter(({ repo }) => repo === undefined)).toEqual([{
      desk: "work2", status: "skipped", message: expect.stringMatching(/^工作区目录中还有其他内容，已保留：notes\.txt。.*请自行移走后再使用同一编号$/),
    }]);
    expect(await readFile(harness.deskPath("work2/notes.txt"), "utf8")).toBe("mine");
    expect(await registeredRepos()).toEqual([]);
  });

  it("T482 中止点12 删除书桌记录失败：state 为 removing，再次拆除直接完成", async () => {
    await use();
    harness.failRegistryWrite(2);
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed" }, holder: null, state: "removing" });
    expect(finished.snapshot).not.toHaveProperty("blockedReason");
    expect(deskMessages(finished)).toEqual(["仓库已全部删除，但删除工作区记录失败：模拟 registry 写入失败。再次点「继续删除」即可完成"]);
    expect(existsSync(harness.deskPath("work2"))).toBe(false);

    const [removals, saved] = [callsOf("worktree", "remove").length, callsOf("update-ref").length];
    expect((await remove()).heads).toEqual([]);
    const again = await removeAll();
    await expectRemoved(again);
    expect(again.snapshot.steps).toEqual(REPOS.map((repo) => ({ desk: "work2", repo, status: "done", message: "已删除" })));
    expect(callsOf("worktree", "remove")).toHaveLength(removals);
    expect(callsOf("update-ref")).toHaveLength(saved);
  });

  it("T482 中止点12 全部子仓原本既无登记也无目录时恢复 S0", async () => {
    await use();
    for (const repo of REPOS) await git(harness.fixture.mainRepo(repo), "worktree", "remove", repoPath(repo));
    harness.failRegistryWrite(2);
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed" }, holder: null, state: "ready" });
    expect(deskMessages(finished)).toEqual([expect.stringContaining("再次点「删除」即可完成")]);
    expect(callsOf("worktree", "remove")).toEqual([]);
    await expectRemoved(await removeAll());
  });

  it("T482 中止点13 归档后重启：state 为 removing，register-workspaces 恢复 Workspace，拆除可继续", async () => {
    await use();
    const workspaces = addWorkspaces();
    let isRestarted = false;
    // 原来的 job 停在归档之后，不再继续，与进程退出相同
    harness.onGit(() => !isRestarted && paseoCalls("workspaces.archive").length > 0, () => new Promise(() => undefined));
    const jobId = await start();
    isRestarted = true;
    await harness.restart();
    expect(await harness.waitJob(jobId)).toMatchObject({ status: "lost" });
    expect(desk()).toMatchObject({ state: "removing", archivedDirs: [harness.deskPath("work2"), repoPath("frontend")] });
    expect(holder()).toBeNull();
    expect(await registeredRepos()).toEqual(REPOS);
    await expectRestorable(workspaces);
    expect(desk()?.state).toBe("removing");
    await expectRemoved(await removeAll());
  });
});

// ---- 目录缺失与残留 ----

describe("T466 目录缺失与残留", () => {
  it("T466 P4a 拆除 work2 时 work3 临时移走，移回后仍可用", async () => {
    await use();
    await harness.seedDesk("work3");
    await rename(harness.deskPath("work3"), awayPath("work3"));
    await expectRemoved(await removeAll());
    await rename(awayPath("work3"), harness.deskPath("work3"));
    expect(await registeredRepos("work3")).toEqual(REPOS);
    for (const repo of REPOS) expect(await git(path.join(harness.deskPath("work3"), repo), "status", "--porcelain")).toBe("");
  });

  it.each<[string, DeskState, () => Promise<unknown>]>([
    ["目录缺失", "ready", () => rm(harness.deskPath("work2"), { recursive: true })],
    ["含 interrupted_add", "creating", () => interruptAdd("frontend")],
    ["state 为 removing", "removing", () => git(harness.fixture.mainRepo("backend"), "worktree", "remove", repoPath("backend"))],
  ])("T466 %s的书桌能拆除，旧提交可由 rescue ref 找回，主仓没有残留登记", async (_title, state0, damage) => {
    await use(state0);
    const sha = await commit("frontend", "a.txt");
    await damage();
    await expectRemoved(await removeAll());
    expect(await rescued("frontend")).toEqual([sha]);
    for (const repo of REPOS) {
      expect((await git(harness.fixture.mainRepo(repo), "worktree", "list")).split("\n")).toHaveLength(1);
    }
  });

  it("T466 目录在而登记已清除、.git 文件缺失时返回 check_failed，移走后可继续", async () => {
    await use("removing");
    await git(harness.fixture.mainRepo("backend"), "worktree", "remove", repoPath("backend"));
    await writeFiles({ [repoPath("backend", "left.txt")]: "mine" });
    await rm(repoPath("frontend", ".git"));
    const output = await expectRefused({}, { blockedReason: "check_failed" });
    expect(output.blockedRepos.map(({ repo, reason }) => [repo, reason])).toEqual([["backend", "check_failed"], ["frontend", "check_failed"]]);
    for (const { message } of output.blockedRepos) expect(message).toContain("请先手动处理");
    await rename(repoPath("backend"), awayPath("backend"));
    await rename(repoPath("frontend"), awayPath("frontend"));
    await expectRemoved(await removeAll());
    expect(await readFile(path.join(awayPath("backend"), "left.txt"), "utf8")).toBe("mine");
  });

  it("L260 旧的 worktree add 仍在执行时返回 check_failed，登记与目录都已清除时也一样；它结束后可以拆除", async () => {
    await use("creating");
    const mainRepo = harness.fixture.mainRepo("backend");
    await git(mainRepo, "worktree", "remove", repoPath("backend"));
    const letFail = await harness.fixture.startStuckAdd("backend", repoPath("backend"));
    try {
      const expectStopped = async (): Promise<void> => {
        const { blockedRepos } = await expectRefused({}, { blockedReason: "check_failed" });
        expect(blockedRepos).toEqual([{ repo: "backend", reason: "check_failed", message: expect.stringMatching(/仍在执行.*请等它结束后重试$/) }]);
      };
      await expectStopped();
      await rename(repoPath("backend"), awayPath("backend"));
      await git(mainRepo, "worktree", "unlock", repoPath("backend"));
      await git(mainRepo, "worktree", "remove", repoPath("backend"));
      await expectStopped();
    } finally {
      await letFail();
    }
    await expectRemoved(await removeAll());
  });

  it("R419 书桌目录是指向主书桌的 symlink 时返回 check_failed，主仓不变", async () => {
    await use();
    await rm(harness.deskPath("work2"), { recursive: true });
    await symlink(harness.fixture.mainDesk, harness.deskPath("work2"));
    for (const input of [{}, { confirmedHeads: [], confirmStaleBase: true }]) {
      const { blockedRepos } = await expectRefused(input, { blockedReason: "check_failed" });
      expect(blockedRepos.map(({ repo }) => repo)).toEqual(REPOS);
    }
    for (const repo of REPOS) expect(await git(harness.fixture.mainRepo(repo), "status", "--porcelain")).toBe("");
  });

  it("R419 书桌目录是指向另一张书桌的 symlink，且后者的子仓目录都缺失时返回 check_failed，那张书桌的登记仍在", async () => {
    await use();
    await harness.seedDesk("work3");
    for (const repo of REPOS) {
      await git(harness.fixture.mainRepo(repo), "worktree", "remove", repoPath(repo));
      await rename(path.join(harness.deskPath("work3"), repo), awayPath(repo));
    }
    await rm(harness.deskPath("work2"), { recursive: true });
    await symlink(harness.deskPath("work3"), harness.deskPath("work2"));
    const { blockedRepos } = await expectRefused({ confirmedHeads: [], confirmStaleBase: true }, { blockedReason: "check_failed" });
    expect(blockedRepos.map(({ message }) => message)).toEqual(REPOS.map((repo) => expect.stringContaining(`经 symlink 指向 work3/${repo}`)));
    expect(await registeredRepos("work3")).toEqual(REPOS);
  });

  it("T478 L260 目录被移走且 submodule 有未推送提交时返回 check_failed，没有写 state、没有归档、没有移除，移回后提交仍在", async () => {
    await use();
    const own = await addSubmodule();
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    await rename(harness.deskPath("work2"), awayPath("work2"));
    for (const input of [{}, { confirmedHeads: [], confirmStaleBase: true }]) {
      const { message } = await expectRefused(input, { blockedReason: "check_failed", blockedRepos: [{ repo: "frontend", reason: "check_failed" }] });
      expect(message).toContain("submodule 的 Git 数据");
    }
    expect(callsOf("worktree", "remove")).toEqual([]);
    await rename(awayPath("work2"), harness.deskPath("work2"));
    expect(await git(repoPath("frontend", "lib"), "rev-parse", "refs/heads/own")).toBe(own);
    expect(await registeredRepos()).toEqual(REPOS);
  });
});

// ---- 进行中操作 ----

describe("T467 进行中操作", () => {
  beforeEach(() => use());

  /** 执行一条会停在中途、退出码不为 0 的命令。 */
  const interrupted = (...args: string[]): Promise<void> => expect(git(repoPath("frontend"), ...args)).rejects.toThrow(`git ${args[0]}`);

  it.each<[string, () => Promise<unknown>]>([
    ["rebase 停在 edit", async () => {
      const base = await headOf(repoPath("frontend"));
      await commit("frontend", "a.txt");
      await git(repoPath("frontend"), "-c", "sequence.editor=sed -i.bak -e s/^pick/edit/", "rebase", "--quiet", "-i", base);
    }],
    ["merge", async () => {
      const other = await commit("frontend", "a.txt");
      await git(repoPath("frontend"), "switch", "--quiet", "--detach", "origin/main");
      await commit("frontend", "b.txt");
      await git(repoPath("frontend"), "merge", "--quiet", "--no-commit", "-s", "ours", other);
    }],
    ["cherry-pick", async () => interrupted("cherry-pick", await commit("frontend", "a.txt"))],
    ["revert", async () => {
      const sha = await commit("frontend", "a.txt");
      await git(repoPath("frontend"), "revert", "--no-edit", sha);
      await git(repoPath("frontend"), "revert", "--no-commit", sha);
    }],
    ["bisect", () => git(repoPath("frontend"), "bisect", "start")],
  ])("T467 P1b %s", async (_title, begin) => {
    await begin();
    expect(await git(repoPath("frontend"), "status", "--porcelain")).toBe("");
    const expected = { blockedReason: "operation_in_progress", blockedRepos: [{ repo: "frontend", reason: "operation_in_progress" }] };
    const checked = await expectRefused({}, expected);
    await expectRefused(confirming(checked), expected);
    expect(harness.gitCalls().filter(({ args }) => args.includes("--abort") || args.includes("--quit"))).toEqual([]);
  });
});

// ---- 提交的保管 ----

describe("提交的保管", () => {
  it("T468 P2a 拆除后 detached 提交可由 rescue ref 找到", async () => {
    await use();
    const sha = await commit("frontend", "a.txt");
    const checked = await remove();
    expect(checked).toMatchObject({ ok: true, needsConfirm: ["detached_commits", "stale_base"] });
    await expectRefused({ ...confirming(checked), confirmedHeads: [] }, { blockedReason: "head_changed" });
    await expectRemoved(await removeAll());
    expect(await rescued("frontend")).toEqual([sha]);
    expect(await git(harness.fixture.mainRepo("frontend"), "show", "--format=", "--name-only", sha)).toBe("a.txt");
  });

  it("T468 rescue ref 写入失败时不改动任何仓", async () => {
    await use();
    const sha = await commit("backend", "a.txt");
    onNth(["update-ref"], 3, () => "fail");
    const finished = await removeAll();
    await expectUntouched(finished);
    expect(finished.snapshot).toMatchObject({ blockedReason: "check_failed" });
    expect(await headOf(repoPath("backend"))).toBe(sha);
  });

  it("T471 全部主干为本地分支时预检不返回 stale_base 且没有 fetch", async () => {
    const repos = ["backend", "frontend"];
    harness = await createHarness({ repos: repos.map((name) => ({ name, remote: false })) });
    const input = { name: "测试系统", rootDir: harness.fixture.rootDir, repos: repos.map((name) => ({ name, defaultRef: "refs/heads/main" })) };
    expect(await harness.call(registerPoolRpc, input)).toMatchObject({ ok: true });
    await harness.seedDesk("work2");
    const checked = await remove();
    expect(checked).toMatchObject({ ok: true });
    expect(checked.needsConfirm).toBeUndefined();
    expect(callsOf("fetch")).toEqual([]);
    const { confirmedHeads } = confirming(checked);
    expect((await finish((await remove({ confirmedHeads })).jobId ?? "")).snapshot).toMatchObject({ status: "succeeded" });
    expect(callsOf("fetch")).toEqual([]);
  });

  it("T488 没有成功的 fetch 记录时返回 stale_base", async () => {
    await use();
    const checked = await remove();
    expect(checked).toMatchObject({ ok: true, needsConfirm: ["stale_base"] });
    expect(checked.lastFetchAt).toBeUndefined();
    await expectRefused({ ...confirming(checked), confirmStaleBase: false }, { needsConfirm: ["stale_base"] });
    await fetchAll();
    expect((await remove()).needsConfirm).toBeUndefined();
  });

  it("T488 最近一次 fetch 失败时返回 stale_base，带 confirmStaleBase 可继续", async () => {
    await use();
    const { now } = harness.deps;
    const fetchedAt = new Date("2026-12-24T01:02:03.004Z");
    harness.deps.now = () => fetchedAt;
    await fetchAll();
    harness.deps.now = now;
    await rename(harness.fixture.bare("frontend"), awayPath("bare"));
    expect(await fetchAll()).toMatchObject({ status: "failed" });
    const checked = await remove();
    expect(checked).toMatchObject({ ok: true, needsConfirm: ["stale_base"], lastFetchAt: fetchedAt.toISOString() });
    await expectRefused({ ...confirming(checked), confirmStaleBase: undefined }, { needsConfirm: ["stale_base"] });
    await expectRemoved(await removeAll());
  });
});

// ---- 忽略文件与模板 ----

describe("忽略文件", () => {
  beforeEach(() => use());

  it("T476 P3a 与主书桌不同、只存在于本书桌的忽略散文件都列出，确认后备份再删除", async () => {
    await writeFiles({
      [mainPath("frontend", ".env.local")]: "main", [repoPath("frontend", ".env.local")]: "mine",
      [repoPath("backend", ".env.local")]: "only here",
      [mainPath("middleware", ".env.local")]: "same", [repoPath("middleware", ".env.local")]: "same",
    });
    const checked = await remove();
    const files = ["backend/.env.local", "frontend/.env.local"];
    expect(checked).toMatchObject({ ok: true, needsConfirm: ["ignored_files", "stale_base"], ignoredFiles: files, ignoredDirs: [] });
    const partly = { ...confirming(checked), confirmedIgnoredFiles: [files[0]] };
    expect(await expectRefused(partly, { needsConfirm: ["ignored_files"] })).toMatchObject({ ignoredFiles: files });

    const finished = await removeAll();
    await expectRemoved(finished);
    const [backup, ...others] = await backupsOf();
    expect(others).toEqual([]);
    expect(await Promise.all(files.map((file) => readFile(path.join(backup.path, file), "utf8")))).toEqual(["only here", "mine"]);
    expect((await lstat(backup.path)).mode & 0o777).toBe(0o700);
    expect((await lstat(path.join(backup.path, files[0]))).mode & 0o777).toBe(0o600);
    expect(deskMessages(finished)).toEqual([
      expect.stringMatching(/^已备份 2 个文件到 .*，到期日 \d{4}-\d\d-\d\d：backend\/\.env\.local、frontend\/\.env\.local$/),
    ]);
    expect(deskMessages(finished)[0]).toContain(backup.path);
    expect(await readFile(mainPath("frontend", ".env.local"), "utf8")).toBe("main");
  });

  it("T476 名单外目录没有勾选时返回 needsConfirm", async () => {
    await writeFiles({ [repoPath("frontend", "data/a.db")]: "12345", [repoPath("frontend", "node_modules/x/index.js")]: "x" });
    const checked = await remove();
    expect(checked).toMatchObject({ ok: true, needsConfirm: ["ignored_files", "stale_base"], ignoredFiles: [] });
    expect(checked.ignoredDirs).toEqual([
      { path: "frontend/data", sizeBytes: 5, isCache: false, mark: expect.any(String) }, { path: "frontend/node_modules", sizeBytes: null, isCache: true },
    ]);
    await expectRefused({ ...confirming(checked), confirmedIgnoredDirs: [] }, { needsConfirm: ["ignored_files"] });
    await expectRemoved(await removeAll());
    expect(await backupsOf()).toEqual([]);
  });

  it.each(["新的文件", "新的子目录"])("确认之后目录里又放进%s：执行时要求重新确认，没有改动；重新确认后才删除", async (kind) => {
    await writeFiles({ [repoPath("frontend", "data/a.db")]: "12345" });
    const checked = await remove();
    const added = repoPath("frontend", kind === "新的文件" ? "data/notes.md" : "data/deep/notes.md");
    await writeFiles({ [added]: "笔记" });
    await expectRefused(confirming(checked), { needsConfirm: ["ignored_files"] });
    expect(await readFile(added, "utf8")).toBe("笔记");
    await expectRemoved(await removeAll());
  });

  it("确认之后目录里的文件只是被改写：照常删除；没有给出 confirmedDirMarks 时不核对，漏掉一个则要求确认", async () => {
    await writeFiles({ [repoPath("frontend", "data/a.db")]: "12345" });
    const checked = await remove();
    await expectRefused({ ...confirming(checked), confirmedDirMarks: [] }, { needsConfirm: ["ignored_files"] });
    await writeFiles({ [repoPath("frontend", "data/a.db")]: "更长的内容" });
    const { confirmedDirMarks, ...rest } = confirming(checked);
    expect(confirmedDirMarks).toHaveLength(1);
    const { jobId } = await remove(rest);
    await expectRemoved(await finish(jobId ?? ""));
  });

  it("T476 P3c 忽略目录含嵌套 Git 仓返回 nested_repo", async () => {
    await mkdir(repoPath("frontend", "node_modules/pkg/.git"), { recursive: true });
    const expected = { blockedReason: "nested_repo", blockedRepos: [{ repo: "frontend", reason: "nested_repo", message: expect.stringContaining("frontend/node_modules/pkg") }] };
    const checked = await expectRefused({}, expected);
    await expectRefused(confirming(checked), expected);
  });

  it("L259 受跟踪目录中的嵌套 Git 仓：预检与执行都返回 nested_repo，嵌套仓仍在", async () => {
    const pkg = repoPath("frontend", "pkg");
    await writeFiles({ [path.join(pkg, "a.txt")]: "a\n" });
    await harness.fixture.git(repoPath("frontend"), "add", "pkg");
    await harness.fixture.git(repoPath("frontend"), "commit", "--quiet", "-m", "add pkg");
    await harness.fixture.git(pkg, "init", "--quiet");
    const expected = { blockedReason: "nested_repo", blockedRepos: [{ repo: "frontend", reason: "nested_repo", message: expect.stringContaining("frontend/pkg") }] };
    const checked = await expectRefused({}, expected);
    await expectRefused(confirming(checked), expected);
    expect(await headOf(repoPath("frontend"))).toBeTruthy();
    await expect(harness.fixture.git(pkg, "rev-parse", "--show-toplevel")).resolves.toBe(pkg);
  });

  it("T476 文件名不是 UTF-8 的忽略文件：预检与执行都返回 check_failed 并要求改名或移走，没有改动", async () => {
    const { file, create } = await useNonUtf8();
    await create();
    const confirmedHeads = await Promise.all(REPOS.map(async (repo) => ({ repo, headSha: await headOf(repoPath(repo)) })));
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    for (const input of [{}, { confirmedHeads, confirmStaleBase: true }]) {
      const { blockedRepos } = await expectRefused(input, { blockedReason: "check_failed" });
      expect(blockedRepos).toEqual([{ repo: "frontend", reason: "check_failed", message: expect.stringContaining(DECODED_NAME) }]);
      expect(blockedRepos[0].message).toContain("请改名或移走");
    }
    expect(await isFile(file)).toBe(true);
  });

  it("T476 备份之前已被用户删除的忽略文件：重新列出后不在清单中，拆除完成", async () => {
    await writeFiles({ [repoPath("frontend", ".env.local")]: "gone", [repoPath("backend", ".env.local")]: "mine" });
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    onBackupStart(() => unlinkSync(repoPath("frontend", ".env.local")));
    const finished = await removeAll();
    await expectRemoved(finished);
    expect(deskMessages(finished)).toEqual([expect.stringMatching(/^已备份 1 个文件到 .*：backend\/\.env\.local$/)]);
  });

  it("文件很多时备份途中更新个数，结果只列出前 20 个，全部的在备份中", async () => {
    const files = Array.from({ length: 45 }, (_, index) => `logs-${String(index).padStart(2, "0")}.log`);
    await writeFile(repoPath("backend", ".gitignore"), "*.log\n.env.local\n");
    await harness.fixture.git(repoPath("backend"), "add", "-A");
    await harness.fixture.git(repoPath("backend"), "commit", "-qm", "忽略日志");
    await writeFiles(Object.fromEntries(files.map((file) => [repoPath("backend", file), file])));
    const { jobId = "" } = await remove(confirming(await remove()));
    const seen = new Set<string>();
    harness.deps.jobs.watch(jobId, ({ steps }) => steps.filter(({ status, repo }) => status === "running" && repo === undefined).forEach(({ message = "" }) => seen.add(message)));
    const { steps } = await harness.waitJob(jobId);
    expect([...seen]).toEqual(["0", "20", "40"].map((count) => `正在备份被 Git 忽略的文件：${count} / 45`));
    const [message = ""] = steps.filter(({ repo }) => repo === undefined).map((step) => step.message);
    expect(message).toMatch(/^已备份 45 个文件到 .*、backend\/logs-19\.log 等$/);
    const [backup] = await backupsOf();
    expect((await readdir(path.join(backup.path, "backend"))).sort()).toEqual(files);
  });

  it("T476 已备份的忽略文件在移除前被删除：不当作新内容，拆除完成", async () => {
    await writeFile(repoPath("backend", ".env.local"), "mine");
    onNth(["update-ref"], 3, () => rm(repoPath("backend", ".env.local")));
    await expectRemoved(await removeAll());
    const [backup] = await backupsOf();
    expect(await readFile(path.join(backup.path, "backend/.env.local"), "utf8")).toBe("mine");
  });

  it("T476 列出之后被换成 FIFO 的忽略文件不备份，但会说明", async () => {
    const file = repoPath("frontend", ".env.local");
    await writeFile(file, "mine");
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    onBackupStart(() => {
      unlinkSync(file);
      makeFifo(file);
    });
    const finished = await removeAll();
    await expectRemoved(finished);
    expect(deskMessages(finished)).toEqual(["以下不是普通文件，没有内容可以备份，将随仓库删除：frontend/.env.local"]);
    expect(await backupsOf()).toEqual([]);
  });
});

describe("根目录模板", () => {
  const SYNC_FILES = ["AGENTS.md", "CLAUDE.md", "docs/guide.md"];
  const mainFile = (file: string): string => path.join(harness.fixture.mainDesk, file);
  const deskFile = (file: string): string => path.join(harness.deskPath("work2"), file);

  beforeEach(async () => {
    harness = await createHarness();
    await writeFiles(Object.fromEntries(SYNC_FILES.map((file) => [mainFile(file), `${file}\n`])));
    await harness.registerPool({ syncFiles: SYNC_FILES });
    await harness.seedDesk("work2");
  });

  it("T476 P3d 根目录中内容相同的模板被删除，改过的与未知文件保留", async () => {
    await writeFiles({
      [deskFile("AGENTS.md")]: "AGENTS.md\n", [deskFile("CLAUDE.md")]: "改过\n", [deskFile("docs/guide.md")]: "docs/guide.md\n",
      [deskFile("notes.txt")]: "mine",
    });
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "succeeded" }, state: undefined });
    expect(deskMessages(finished)).toEqual([expect.stringMatching(/^工作区目录中还有其他内容，已保留：CLAUDE\.md、notes\.txt。/)]);
    expect((await readdir(harness.deskPath("work2"))).sort()).toEqual(["CLAUDE.md", "notes.txt"]);
    expect(await readFile(deskFile("CLAUDE.md"), "utf8")).toBe("改过\n");
    for (const file of SYNC_FILES) expect(await readFile(mainFile(file), "utf8")).toBe(`${file}\n`);
  });

  it("T476 P3d 只剩内容相同的模板时书桌目录一并删除", async () => {
    await writeFiles(Object.fromEntries(SYNC_FILES.map((file) => [deskFile(file), `${file}\n`])));
    await expectRemoved(await removeAll());
  });

  it("T476 P3d 模板的父目录是指向书桌外的 symlink 时不删除外部文件", async () => {
    const outside = path.join(harness.fixture.root, "outside");
    await writeFiles({ [path.join(outside, "guide.md")]: "docs/guide.md\n" });
    await symlink(outside, deskFile("docs"));
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "succeeded" }, state: undefined });
    expect(deskMessages(finished)).toEqual([expect.stringMatching(/^工作区目录中还有其他内容，已保留：docs。/)]);
    expect(await readFile(path.join(outside, "guide.md"), "utf8")).toBe("docs/guide.md\n");
  });
});

// ---- 检查失败 ----

describe("T477 检查失败", () => {
  /** 预检与执行都以 reason 拒绝，没有任何改动；返回预检结果。 */
  async function expectBlocked(reason: "check_failed" | "dirty"): Promise<RemoveOutput> {
    // 损坏的子仓读不到 HEAD；检查失败先于 HEAD 比较，用什么值都不影响结果
    const confirmedHeads = await Promise.all(REPOS.map(async (repo) => ({ repo, headSha: await headOf(repoPath(repo)).catch(() => "unreadable") })));
    const checked = await expectRefused({}, { blockedReason: reason });
    await expectRefused({ confirmedHeads, confirmStaleBase: true }, { blockedReason: reason });
    return checked;
  }

  /** 标记文件存在时改由 body 处理 git status，其余参数原样转给真实 git。 */
  async function useFakeStatus(body: string, options: Parameters<typeof createHarness>[0]): Promise<void> {
    const directory = await mkdtemp(path.join(os.tmpdir(), "polydesk-fake-git-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const [gitPath, marker] = [path.join(directory, "git"), path.join(directory, "enabled")];
    await writeFile(gitPath, `#!/bin/sh\nif [ -e "${marker}" ]; then case " $* " in *" status "*) ${body};; esac; fi\nexec git "$@"\n`, { mode: 0o755 });
    await use("ready", { gitPath, ...options });
    await writeFile(marker, "");
  }

  it("T477 P7a 检查命令超时返回 check_failed", async () => {
    await useFakeStatus("exec sleep 60", { timeouts: { query: 2_000 } });
    expect((await expectBlocked("check_failed")).message).toContain("frontend：git status 超时");
  });

  it("T477 P7b 输出超过 maxBuffer 返回 check_failed", async () => {
    await useFakeStatus("yes '# branch' | head -c 300000; exit 0", { maxBuffer: 64 * 1024 });
    expect((await expectBlocked("check_failed")).message).toContain("frontend：git status 的输出超过上限");
  });

  it("T477 P7c status.showUntrackedFiles=no 且有未跟踪文件返回 dirty", async () => {
    await use();
    await git(harness.fixture.mainRepo("frontend"), "config", "status.showUntrackedFiles", "no");
    await writeFile(repoPath("frontend", "new.txt"), "");
    const checked = await expectBlocked("dirty");
    expect(checked.blockedRepos).toEqual([{ repo: "frontend", reason: "dirty", message: "1 个文件有未提交的改动" }]);
    expect(checked).not.toHaveProperty("message");
  });

  it("T477 P7d skip-worktree 条目返回 check_failed", async () => {
    await use();
    await writeFile(repoPath("frontend", "README.md"), "本地改动\n");
    await git(repoPath("frontend"), "update-index", "--skip-worktree", "README.md");
    expect((await expectBlocked("check_failed")).message).toMatch(/^frontend：.*README\.md$/);
  });

  it("T477 P7e 子仓 .git 文件缺失且上层是 Git 仓返回 check_failed", async () => {
    await use();
    await git(harness.deskPath("work2"), "init", "--quiet");
    await rm(repoPath("frontend", ".git"));
    expect((await expectBlocked("check_failed")).message).toContain("不是完整的 Git 仓库");
  });

  it("T477 P7f 环境带 GIT_DIR 且有未提交改动返回 dirty", async () => {
    // 该仓是干净的：环境变量没有清理时，检查的就是它
    const decoy = await createGitFixture({ repos: [{ name: "decoy" }] });
    cleanups.push(() => decoy.cleanup());
    const decoyRepo = decoy.mainRepo("decoy");
    await use("ready", { env: { GIT_DIR: path.join(decoyRepo, ".git"), GIT_WORK_TREE: decoyRepo } });
    await writeFile(repoPath("frontend", "README.md"), "改动\n");
    await expectBlocked("dirty");
  });

  it("T478 P8 submodule 有未推送分支时返回 submodule 且分支仍在", async () => {
    await use();
    const own = await addSubmodule();
    const expected = { blockedReason: "submodule", blockedRepos: [{ repo: "frontend", reason: "submodule" }] };
    const checked = await expectRefused({}, expected);
    await expectRefused({ ...confirming(checked), confirmedHeads: await Promise.all(REPOS.map(async (repo) => ({ repo, headSha: await headOf(repoPath(repo)) }))) }, expected);
    expect(await git(repoPath("frontend", "lib"), "rev-parse", "refs/heads/own")).toBe(own);
  });

  it("K-15 check_failed 带 message：挂载判定、Git 检查、活动查询失败", async () => {
    await use();
    harness.paseo.fail("agents.list", new Error("连接已断开"), 2);
    const activity = await readDeskActivity(harness.paseo.api, harness.deskPath("work2"));
    expect(activity).toEqual({ ok: false, message: expect.stringContaining("连接已断开") });
    const queried = await expectRefused({}, { blockedReason: "check_failed", blockedRepos: [] });
    expect(queried.message).toBe(activity.ok ? "" : activity.message);

    await git(harness.fixture.mainRepo("backend"), "worktree", "lock", "--reason", "usb disk", repoPath("backend"));
    await writeFile(repoPath("frontend", "README.md"), "改动\n");
    await git(repoPath("frontend"), "update-index", "--assume-unchanged", "README.md");
    const { message, blockedRepos } = await expectBlocked("check_failed");
    expect(message).toMatch(/^backend：worktree 已被锁定（原因：usb disk）.*；frontend：存在 skip-worktree 或 assume-unchanged 条目.*$/s);
    expect(blockedRepos.map(({ repo }) => repo)).toEqual(["backend", "frontend"]);
  });
});

// ---- 归档之后的变化 ----

describe("T480 归档之后的变化", () => {
  beforeEach(async () => {
    await use();
    harness.paseo.addWorkspace(harness.deskPath("work2"));
  });

  it("T480 归档后 job 复查前注入未提交改动返回 dirty，全部仓不变", async () => {
    afterArchive(() => writeFile(repoPath("frontend", "new.txt"), "mine"));
    const finished = await removeAll();
    await expectUntouched(finished);
    expect(finished.snapshot).toMatchObject({ blockedReason: "dirty" });
    expect(stepOf(finished, "frontend")).toEqual({
      desk: "work2", repo: "frontend", status: "failed", blockedReason: "dirty", message: "1 个文件有未提交的改动",
    });
    expect(callsOf("update-ref")).toEqual([]);
    expect(await readFile(repoPath("frontend", "new.txt"), "utf8")).toBe("mine");
  });

  it("T480 归档后当前分支的 upstream 消失返回 needsConfirm unpushed", async () => {
    await git(repoPath("frontend"), "switch", "--quiet", "-c", "feat/a");
    await git(repoPath("frontend"), "push", "--quiet", "-u", "origin", "feat/a");
    afterArchive(() => git(harness.fixture.mainRepo("frontend"), "update-ref", "-d", "refs/remotes/origin/feat/a"));
    const finished = await removeAll();
    await expectUntouched(finished);
    expect(finished.snapshot.needsConfirm).toEqual(["unpushed"]);
  });

  it("T480 归档后出现新的忽略文件返回 needsConfirm ignored_files 并列出，没有备份", async () => {
    afterArchive(() => writeFile(repoPath("frontend", ".env.local"), "mine"));
    const finished = await removeAll();
    await expectUntouched(finished);
    expect(finished.snapshot.needsConfirm).toEqual(["ignored_files"]);
    expect(deskMessages(finished)).toEqual(["确认之后出现新的忽略文件或目录，未删除任何仓库：frontend/.env.local"]);
    expect(await backupsOf()).toEqual([]);
  });
});

// ---- 预检与确认 ----

describe("预检与确认", () => {
  beforeEach(() => use());

  it("T481 P9b 未推送须绑定 { repo, headSha }：缺一个仓或 sha 不同都返回 head_changed", async () => {
    await git(repoPath("frontend"), "switch", "--quiet", "-c", "feat/a");
    const sha = await commit("frontend", "a.txt");
    const checked = await remove();
    expect(checked).toMatchObject({ ok: true, needsConfirm: ["unpushed", "stale_base"] });
    const { confirmedHeads, ...rest } = confirming(checked);
    const wrong = [
      confirmedHeads.filter(({ repo }) => repo !== "frontend"),
      confirmedHeads.filter(({ repo }) => repo !== "backend"),
      confirmedHeads.map((head) => (head.repo === "frontend" ? { ...head, headSha: confirmedHeads[0].headSha } : head)),
      [],
    ];
    for (const heads of wrong) await expectRefused({ ...rest, confirmedHeads: heads }, { blockedReason: "head_changed", heads: checked.heads });
    await expectRemoved(await removeAll());
    expect(await git(harness.fixture.mainRepo("frontend"), "rev-parse", "refs/heads/feat/a")).toBe(sha);
  });

  it("T481 P7g upstream 已被删除返回 unpushed", async () => {
    await git(repoPath("frontend"), "switch", "--quiet", "-c", "feat/a");
    await git(repoPath("frontend"), "push", "--quiet", "-u", "origin", "feat/a");
    await fetchAll();
    expect((await remove()).needsConfirm).toBeUndefined();
    await git(harness.fixture.bare("frontend"), "branch", "-D", "feat/a");
    await fetchAll();
    expect(await remove()).toMatchObject({ ok: true, needsConfirm: ["unpushed"] });
  });

  it("T481 主书桌返回 main_desk", async () => {
    const confirmedHeads = await Promise.all(REPOS.map(async (repo) => ({ repo, headSha: await headOf(harness.fixture.mainRepo(repo)) })));
    for (const input of [{}, { confirmedHeads, confirmStaleBase: true }]) {
      await expectRefused({ deskName: "work1", ...input }, { blockedReason: "main_desk" });
    }
  });

  it.each<[string, () => string]>([
    ["running", () => harness.paseo.addAgent(harness.deskPath("work2"), { status: "running" })],
    ["仓库目录中待审批", () => harness.paseo.addAgent(repoPath("frontend"), { status: "idle", pendingPermissions: 1 })],
    ["后台", () => harness.paseo.addAgent(harness.deskPath("work2"), { status: "running", background: true })],
  ])("T481 active_agent：%s Agent", async (_title, addAgent) => {
    const checked = await remove();
    addAgent();
    await expectRefused({}, { blockedReason: "active_agent", heads: checked.heads });
    await expectRefused(confirming(checked), { blockedReason: "active_agent" });
  });

  it("T481 终端或服务查询报错返回 check_failed", async () => {
    const checked = await remove();
    for (const method of ["terminals.list", "workspaces.list"] as const) {
      harness.paseo.fail(method, new Error("连接已断开"), 2);
      const expected = { blockedReason: "check_failed", message: expect.stringContaining("连接已断开"), terminals: [], services: [] };
      await expectRefused({}, expected);
      await expectRefused(confirming(checked), expected);
    }
  });

  it("T481 终端、服务与子目录 Workspace 未确认时返回 needsConfirm，确认后一并归档", async () => {
    const root = harness.paseo.addWorkspace(harness.deskPath("work2"), { services: ["web"] });
    const child = harness.paseo.addWorkspace(repoPath("frontend"));
    const terminal = harness.paseo.addTerminal(repoPath("frontend"), "zsh");
    const checked = await remove();
    expect(checked).toMatchObject({
      ok: true, needsConfirm: ["terminals", "services", "other_workspaces", "stale_base"],
      terminals: [{ id: terminal, name: "zsh", cwd: repoPath("frontend") }],
      services: [{ scriptName: "web", workspaceId: root, directory: harness.deskPath("work2") }],
      otherWorkspaces: [{ workspaceId: child, directory: repoPath("frontend") }],
    });
    const input = confirming(checked);
    await expectRefused({ ...input, confirmedWorkspaceIds: undefined }, { needsConfirm: ["other_workspaces"] });
    await expectRefused({ ...input, confirmedTerminalIds: [], confirmedServiceNames: [] }, { needsConfirm: ["terminals", "services"] });
    const output = await remove(input);
    expect(output.archived).toEqual([root, child].map((workspaceId) => ({ workspaceId, archivedAt: expect.any(String) })));
    await expectRemoved(await finish(output.jobId ?? ""));
  });

  it("T481 根目录登记两个 Workspace 时两个都归档且不列入 otherWorkspaces", async () => {
    const ids = [harness.paseo.addWorkspace(harness.deskPath("work2")), harness.paseo.addWorkspace(harness.deskPath("work2"))];
    const checked = await remove();
    expect(checked).toMatchObject({ ok: true, needsConfirm: ["stale_base"], otherWorkspaces: [] });
    const output = await remove(confirming(checked));
    expect(output.archived.map(({ workspaceId }) => workspaceId)).toEqual(ids);
    await expectRemoved(await finish(output.jobId ?? ""));
    expect(ids.map((id) => harness.paseo.archived(id))).toEqual([true, true]);
  });

  it("T481 拆除 work5 后 git worktree list 没有残留登记", async () => {
    await harness.seedDesk("work5");
    const finished = await removeAll({ deskName: "work5" });
    expect(finished).toMatchObject({ snapshot: { status: "succeeded" }, holder: null, state: undefined });
    expect(existsSync(harness.deskPath("work5"))).toBe(false);
    for (const repo of REPOS) expect(await git(harness.fixture.mainRepo(repo), "worktree", "list")).not.toContain("work5");
    expect(await registeredRepos()).toEqual(REPOS);
    expect(desk()?.state).toBe("ready");
  });

  it("T486 带 confirmedHeads 重复调用返回同一 jobId", async () => {
    const input = confirming(await remove());
    const release = await harness.holdGit({ slots: 3 }); // job 停在写 rescue ref 处
    const { jobId } = await remove(input);
    expect(jobId).toEqual(expect.any(String));
    expect(await remove(input)).toMatchObject({ ok: true, jobId });
    expect(await remove()).toMatchObject({ ok: false, blockedReason: "desk_busy", activeJobId: jobId });
    await release();
    await expectRemoved(await finish(jobId ?? ""));
    expect(callsOf("worktree", "remove")).toHaveLength(3);
  });

  it("T487 start-task、reset 占用时返回 desk_busy", async () => {
    const workspaceDir = harness.deskPath("work2");
    const input = confirming(await remove());
    const { confirmedHeads } = input;
    const operations = [
      () => harness.call(startTaskRpc, { workspaceDir, mode: "new", branchName: "feat/a", repos: ["frontend"] }),
      () => harness.call(resetDeskRpc, { workspaceDir, confirmedHeads }),
    ];
    // 先复位再建分支：建分支不改变提交，但会多一个 unpushed 待确认项
    for (const begin of operations.reverse()) {
      const release = await harness.holdGit({ slots: 3 });
      const { jobId } = await begin();
      expect(jobId).toEqual(expect.any(String));
      for (const request of [{}, input]) {
        expect(await remove(request)).toMatchObject({ ok: false, blockedReason: "desk_busy", activeJobId: jobId });
      }
      await release();
      expect(await harness.waitJob(jobId ?? "")).toMatchObject({ status: "succeeded" });
    }
    expect(desk()?.state).toBe("ready");
  });

  it("K-15 归档中止带 message：被运行中的 Agent 拦截与调用抛错两种情况", async () => {
    const root = harness.paseo.addWorkspace(harness.deskPath("work2"));
    const input = confirming(await remove());
    const prefix = `归档 ${harness.deskPath("work2")} 的工作区失败：`;
    harness.paseo.fail("workspaces.archive", new Error("连接已断开"));
    const failed = await remove(input);
    expect(failed).toMatchObject({ ok: false, blockedReason: "check_failed", archived: [{ workspaceId: root, archivedAt: null }] });
    expect(failed.message?.startsWith(prefix)).toBe(true);
    expect(failed.message).toContain("连接已断开");

    beforeArchive(async () => harness.paseo.addAgent(harness.deskPath("work2"), { status: "running" }));
    const blocked = await remove(input);
    expect(blocked).toMatchObject({ ok: false, blockedReason: "active_agent", message: `${prefix}1 agent is still running and will be stopped.` });
  });

  it("书桌或书桌池不存在时抛错；归属标记缺失返回 not_owner；registry 不可读返回 registry_error", async () => {
    await expect(remove({ poolId: "gone" })).rejects.toThrow("项目不存在，可能已被删除，请刷新页面");
    await expect(remove({ deskName: "work9" })).rejects.toThrow("找不到工作区 work9，可能已经删除，请刷新页面");
    await rm(path.join(harness.fixture.rootDir, ".polydesk-owner.json"));
    await expectRefused({}, { blockedReason: "not_owner" });
    const id = poolId();
    await writeFile(path.join(harness.dataDir, "registry.json"), "{");
    await harness.restart();
    expect(await harness.call(removeDeskRpc, { poolId: id, deskName: "work2" })).toMatchObject({ ok: false, blockedReason: "registry_error" });
  });
});

// ---- 路径规则 ----

describe("路径规则", () => {
  it("T481 拆除 desk-1 不匹配也不归档 desk-10 的 Workspace", async () => {
    harness = await createHarness();
    await harness.registerPool({ deskPrefix: "desk-" });
    await harness.seedDesk("desk-1");
    await harness.seedDesk("desk-10");
    const own = harness.paseo.addWorkspace(harness.deskPath("desk-1"));
    const other = harness.paseo.addWorkspace(harness.deskPath("desk-10"), { services: ["web"] });
    harness.paseo.addAgent(harness.deskPath("desk-10"), { status: "running" });
    harness.paseo.addTerminal(harness.deskPath("desk-10"));
    expect(await remove({ deskName: "desk-1" })).toMatchObject({ ok: true, needsConfirm: ["stale_base"], terminals: [], services: [], otherWorkspaces: [] });
    expect(await removeAll({ deskName: "desk-1" })).toMatchObject({ snapshot: { status: "succeeded" }, state: undefined });
    expect([own, other].map((id) => harness.paseo.archived(id))).toEqual([true, false]);
    expect(await registeredRepos("desk-10")).toEqual(REPOS);
    expect(desk("desk-10")?.state).toBe("ready");
  });

  it("T481 M2 只有后台 Workspace 的目录不写入 archivedDirs，其余为 Paseo 记录的原文", async () => {
    await use();
    const link = path.join(harness.fixture.root, "link");
    await symlink(harness.fixture.rootDir, link);
    const directories = [path.join(link, "work2"), `${repoPath("frontend")}/`];
    const background = harness.paseo.addWorkspace(repoPath("backend"), { background: true });
    const publics = directories.map((directory) => harness.paseo.addWorkspace(directory));
    onNth(["update-ref"], 1, () => "fail");
    await expectUntouched(await removeAll());
    expect([background, ...publics].map((id) => harness.paseo.archived(id))).toEqual([true, true, true]);
    expect(desk()?.archivedDirs).toEqual(directories);
    const listed = paseoCalls("workspaces.archive").map(({ args }) => args[0]);
    expect(listed).toEqual([background, ...publics]);
    await registerWorkspaces();
    expect([background, ...publics].map((id) => harness.paseo.archived(id))).toEqual([true, false, false]);
    expect(created()).toEqual([]);
  });

  it("T483 rootDir 经 symlink 注册而 cwd 为真实路径时返回 active_agent", async () => {
    harness = await createHarness();
    const link = path.join(harness.fixture.root, "link");
    await symlink(harness.fixture.rootDir, link);
    expect(await harness.call(registerPoolRpc, { name: "测试系统", rootDir: link })).toMatchObject({ ok: true, pool: { rootDir: link } });
    await harness.seedDesk("work2");
    expect(await remove()).toMatchObject({ ok: true });
    harness.paseo.addAgent(await realpath(repoPath("frontend")), { status: "running" });
    await expectRefused({}, { blockedReason: "active_agent" });
  });

  it("T483 rootDir 为真实路径而 cwd 经 symlink 时返回 active_agent", async () => {
    await use();
    const link = path.join(harness.fixture.root, "link");
    await symlink(repoPath("frontend"), link);
    harness.paseo.addAgent(link, { status: "running" });
    await expectRefused({}, { blockedReason: "active_agent" });
  });

  it("T483 悬空 symlink 返回 check_failed", async () => {
    await use();
    const link = path.join(harness.fixture.rootDir, "probe-link");
    await symlink(path.join(harness.fixture.root, "gone"), link);
    harness.paseo.addWorkspace(link);
    await expectRefused({}, { blockedReason: "check_failed", message: expect.stringContaining("无法解析 Workspace"), blockedRepos: [] });
    await rm(link);
    expect(await remove()).toMatchObject({ ok: true });
  });
});

// ---- 经验、.workflow 与旧任务文件 ----

describe("经验、.workflow 与旧任务文件", () => {
  let fake: FakeMaestro;
  afterEach(() => {
    faults.rename = undefined;
  });

  /** 开启 Maestro，主书桌已初始化，work2 的根目录有一个含 1 条经验的 Session。 */
  async function useMaestro(options: Parameters<typeof createHarness>[0] = {}): Promise<void> {
    const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-remove-maestro-")));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    fake = await createFakeMaestro(directory);
    await use("ready", { maestroPath: fake.path, ...options });
    await setEngine("maestro");
    await mkdir(path.join(harness.fixture.mainDesk, ".workflow"));
    await seedCandidate(harness.deskPath("work2"), "s-root", { title: "根目录" });
  }
  const setPool = (change: (pool: PoolConfig) => void): Promise<void> => harness.deps.registry.mutate((draft) => change(draft.pools[0]));
  const setEngine = (engine: PoolConfig["knowledgeEngine"]): Promise<void> => setPool((pool) => void (pool.knowledgeEngine = engine));
  /** 子仓中被忽略的内容不计入未提交的改动。 */
  const ignoreInRepo = (repo: string, pattern: string): Promise<void> =>
    writeFile(path.join(harness.fixture.mainRepo(repo), ".git", "info", "exclude"), `${pattern}\n`);
  /** repo 中有一个含 1 条经验的 Session，按 pattern 忽略。 */
  async function seedRepo(repo = "frontend", pattern = ".workflow/"): Promise<void> {
    await ignoreInRepo(repo, pattern);
    await seedCandidate(repoPath(repo), "s-repo", { title: "仓库" });
    await writeFile(repoPath(repo, ".workflow", "sessions", "s-repo", "raw.bin"), Buffer.from([0, 255, 10, 13, 128]));
  }

  const workflowOf = (...names: string[]): string => path.join(harness.deskPath("work2"), ".workflow", ...names);
  const quarantineRoot = (): string => path.join(harness.fixture.rootDir, ".polydesk-quarantine");
  const quarantined = async (): Promise<string[]> => (existsSync(quarantineRoot()) ? (await readdir(quarantineRoot())).sort() : []);
  /** 隔离区中 owner 的目录，须恰好 count 个，按时间排列。owner 为 work2 或 work2-<子仓>。 */
  async function quarantineOf(owner: string, count = 1): Promise<string[]> {
    const names = (await quarantined()).filter((name) => new RegExp(`^${owner}-\\.workflow-\\d{8}T\\d{9}Z$`).test(name));
    expect(names).toHaveLength(count);
    return names.map((name) => path.join(quarantineRoot(), name));
  }
  /** 目录中全部文件的内容，键为相对路径。 */
  async function readTree(root: string): Promise<Record<string, string>> {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort();
    return Object.fromEntries(await Promise.all(files.map(async (file) => [path.relative(root, file), (await readFile(file)).toString("base64")])));
  }
  async function sessionsIn(cwd: string): Promise<string[]> {
    const output = await harness.deps.maestro.run(["session", "list", "--json"], { cwd });
    return (JSON.parse(output.stdout) as { result: Array<{ session_id: string }> }).result.map(({ session_id }) => session_id);
  }
  const inboxTitles = async (): Promise<string[]> => {
    const file = path.join(harness.fixture.mainDesk, ".workflow", "sessions", "polydesk-inbox", "knowledge-delta.json");
    return (JSON.parse(await readFile(file, "utf8")) as { candidates: Array<{ title: string }> }).candidates.map(({ title }) => title);
  };
  const removedRepos = (): string[] => callsOf("worktree", "remove").map(({ args }) => path.basename(args[args.length - 1]));
  const stopCalls = async (): Promise<string[]> =>
    (await fake.calls()).filter(({ args }) => args.join(" ") === "search-daemon stop").map(({ cwd }) => path.relative(harness.fixture.rootDir, cwd));
  const collected = (count: number) => ({ desk: "work2", status: "done", message: `已收集 ${count} 条知识，待审 ${count} 条，自动暂存 0 条` });
  const rebuild = async (): Promise<void> => {
    expect(await harness.expand(2, 2)).toMatchObject({ status: "succeeded" });
    expect(desk()?.state).toBe("ready");
  };

  // ---- N-03 书桌自己的 .workflow ----

  it("正在建立代码索引时删除：先终止索引，移走之后不再出现 .workflow，同一编号可以重新建桌", async () => {
    await useMaestro();
    await fake.fail("kg sync", "hang");
    const { id } = harness.deps.registry.read().pools[0];
    await harness.deps.codeIndex.request(harness.deps.registry.read().pools[0].id, ["work2"]);
    const [jobId] = harness.deps.jobs.running(id);
    await vi.waitFor(() => expect(existsSync(path.join(harness.deskPath("work2"), ".maestroignore"))).toBe(true), 10_000);
    expect((await removeAll()).snapshot).toMatchObject({ kind: "remove", status: "succeeded" });
    expect(await harness.waitJob(jobId)).toMatchObject({ status: "succeeded", steps: [{ desk: "work2", status: "done", message: "工作区正在删除，已停止" }] });
    expect(existsSync(harness.deskPath("work2"))).toBe(false);
    const [moved] = await quarantineOf("work2");
    expect(existsSync(path.join(moved, ".workflow", "kg", "maestro.db.lock"))).toBe(false);
    await fake.fail("kg sync", "exit1");
    await rebuild();
  });

  it("开始移除子仓之前索引已经终止", async () => {
    await useMaestro();
    await fake.fail("kg sync", "hang");
    await harness.deps.codeIndex.request(harness.deps.registry.read().pools[0].id, ["work2"]);
    const [jobId] = harness.deps.jobs.running(harness.deps.registry.read().pools[0].id);
    const seen: unknown[] = [];
    harness.onGit((args) => args[0] === "worktree" && args[1] === "remove", async () => void seen.push(harness.deps.jobs.get(jobId)?.status));
    expect((await removeAll()).snapshot.status).toBe("succeeded");
    expect(new Set(seen)).toEqual(new Set(["succeeded"]));
  });

  it("自己执行 maestro kg sync 留下的默认 .maestroignore 一并删除，内容不同的保留并列出", async () => {
    await useMaestro();
    const file = path.join(harness.deskPath("work2"), ".maestroignore");
    await writeFile(file, DEFAULT_MAESTROIGNORE);
    expect((await removeAll()).snapshot.status).toBe("succeeded");
    expect(existsSync(harness.deskPath("work2"))).toBe(false);
    await rebuild();
    await writeFile(file, `${DEFAULT_MAESTROIGNORE}docs/\n`);
    expect(deskMessages(await removeAll())).toContainEqual(expect.stringContaining("已保留：.maestroignore"));
    expect(await readFile(file, "utf8")).toContain("docs/");
  });

  it("N-03 书桌的 .workflow 逐字节移入隔离区，在那里能列出原 Session；书桌目录已删除，同一编号可以重新建桌", async () => {
    await useMaestro();
    await writeFiles({ [workflowOf("specs", "a.md")]: "规范", [workflowOf("sessions", "s-root", "runs", "r1", "report.md")]: "报告" });
    const before = await readTree(workflowOf());
    const finished = await removeAll();
    await expectRemoved(finished);
    const [stowed] = await quarantineOf("work2");
    expect(await quarantined()).toHaveLength(1);
    expect(await readdir(stowed)).toEqual([".workflow"]);
    expect(await readTree(path.join(stowed, ".workflow"))).toEqual(before);
    expect(await sessionsIn(stowed)).toEqual(["s-root"]);
    expect(deskMessages(finished)).toEqual([collected(1).message, `.workflow 已移到待清理目录：${stowed}`]);
    const [stamp] = (await git(harness.fixture.mainRepo("backend"), "for-each-ref", "--format=%(refname:lstrip=4)", "refs/polydesk/rescue/work2/")).split("\n");
    expect(path.basename(stowed)).toBe(`work2-.workflow-${stamp}`);
    await rebuild();
  });

  it("N-03 书桌的 .workflow 改名失败：留在原处并列出，job 仍为 succeeded，没有留下空的隔离目录", async () => {
    await useMaestro();
    const before = await readTree(workflowOf());
    faults.rename = (source) => source === workflowOf();
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "succeeded" }, holder: null, state: undefined });
    expect(finished.snapshot.steps.filter(({ repo }) => repo === undefined)).toEqual([
      collected(1),
      { desk: "work2", status: "skipped", message: expect.stringMatching(/^\.workflow 未移到待清理目录（.*EXDEV.*），已保留在 .*；请自行移走，否则无法再次使用同一编号。移到 .* 后仍可收集其中的知识$/) },
      { desk: "work2", status: "skipped", message: expect.stringMatching(/^工作区目录中还有其他内容，已保留：\.workflow。/) },
    ]);
    expect(deskMessages(finished)[1]).toContain(workflowOf());
    expect(deskMessages(finished)[1]).toContain(`移到 ${quarantineRoot()}/<任意名称>/.workflow 后`);
    expect(await readTree(workflowOf())).toEqual(before);
    expect(await quarantined()).toEqual([]);
  });

  it("N-03 隔离区中已有同名内容时不覆盖，书桌的 .workflow 留在原处", async () => {
    await useMaestro();
    const fixed = new Date("2026-12-24T01:02:03.004Z");
    harness.deps.now = () => fixed;
    // rename 会直接用 symlink 替换已有的文件
    await rename(workflowOf(), awayPath("workflow"));
    await symlink(awayPath("workflow"), workflowOf());
    const target = path.join(quarantineRoot(), `work2-.workflow-${utcStamp(fixed)}`, ".workflow");
    await writeFiles({ [target]: "以前的内容" });
    const finished = await removeAll();
    expect(finished.snapshot.status).toBe("succeeded");
    expect(deskMessages(finished)[0]).toContain(`待清理目录中已有 ${target}`);
    expect(await readFile(target, "utf8")).toBe("以前的内容");
    expect((await lstat(workflowOf())).isSymbolicLink()).toBe(true);
  });

  it("N-03 书桌的 .workflow 是 symlink 时只移走链接，不停止搜索进程，指向的目录不变", async () => {
    await useMaestro();
    await rename(workflowOf(), awayPath("workflow"));
    await writeFile(path.join(awayPath("workflow"), "search-daemon.json"), "{}");
    await symlink(awayPath("workflow"), workflowOf());
    const before = await readTree(awayPath("workflow"));
    await expectRemoved(await removeAll());
    const [stowed] = await quarantineOf("work2");
    expect((await lstat(path.join(stowed, ".workflow"))).isSymbolicLink()).toBe(true);
    expect(await readTree(awayPath("workflow"))).toEqual(before);
    expect(await stopCalls()).toEqual([]);
  });

  it("N-03 书桌目录本身是 symlink 时不移走其中的 .workflow，写明原因", async () => {
    await useMaestro();
    for (const repo of REPOS) await git(harness.fixture.mainRepo(repo), "worktree", "remove", repoPath(repo));
    await rename(harness.deskPath("work2"), awayPath("work2"));
    await symlink(awayPath("work2"), harness.deskPath("work2"));
    const before = await readTree(path.join(awayPath("work2"), ".workflow"));
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "succeeded" }, state: undefined });
    expect(deskMessages(finished)[1]).toMatch(/^\.workflow 未移到待清理目录（工作区目录是 symlink），已保留在 /);
    expect(await readTree(path.join(awayPath("work2"), ".workflow"))).toEqual(before);
    expect(await quarantined()).toEqual([]);
  });

  it("N-03 先停止搜索进程再改名，子仓的在取主仓锁之前", async () => {
    await useMaestro();
    await seedRepo();
    const markers = [workflowOf("search-daemon.json"), repoPath("frontend", ".workflow", "search-daemon.json")];
    for (const marker of markers) await writeFile(marker, "{}");
    let release: (() => Promise<void>) | undefined;
    // rescue ref 都已写完，此后 job 只在移除 frontend 时需要这把锁
    onNth(["update-ref"], 3, async () => void harness.holdGit({ mainRepo: harness.fixture.mainRepo("frontend") }).then((held) => (release = held)));
    const jobId = await start();
    await vi.waitFor(async () => expect(await stopCalls()).toEqual(["work2/frontend"]), { timeout: 20_000 });
    expect(removedRepos()).toEqual(["backend"]);
    expect(existsSync(repoPath("frontend", ".workflow"))).toBe(true);
    await vi.waitFor(() => expect(release).toBeDefined());
    await release?.();
    await expectRemoved(await finish(jobId));
    expect(await stopCalls()).toEqual(["work2/frontend", "work2"]);
    // stop 只有在改名之前执行，才找得到并删除登记文件
    for (const owner of ["work2", "work2-frontend"]) {
      const [stowed] = await quarantineOf(owner);
      expect(existsSync(path.join(stowed, ".workflow", "search-daemon.json"))).toBe(false);
    }
  });

  it("N-03 搜索进程停止失败只记为 skipped，照常移走并完成", async () => {
    await useMaestro();
    await seedRepo();
    for (const marker of [workflowOf("search-daemon.json"), repoPath("frontend", ".workflow", "search-daemon.json")]) await writeFile(marker, "{}");
    await fake.fail("search-daemon stop", "exit1");
    const finished = await removeAll();
    await expectRemoved(finished);
    expect(finished.snapshot.steps.filter(({ message }) => message?.includes("搜索进程未停止"))).toEqual([
      { desk: "work2", status: "skipped", message: expect.stringMatching(/^frontend 的搜索进程未停止：.*模拟失败.*。它空闲后会自行退出$/s) },
      { desk: "work2", status: "skipped", message: expect.stringMatching(/^搜索进程未停止：.*模拟失败.*。它空闲后会自行退出$/s) },
    ]);
    await quarantineOf("work2");
    await quarantineOf("work2-frontend");
  });

  it("N-03 全部子仓原本不在，移走 .workflow 之后删除记录失败：state 为 removing，继续拆除时已没有 .workflow 也能完成", async () => {
    await useMaestro();
    for (const repo of REPOS) await git(harness.fixture.mainRepo(repo), "worktree", "remove", repoPath(repo));
    harness.failRegistryWrite(2);
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed" }, holder: null, state: "removing" });
    const stowed = await quarantineOf("work2");
    expect(deskMessages(finished)).toEqual([
      collected(1).message, `.workflow 已移到待清理目录：${stowed[0]}`, expect.stringContaining("再次点「继续删除」即可完成"),
    ]);
    const again = await removeAll();
    await expectRemoved(again);
    expect(deskMessages(again)).toEqual([]);
    expect(await quarantineOf("work2")).toEqual(stowed);
  });

  it.each([undefined, "none"] as const)("N-03 引擎为 %s 时与首版相同：书桌的 .workflow 留在原处，子仓的随子仓删除，没有调用 maestro", async (engine) => {
    await useMaestro();
    await seedRepo();
    await setEngine(engine);
    const before = await readTree(workflowOf());
    const finished = await removeAll();
    expect(finished.snapshot).toMatchObject({
      status: "succeeded",
      steps: [
        ...REPOS.map((repo) => ({ desk: "work2", repo, status: "done", message: "已删除" })),
        { desk: "work2", status: "skipped", message: expect.stringMatching(/^工作区目录中还有其他内容，已保留：\.workflow。/) },
      ],
    });
    expect(finished.snapshot.steps).toHaveLength(4);
    expect(await readTree(workflowOf())).toEqual(before);
    expect(existsSync(repoPath("frontend"))).toBe(false);
    expect(await quarantined()).toEqual([]);
    expect(harness.maestroCalls()).toEqual([]);
  });

  // ---- N-03 子仓的 .workflow ----

  it("N-03 子仓的 .workflow 整个被忽略：没有勾选时返回 needsConfirm 且不移动，勾选后逐字节移入隔离区", async () => {
    await useMaestro();
    await seedRepo();
    const before = await readTree(repoPath("frontend", ".workflow"));
    const checked = await remove();
    expect(checked.ignoredDirs).toEqual([{ path: "frontend/.workflow", sizeBytes: expect.any(Number), isCache: false, isMoved: true }]);
    await expectRefused({ ...confirming(checked), confirmedIgnoredDirs: [] }, { needsConfirm: ["ignored_files"] });
    expect(await readTree(repoPath("frontend", ".workflow"))).toEqual(before);
    expect(await quarantined()).toEqual([]);

    const finished = await removeAll();
    await expectRemoved(finished);
    const [stowed] = await quarantineOf("work2-frontend");
    expect(await readTree(path.join(stowed, ".workflow"))).toEqual(before);
    expect(await sessionsIn(stowed)).toEqual(["s-repo"]);
    expect(stepOf(finished, "frontend")).toMatchObject({ status: "done", message: `已删除，.workflow 已移到待清理目录：${stowed}` });
    expect(stepOf(finished, "backend")).toMatchObject({ status: "done", message: "已删除" });
    await rebuild();
  });

  it("N-03 只忽略了 .workflow/sessions/：sessions 移到隔离目录的相同位置并能列出原 Session，被跟踪的文件不移动", async () => {
    await useMaestro();
    const sha = await commit("frontend", ".workflow/specs/a.md");
    await seedRepo("frontend", ".workflow/sessions/");
    const before = await readTree(repoPath("frontend", ".workflow", "sessions"));
    expect((await remove()).ignoredDirs.map(({ path: dir }) => dir)).toEqual(["frontend/.workflow/sessions"]);
    await expectRemoved(await removeAll());
    const [stowed] = await quarantineOf("work2-frontend");
    expect(await readdir(path.join(stowed, ".workflow"))).toEqual(["sessions"]);
    expect(await readTree(path.join(stowed, ".workflow", "sessions"))).toEqual(before);
    expect(await sessionsIn(stowed)).toEqual(["s-repo"]);
    expect(await git(harness.fixture.mainRepo("frontend"), "show", `${sha}:.workflow/specs/a.md`)).toBe(".workflow/specs/a.md");
  });

  it("N-03 忽略 .workflow/* 而第二个目录改名失败：不移除该仓并写明已移走的位置，排除原因后继续拆除，两个目录都在隔离区", async () => {
    await useMaestro();
    await seedRepo("frontend", ".workflow/*");
    await writeFiles({ [repoPath("frontend", ".workflow", "knowhow", "k.md")]: "条目" });
    const [knowhow, sessions] = await Promise.all(["knowhow", "sessions"].map((name) => readTree(repoPath("frontend", ".workflow", name))));
    faults.rename = (source) => source === repoPath("frontend", ".workflow", "sessions");
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed" }, holder: null, state: "removing" });
    expect(removedRepos()).toEqual(["backend"]);
    const [first] = await quarantineOf("work2-frontend");
    const { status, message = "" } = stepOf(finished, "frontend") ?? {};
    expect(status).toBe("failed");
    expect(message).toMatch(/^\.workflow 未移到待清理目录，未删除该仓库：.*EXDEV/);
    expect(message.endsWith(`；已移走的在 ${first}`)).toBe(true);
    expect(await readTree(repoPath("frontend", ".workflow", "sessions"))).toEqual(sessions);
    expect(await registeredRepos()).toEqual(["frontend", "middleware"]);

    faults.rename = undefined;
    await expectRemoved(await removeAll());
    const [, second] = await quarantineOf("work2-frontend", 2);
    expect(await readTree(path.join(first, ".workflow"))).toEqual({ "knowhow/k.md": knowhow["k.md"] });
    expect(await readTree(path.join(second, ".workflow", "sessions"))).toEqual(sessions);
    expect(await sessionsIn(second)).toEqual(["s-repo"]);
  });

  it("N-03 子仓的 .workflow 改名失败：没有执行 git worktree remove，没有留下空的隔离目录，排除原因后继续拆除完成", async () => {
    await useMaestro();
    await seedRepo();
    const before = await readTree(repoPath("frontend", ".workflow"));
    faults.rename = (source) => source === repoPath("frontend", ".workflow");
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed" }, holder: null, state: "removing" });
    expect(removedRepos()).toEqual(["backend"]);
    expect(stepOf(finished, "frontend")).toMatchObject({ status: "failed", message: expect.stringMatching(/^\.workflow 未移到待清理目录，未删除该仓库：.*然后重试$/) });
    expect(deskMessages(finished).at(-1)).toMatch(/^已删除：backend；未删除：frontend、middleware。只能继续删除/);
    expect(await readTree(repoPath("frontend", ".workflow"))).toEqual(before);
    expect(existsSync(workflowOf())).toBe(true);
    expect(await quarantined()).toEqual([]);

    faults.rename = undefined;
    await expectRemoved(await removeAll());
    const [stowed] = await quarantineOf("work2-frontend");
    expect(await readTree(path.join(stowed, ".workflow"))).toEqual(before);
  });

  it("N-03 子仓的 .workflow 移走之后第 2 个仓移除失败：说明中有新位置，继续拆除时没有它也能完成，不重复移动", async () => {
    await useMaestro();
    await seedRepo();
    onNth(["worktree", "remove"], 2, () => "fail");
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "failed" }, holder: null, state: "removing" });
    const stowed = await quarantineOf("work2-frontend");
    expect(stepOf(finished, "frontend")).toMatchObject({ status: "failed", message: `模拟失败；.workflow 已移到待清理目录：${stowed[0]}` });
    expect(existsSync(workflowOf())).toBe(true); // 书桌自己的要等全部子仓移除之后

    const again = await removeAll();
    await expectRemoved(again);
    expect(stepOf(again, "frontend")).toMatchObject({ status: "done", message: "已删除" });
    expect(await quarantineOf("work2-frontend")).toEqual(stowed);
    await quarantineOf("work2");
  });

  it.each<[string, () => Promise<unknown>]>([
    ["是 symlink", async () => {
      await ignoreInRepo("frontend", ".workflow");
      await symlink(path.join(harness.fixture.mainDesk, ".workflow"), repoPath("frontend", ".workflow"));
    }],
    ["全部被跟踪", () => commit("frontend", ".workflow/specs/a.md")],
  ])("N-03 子仓的 .workflow %s时不移动，也不停止搜索进程", async (_title, create) => {
    await useMaestro();
    await writeFile(path.join(harness.fixture.mainDesk, ".workflow", "search-daemon.json"), "{}");
    await create();
    const finished = await removeAll();
    await expectRemoved(finished);
    expect(stepOf(finished, "frontend")).toMatchObject({ message: "已删除" });
    await quarantineOf("work2-frontend", 0);
    expect(await stopCalls()).toEqual([]);
    expect(existsSync(path.join(harness.fixture.mainDesk, ".workflow", "search-daemon.json"))).toBe(true);
  });

  it("N-03 名称在缓存名单中的目录照旧直接删除，不移动", async () => {
    await useMaestro();
    await setPool((pool) => void pool.cacheDirNames.push("cache"));
    await seedRepo("frontend", ".workflow/*");
    await writeFiles({ [repoPath("frontend", ".workflow", "cache", "a")]: "a" });
    await expectRemoved(await removeAll());
    const [stowed] = await quarantineOf("work2-frontend");
    expect(await readdir(path.join(stowed, ".workflow"))).toEqual(["sessions"]);
  });

  it("N-03 确认过、job 开头不在清单中的 .workflow 在移除之前又出现：不移除该仓，内容仍在，重新拆除后移入隔离区", async () => {
    await useMaestro();
    await seedRepo("backend");
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    const before = await readTree(repoPath("backend", ".workflow"));
    afterArchive(() => rename(repoPath("backend", ".workflow"), awayPath("backend-workflow")));
    onNth(["update-ref"], 3, () => rename(awayPath("backend-workflow"), repoPath("backend", ".workflow")));
    const finished = await removeAll();
    await expectUntouched(finished);
    expect(finished.snapshot.needsConfirm).toEqual(["ignored_files"]);
    expect(stepOf(finished, "backend")).toMatchObject({ status: "failed", message: "删除前又出现已不在清单中的目录：backend/.workflow" });
    expect(await readTree(repoPath("backend", ".workflow"))).toEqual(before);
    await expectRemoved(await removeAll());
    const [stowed] = await quarantineOf("work2-backend");
    expect(await readTree(path.join(stowed, ".workflow"))).toEqual(before);
  });

  it("N-03 job 开头列出的 .workflow 在移除之前被用户移走：没有要保管的内容，照常完成", async () => {
    await useMaestro();
    await seedRepo("backend");
    onNth(["update-ref"], 3, () => rename(repoPath("backend", ".workflow"), awayPath("backend-workflow")));
    const finished = await removeAll();
    await expectRemoved(finished);
    expect(stepOf(finished, "backend")).toMatchObject({ status: "done", message: "已删除" });
    await quarantineOf("work2-backend", 0);
  });

  // ---- N-03 确认时说是移走，执行时设置已变化 ----

  /** 新客户端的确认：另外带上预检写明会移走的目录。 */
  const confirmingMoved = (output: RemoveOutput) => ({
    ...confirming(output),
    confirmedMovedDirs: output.ignoredDirs.filter(({ isMoved }) => isMoved).map(({ path: dir }) => dir),
  }) satisfies Partial<RemoveInput>;
  const addCacheName = (name: string): Promise<void> => setPool((pool) => void pool.cacheDirNames.push(name));

  it.each<[string, { pattern: string; dir: string; change: () => Promise<void> }]>([
    ["引擎改为 none", { pattern: ".workflow/", dir: ".workflow", change: () => setEngine("none") }],
    [".workflow 加入缓存名单", { pattern: ".workflow/", dir: ".workflow", change: () => addCacheName(".workflow") }],
    ["sessions 加入缓存名单", { pattern: ".workflow/*", dir: ".workflow/sessions", change: () => addCacheName("sessions") }],
  ])("N-03 确认移走之后%s：返回 needsConfirm 与新的清单，目录仍在；按新的清单重新确认后才删除", async (_title, { pattern, dir, change }) => {
    await useMaestro();
    await seedRepo("frontend", pattern);
    const checked = await remove();
    expect(checked).toMatchObject({ movesWorkflow: true, ignoredDirs: [{ path: `frontend/${dir}`, isMoved: true }] });
    const before = await readTree(repoPath("frontend", dir));
    await change();
    const refused = await expectRefused(confirmingMoved(checked), { needsConfirm: ["ignored_files"] });
    expect(refused.ignoredDirs.map(({ path: listed, isMoved }) => [listed, isMoved])).toEqual([[`frontend/${dir}`, undefined]]);
    expect(await readTree(repoPath("frontend", dir))).toEqual(before);
    expect(desk()?.state).toBe("ready");

    const output = await remove(confirmingMoved(await remove()));
    expect((await finish(output.jobId ?? "")).snapshot.status).toBe("succeeded");
    expect(await registeredRepos()).toEqual([]);
    await quarantineOf("work2-frontend", 0);
  });

  const SETTINGS: Array<[string, () => Promise<void>]> = [["引擎为 none", () => setEngine("none")], [".workflow 在缓存名单中", () => addCacheName(".workflow")]];
  /** 末尾为中止时已写的 rescue ref 条数：开头就中止的还没有写。 */
  const MOMENTS: Array<[string, (inject: () => Promise<unknown>) => void, number]> = [
    ["job 开头", afterArchive, 0], ["删除该仓库之前的复查时", (inject) => onNth(["update-ref"], 3, inject), REPOS.length],
  ];
  it.each(SETTINGS.flatMap(([setting, change]) => MOMENTS.map(([moment, during, saved]) => ({ setting, change, moment, during, saved }))))(
    "N-03 $setting，确认过移走的 .workflow 到$moment才出现：没有移除任何仓，目录仍在，state 恢复为 ready",
    async ({ change, during, saved }) => {
      await useMaestro();
      await seedRepo("backend");
      harness.paseo.addWorkspace(harness.deskPath("work2"));
      const before = await readTree(repoPath("backend", ".workflow"));
      const input = confirmingMoved(await remove());
      await change();
      await rename(repoPath("backend", ".workflow"), awayPath("backend-workflow"));
      during(() => rename(awayPath("backend-workflow"), repoPath("backend", ".workflow")));
      const finished = await finish((await remove(input)).jobId ?? "");
      await expectUntouched(finished);
      expect(finished.snapshot.needsConfirm).toEqual(["ignored_files"]);
      expect(callsOf("update-ref")).toHaveLength(saved);
      const messages = finished.snapshot.steps.map(({ message = "" }) => message);
      expect(messages).toContainEqual(expect.stringContaining("：backend/.workflow（确认时会移到待清理目录，现在会直接删除）"));
      expect(await readTree(repoPath("backend", ".workflow"))).toEqual(before);
    },
  );

  it("N-03 旧客户端不传 confirmedMovedDirs 时不核对，按当前设置执行", async () => {
    await useMaestro();
    await seedRepo();
    const input = confirming(await remove());
    await addCacheName(".workflow");
    await expectRemoved(await finish((await remove(input)).jobId ?? ""));
    await quarantineOf("work2-frontend", 0);
  });

  it("N-03 确认删除之后引擎改为 maestro：照常移入隔离区", async () => {
    await useMaestro();
    await seedRepo();
    await setEngine("none");
    const before = await readTree(repoPath("frontend", ".workflow"));
    const checked = await remove();
    expect(checked).not.toHaveProperty("movesWorkflow");
    expect(checked.ignoredDirs[0]).not.toHaveProperty("isMoved");
    await setEngine("maestro");
    await expectRemoved(await finish((await remove(confirmingMoved(checked))).jobId ?? ""));
    const [stowed] = await quarantineOf("work2-frontend");
    expect(await readTree(path.join(stowed, ".workflow"))).toEqual(before);
  });

  it("N-03 job 启动之后才改设置：仍按启动时的设置移入隔离区", async () => {
    await useMaestro();
    await seedRepo();
    const input = confirmingMoved(await remove());
    onNth(["update-ref"], 1, async () => {
      await setEngine("none");
      await addCacheName(".workflow");
    });
    await expectRemoved(await finish((await remove(input)).jobId ?? ""));
    await quarantineOf("work2-frontend");
    await quarantineOf("work2");
  });

  // ---- N-05 收集 ----

  it("N-05 根目录与子仓各有 1 条待审：检查之前已收进主书桌的待审区，只有一条不带 repo 的 done", async () => {
    await useMaestro();
    await seedRepo();
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    let atInspect: string[] | undefined;
    afterArchive(async () => {
      atInspect = await inboxTitles();
    });
    const finished = await removeAll();
    await expectRemoved(finished);
    expect(atInspect).toEqual(["根目录", "仓库"]);
    expect(await inboxTitles()).toEqual(["根目录", "仓库"]);
    expect(finished.snapshot.steps.filter(({ repo, message }) => repo === undefined && message?.includes("条知识"))).toEqual([collected(2)]);
  });

  it("N-05 收集期间子仓出现新提交时仍返回 head_changed，没有移除任何仓，.workflow 不动", async () => {
    await useMaestro();
    await seedRepo();
    const before = [await readTree(workflowOf()), await readTree(repoPath("frontend", ".workflow"))];
    const jobInput = confirming(await remove());
    await fake.before("knowledge review", { cwd: repoPath("frontend"), args: ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "late"] });
    const finished = await finish((await remove(jobInput)).jobId ?? "");
    await expectUntouched(finished);
    expect(finished.snapshot.blockedReason).toBe("head_changed");
    expect(callsOf("update-ref")).toEqual([]);
    expect([await readTree(workflowOf()), await readTree(repoPath("frontend", ".workflow"))]).toEqual(before);
    expect(await quarantined()).toEqual([]);
  });

  it.each<[string, Parameters<typeof createHarness>[0], () => Promise<void>, string]>([
    ["不存在", { maestroPath: "/nonexistent/maestro" }, async () => undefined, "找不到 maestro"],
    ["挂起", { maestroTimeoutMs: 1_000 }, () => fake.fail("session list", "hang"), "超时"],
    ["退出码为 1", {}, () => fake.fail("knowledge review", "exit1"), "模拟失败"],
  ])("N-05 maestro %s时照常拆除成功，收集只记为 skipped，没有收完的经验在隔离区", async (_title, options, breakMaestro, reason) => {
    await useMaestro(options);
    await seedRepo();
    await breakMaestro();
    const finished = await removeAll();
    await expectRemoved(finished);
    expect(finished.snapshot.steps.find(({ repo }) => repo === undefined)).toEqual({
      desk: "work2", status: "skipped", message: expect.stringMatching(new RegExp(`^知识未收集完：.*${reason}`, "s")),
    });
    expect(deskMessages(finished)[0]).toContain("之后可用「收集知识」补充收集，但仓库中被 Git 跟踪或单独忽略的文件不会移到待清理目录，无法补充收集");
    for (const [owner, session] of [["work2", "s-root"], ["work2-frontend", "s-repo"]]) {
      const [stowed] = await quarantineOf(owner);
      expect(existsSync(path.join(stowed, ".workflow", "sessions", session, "knowledge-delta.json"))).toBe(true);
    }
  });

  it("N-05 移走 .workflow 时手动收集正在读该书桌：拆除照常完成，之后从隔离区补收", async () => {
    await useMaestro();
    // 自动收集读过之后才暂存的一条，只能靠手动收集
    const late = (): Promise<string> => seedCandidate(harness.deskPath("work2"), "s-late", { title: "后来的" });
    const { maestro } = harness.deps;
    let resume = (): void => undefined;
    const resumed = new Promise<void>((resolve) => (resume = resolve));
    let isManual = false;
    let isReading = false;
    harness.deps.maestro = {
      ...maestro,
      async run(args, options) {
        if (isManual && !isReading && options.cwd === harness.deskPath("work2")) {
          isReading = true;
          await resumed;
        }
        return maestro.run(args, options);
      },
    };
    let manual: Promise<JobSnapshot> | undefined;
    onNth(["update-ref"], 1, async () => {
      await late();
      isManual = true;
      const { jobId } = await harness.call(knowledgeCollectRpc, { poolId: poolId() });
      manual = harness.waitJob(jobId ?? "");
      await vi.waitFor(() => expect(isReading).toBe(true));
    });
    await expectRemoved(await removeAll());
    resume();
    expect((await manual)?.steps).toContainEqual({ desk: "work2", status: "failed", message: expect.stringContaining("目录不存在") });
    expect(await inboxTitles()).toEqual(["根目录"]);
    const { jobId } = await harness.call(knowledgeCollectRpc, { poolId: poolId() });
    expect(await harness.waitJob(jobId ?? "")).toMatchObject({ status: "succeeded" });
    expect(await inboxTitles()).toEqual(["根目录", "后来的"]);
  });

  // ---- 旧版的任务文件 ----

  const LEGACY = [BOARD_FILE, SLOT_FILE];
  const legacyText = (): string => seal(`polydesk-sha256:${"0".repeat(64)}\n${poolId()}\n正文\n`);
  /** 1.7.0 留下的：两个没有改动过的文件，registry 中有该书桌进行中的任务。 */
  async function seedLegacy(directory = harness.deskPath("work2")): Promise<void> {
    await writeFiles(Object.fromEntries(LEGACY.map((name) => [path.join(directory, name), legacyText()])));
    await setPool((pool) => void Object.assign(pool, { tasks: [{ id: "T-01", title: "网关限流", status: "in_progress", assignedDesk: "work2" }] }));
  }

  it("没有改动过的旧任务文件随书桌一起删除，同一编号可以重新建桌", async () => {
    await useMaestro();
    await seedLegacy();
    await expectRemoved(await removeAll());
    await rebuild();
  });

  it("手改过的旧任务文件与另存的副本保留，并列在剩余内容中；没有改动过的照常删除", async () => {
    await useMaestro();
    await seedLegacy();
    const [board, slot] = LEGACY.map((name) => path.join(harness.deskPath("work2"), name));
    const edited = path.join(harness.deskPath("work2"), "POLYDESK_BOARD.edited-20260101T000000000Z.md");
    await writeFiles({ [board]: "手写的内容\n", [edited]: "以前的手动修改\n" });
    const finished = await removeAll();
    expect(finished).toMatchObject({ snapshot: { status: "succeeded" }, state: undefined });
    expect(deskMessages(finished)).toContainEqual(expect.stringMatching(/^工作区目录中还有其他内容，已保留：POLYDESK_BOARD\.edited-20260101T000000000Z\.md、POLYDESK_BOARD\.md。/));
    expect(await readFile(board, "utf8")).toBe("手写的内容\n");
    expect(await readFile(edited, "utf8")).toBe("以前的手动修改\n");
    expect(existsSync(slot)).toBe(false);
  });

  it("书桌目录是 symlink 时，不动指向处的旧任务文件", async () => {
    await useMaestro();
    for (const repo of REPOS) await git(harness.fixture.mainRepo(repo), "worktree", "remove", repoPath(repo));
    await rename(harness.deskPath("work2"), awayPath("work2"));
    await symlink(awayPath("work2"), harness.deskPath("work2"));
    await seedLegacy(awayPath("work2"));
    expect(await removeAll()).toMatchObject({ snapshot: { status: "succeeded" }, state: undefined });
    for (const name of LEGACY) expect(await readFile(path.join(awayPath("work2"), name), "utf8")).toBe(legacyText());
  });

  it("删除书桌记录失败时 state 仍为 removing；继续拆除后完成", async () => {
    await useMaestro();
    harness.failRegistryWrite(2);
    expect(await removeAll()).toMatchObject({ snapshot: { status: "failed" }, state: "removing" });
    await expectRemoved(await removeAll());
  });

  it.each<[string, () => Promise<unknown> | void]>([
    ["备份失败", async () => {
      await writeFile(repoPath("frontend", ".env.local"), "mine");
      const fixed = new Date("2026-12-24T01:02:03.004Z");
      harness.deps.now = () => fixed;
      await mkdir(path.join(harness.dataDir, "backups", poolId(), "work2", utcStamp(fixed)), { recursive: true });
    }],
    ["rescue ref 写入失败", () => onNth(["update-ref"], 2, () => "fail")],
    ["复查发现新提交", () => afterArchive(() => commit("backend", "late.txt"))],
  ])("%s而中止之后，.workflow、旧任务文件与旧的 tasks 都不变", async (_title, breakRemoval) => {
    await useMaestro();
    await seedRepo();
    await seedLegacy();
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    const readState = async () => ({
      trees: await Promise.all([workflowOf(), repoPath("frontend", ".workflow")].map(readTree)),
      legacy: await Promise.all(LEGACY.map((name) => readFile(path.join(harness.deskPath("work2"), name), "utf8"))),
      tasks: (JSON.parse(await registryText()) as { pools: Array<{ tasks: unknown }> }).pools[0].tasks,
    });
    const before = await readState();
    await breakRemoval();
    await expectUntouched(await removeAll());
    expect(await readState()).toEqual(before);
    expect(await quarantined()).toEqual([]);
  });

  it.each<[string, (inject: () => Promise<unknown>) => void]>([
    ["中止", (inject) => onNth(["update-ref"], 1, async () => {
      await inject();
      return "fail";
    })],
    ["抛错", (inject) => {
      afterArchive(async () => {
        await inject();
        onBackupStart(() => {
          throw new Error("模拟抛错");
        });
      });
    }],
  ])("%s之后恢复原来的状态", async (_title, breakRemoval) => {
    await useMaestro();
    harness.paseo.addWorkspace(harness.deskPath("work2"));
    let isRemoving = false;
    const jobInput = confirming(await remove());
    breakRemoval(async () => {
      isRemoving = desk()?.state === "removing";
    });
    await expectUntouched(await finish((await remove(jobInput)).jobId ?? ""));
    expect(isRemoving).toBe(true);
  });
});
