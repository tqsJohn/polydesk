import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expandPoolRpc, type JobSnapshot, type JobStep, listPoolsRpc, registerPoolRpc, unregisterPoolRpc } from "../../shared/rpc";
import { createFakeMaestro, type FakeMaestro } from "../../test/support/fake-maestro";
import { createHarness, type Harness } from "../../test/support/harness";
import { deskKey } from "../locks";
import type { DeskRecord, WorktreeEntry } from "../types";

const REPOS = ["backend", "frontend", "middleware"];
const TRUNK = "refs/remotes/origin/main";

let harness: Harness;

beforeEach(async () => {
  harness = await createHarness();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await harness.cleanup();
});

type Options = Partial<RpcInput<typeof expandPoolRpc>>;
const savedPool = () => harness.deps.registry.read().pools[0];
const savedDesks = (): DeskRecord[] => savedPool().desks;
const savedDesk = (name: string): DeskRecord | undefined => savedDesks().find((desk) => desk.name === name);
const registryText = (): Promise<string> => readFile(path.join(harness.dataDir, "registry.json"), "utf8");
const call = (startIndex: number, endIndex: number, options: Options = {}): Promise<RpcOutput<typeof expandPoolRpc>> =>
  harness.call(expandPoolRpc, { poolId: savedPool().id, startIndex, endIndex, ...options });
async function run(startIndex: number, endIndex: number, options?: Options): Promise<JobSnapshot> {
  const output = await call(startIndex, endIndex, options);
  if (!output.jobId) throw new Error(`没有启动 job：${JSON.stringify(output)}`);
  return harness.waitJob(output.jobId);
}

const repoStep = ({ steps }: JobSnapshot, desk: string, repo: string): JobStep | undefined => steps.find((step) => step.desk === desk && step.repo === repo);
const deskSteps = ({ steps }: JobSnapshot, desk: string): JobStep[] => steps.filter((step) => step.desk === desk && step.repo === undefined);
const health = async (): Promise<Record<string, string>> => {
  const { pools } = await harness.call(listPoolsRpc, {});
  return Object.fromEntries(pools[0].desks.map((desk) => [desk.name, desk.health]));
};

const isWorktree = (action: string) => (args: readonly string[]): boolean => args[0] === "worktree" && args[1] === action;
/** 从 since 起执行过的 worktree 改动，按顺序。 */
const worktreeCalls = (repo: string, since = 0): string[] =>
  harness.gitCalls().slice(since)
    .filter(({ args, cwd }) => args[0] === "worktree" && args[1] !== "list" && cwd === harness.fixture.mainRepo(repo))
    .map(({ args }) => args[1]);
async function entries(repo: string): Promise<WorktreeEntry[]> {
  const listed = await harness.deps.repo.listWorktrees(harness.fixture.mainRepo(repo));
  if (!listed.ok) throw new Error(listed.message);
  return listed.value;
}
async function expectSingleEntries(repo: string, ...desks: string[]): Promise<void> {
  const paths = (await entries(repo)).map((entry) => entry.path);
  expect([...paths].sort()).toEqual([harness.fixture.mainRepo(repo), ...desks.map((desk) => harness.deskPath(`${desk}/${repo}`))].sort());
}
const rescued = (repo: string, desk = "work2"): Promise<string> =>
  harness.fixture.git(harness.fixture.mainRepo(repo), "for-each-ref", "--format=%(objectname)", `refs/polydesk/rescue/${desk}/`);

/** 在主书桌中加一个子仓；带远端时主干可以探测到。 */
async function addRepo(name: string, options: { remote: boolean }): Promise<void> {
  const { fixture } = harness;
  const target = fixture.mainRepo(name);
  await mkdir(target);
  await fixture.git(target, "init", "--quiet", "-b", "main");
  await fixture.commit(target, "README.md", `# ${name}\n`);
  if (!options.remote) return;
  await mkdir(fixture.bare(name), { recursive: true });
  await fixture.git(fixture.bare(name), "init", "--quiet", "--bare", "-b", "main");
  await fixture.git(target, "remote", "add", "origin", fixture.bare(name));
  await fixture.git(target, "push", "--quiet", "-u", "origin", "main");
}

describe("入口检查", () => {
  it("书桌池不存在或编号颠倒时抛出带说明的错误", async () => {
    await harness.registerPool();
    await expect(call(2, 2, { poolId: "pool-none" })).rejects.toThrow("项目不存在，可能已被删除，请刷新页面");
    await expect(call(5, 4)).rejects.toThrow("结束编号不能小于起始编号");
    expect(savedDesks()).toHaveLength(1);
  });

  it("R244 单次最多 100 张：101 张被拒绝，没有执行 git，也没有建桌", async () => {
    await harness.registerPool();
    const calls = harness.gitCalls().length;
    await expect(call(11, 111)).rejects.toThrow("单次最多 100 个工作区");
    expect(harness.gitCalls()).toHaveLength(calls);
    expect(savedDesks()).toHaveLength(1);
    // 刚好 100 张不受限：继续到下一项检查才返回
    await rm(path.join(harness.fixture.rootDir, ".polydesk-owner.json"));
    await expect(call(11, 110)).resolves.toEqual({ blockedReason: "not_owner" });
  });

  it("归属标记缺失时返回 not_owner，不重建标记，不建桌", async () => {
    await harness.registerPool();
    const owner = path.join(harness.fixture.rootDir, ".polydesk-owner.json");
    await rm(owner);
    await expect(call(2, 2)).resolves.toEqual({ blockedReason: "not_owner" });
    expect(existsSync(owner)).toBe(false);
    expect(existsSync(harness.deskPath("work2"))).toBe(false);
  });

  it("registry 不可读时返回 registry_error", async () => {
    const { id } = await harness.registerPool();
    await writeFile(path.join(harness.dataDir, "registry.json"), "{");
    await harness.restart();
    await expect(harness.call(expandPoolRpc, { poolId: id, startIndex: 2, endIndex: 2 })).resolves.toEqual({ blockedReason: "registry_error" });
  });
});

describe("建桌与扩容", () => {
  it("T460 建 work2..3、扩容 4..5、新增第 4 个子仓后重跑 2..5 只补挂新仓", async () => {
    await harness.registerPool();
    await expect(run(2, 3)).resolves.toMatchObject({ kind: "expand", status: "succeeded" });
    await expect(run(4, 5)).resolves.toMatchObject({ status: "succeeded" });
    expect(savedDesks().map(({ index, name, state }) => [index, name, state])).toEqual([1, 2, 3, 4, 5].map((index) => [index, `work${index}`, "ready"]));

    await addRepo("extra", { remote: true });
    const since = harness.gitCalls().length;
    const snapshot = await run(2, 5);
    expect(snapshot.status).toBe("succeeded");
    expect(savedPool().repos.map(({ name }) => name)).toEqual([...REPOS, "extra"]);
    expect(savedPool().repos.at(-1)).toEqual({ name: "extra", defaultRef: TRUNK });
    for (const repo of REPOS) expect(worktreeCalls(repo, since)).toEqual([]);
    expect(worktreeCalls("extra", since)).toEqual(["add", "add", "add", "add"]);
    await expectSingleEntries("extra", "work2", "work3", "work4", "work5");
    for (const desk of ["work2", "work5"]) {
      for (const repo of [...REPOS, "extra"]) expect(repoStep(snapshot, desk, repo)).toEqual({ desk, repo, status: "done", message: "已创建" });
    }
    await expect(health()).resolves.toEqual({ work1: "ok", work2: "ok", work3: "ok", work4: "ok", work5: "ok" });
  });

  it("每个主仓只 fetch 一次，建出的子仓停在主干的最新提交上且为 detached", async () => {
    await harness.registerPool();
    const latest = await harness.fixture.commitRemote("frontend");
    await run(2, 4);
    expect(harness.gitCalls().filter(({ args }) => args[0] === "fetch").map(({ cwd }) => path.basename(cwd)).sort()).toEqual(REPOS);
    const mounted = (await entries("frontend")).filter(({ path: target }) => target !== harness.fixture.mainRepo("frontend"));
    expect(mounted.map(({ head, branch }) => [head, branch])).toEqual([[latest, null], [latest, null], [latest, null]]);
  });

  it("T460 全部已挂载时 state 保持 ready 且不重复建桌", async () => {
    await harness.registerPool();
    await run(2, 2);
    const before = await registryText();
    const since = harness.gitCalls().length;
    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
    await expect(registryText()).resolves.toBe(before);
    for (const repo of REPOS) expect(worktreeCalls(repo, since)).toEqual([]);
  });

  it("T460 removing 的书桌 skipped 并说明原因", async () => {
    await harness.registerPool();
    await harness.seedDesk("work2", "removing");
    await rm(harness.deskPath("work2/frontend"), { recursive: true });
    const before = await registryText();
    const since = harness.gitCalls().length;
    const { steps } = await run(2, 2);
    expect(steps).toEqual([{ desk: "work2", status: "skipped", message: "删除未完成，请继续删除" }]);
    await expect(registryText()).resolves.toBe(before);
    expect(harness.gitCalls().slice(since).some(({ args }) => args[0] === "fetch")).toBe(false);
    expect(harness.deps.deskLocks.holder(deskKey(savedPool().id, "work2"))).toBeNull();
  });

  it("T460 新仓探测不到主干返回 needsDefaultRef 且没有 job、registry 不变", async () => {
    await harness.registerPool();
    await addRepo("localonly", { remote: false });
    await addRepo("extra", { remote: true });
    const before = await registryText();
    await expect(call(2, 2)).resolves.toEqual({ needsDefaultRef: ["localonly"] });
    await expect(registryText()).resolves.toBe(before);
    expect(existsSync(harness.deskPath("work2"))).toBe(false);
    expect(harness.deps.deskLocks.holder(deskKey(savedPool().id, "work2"))).toBeNull();

    const repos = [{ name: "localonly", defaultRef: "refs/heads/main" }];
    await harness.call(registerPoolRpc, { name: "测试系统", rootDir: harness.fixture.rootDir, repos });
    const snapshot = await run(2, 2);
    expect(snapshot.status).toBe("succeeded");
    expect(repoStep(snapshot, "work2", "localonly")).toMatchObject({ status: "done", message: "已创建" });
    expect(repoStep(snapshot, "work2", "extra")).toMatchObject({ status: "done" });
  });

  it("新子仓含 submodule 时提示不支持拆除；不能作为子仓的目录写明原因", async () => {
    await harness.registerPool();
    await addRepo("extra", { remote: true });
    const extra = harness.fixture.mainRepo("extra");
    await harness.fixture.git(extra, "submodule", "--quiet", "add", harness.fixture.bare("backend"), "sub");
    await mkdir(path.join(harness.fixture.mainDesk, "broken"));
    await writeFile(path.join(harness.fixture.mainDesk, "broken", ".git"), "gitdir: missing\n");
    const snapshot = await run(2, 3);
    expect(snapshot.status).toBe("succeeded");
    expect(deskSteps(snapshot, "work2")).toEqual(expect.arrayContaining([
      { desk: "work2", status: "skipped", message: expect.stringContaining("broken 未纳入") },
      { desk: "work2", status: "done", message: "仓库 extra 含 submodule：可正常使用，但含 submodule 的工作区不支持删除" },
    ]));
    expect(deskSteps(snapshot, "work3").some(({ message }) => message?.includes("submodule") || message?.includes("broken"))).toBe(false);
  });

  it("T460 新增目录是已有子仓的 linked worktree 时不补挂，写明原因", async () => {
    const pool = await harness.registerPool();
    const { git, mainDesk, mainRepo } = harness.fixture;
    await git(mainRepo("frontend"), "worktree", "add", "--quiet", "-b", "next", path.join(mainDesk, "a-next"));
    const snapshot = await run(2, 2);
    expect(snapshot.status).toBe("succeeded");
    expect(deskSteps(snapshot, "work2")).toContainEqual({
      desk: "work2", status: "skipped", message: expect.stringMatching(/^a-next 未纳入：它与 frontend 共用同一个 Git 仓库/),
    });
    expect(savedPool().repos).toEqual(pool.repos);
    expect(existsSync(harness.deskPath("work2/a-next"))).toBe(false);
  });

  it("T460 目录已存在但非插件创建返回 dir_exists", async () => {
    await harness.registerPool();
    await mkdir(harness.deskPath("work2"));
    await writeFile(harness.deskPath("work2/notes.txt"), "用户的文件\n");
    await writeFile(harness.deskPath("work3"), "同名文件\n");
    await symlink(path.join(harness.fixture.root, "nowhere"), harness.deskPath("work4"));
    const before = await registryText();
    const snapshot = await run(2, 4);
    expect(snapshot.status).toBe("failed");
    for (const desk of ["work2", "work3", "work4"]) {
      expect(deskSteps(snapshot, desk)).toEqual([{ desk, status: "failed", blockedReason: "dir_exists", message: expect.stringContaining(harness.deskPath(desk)) }]);
      expect(repoStep(snapshot, desk, "frontend")).toMatchObject({ status: "skipped" });
    }
    await expect(registryText()).resolves.toBe(before);
    await expect(readdir(harness.deskPath("work2"))).resolves.toEqual(["notes.txt"]);
  });

  it("T460 fetch 期间出现同名目录时同样返回 dir_exists，其他书桌照常建好", async () => {
    await harness.registerPool();
    harness.onGit((args) => args[0] === "fetch", async () => void (await mkdir(harness.deskPath("work2"), { recursive: true })));
    const snapshot = await run(2, 3);
    expect(deskSteps(snapshot, "work2")).toEqual([expect.objectContaining({ status: "failed", blockedReason: "dir_exists" })]);
    await expect(readdir(harness.deskPath("work2"))).resolves.toEqual([]);
    expect(savedDesks().map(({ name, state }) => [name, state])).toEqual([["work1", "ready"], ["work3", "ready"]]);
  });

  it("T460 一个仓挂载失败不影响其他仓，书桌保持 creating，重跑后完成", async () => {
    await harness.registerPool();
    let failures = 1;
    harness.onGit((args) => isWorktree("add")(args) && args.some((arg) => arg.endsWith("work2/frontend")), async () => ((failures -= 1) >= 0 ? "fail" : undefined));
    const snapshot = await run(2, 3);
    expect(snapshot.status).toBe("failed");
    expect(repoStep(snapshot, "work2", "frontend")).toMatchObject({ status: "failed", message: "模拟失败" });
    expect(repoStep(snapshot, "work2", "backend")).toMatchObject({ status: "done" });
    expect(savedDesks().map(({ name, state }) => [name, state])).toEqual([["work1", "ready"], ["work2", "creating"], ["work3", "ready"]]);
    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
    expect(savedDesk("work2")?.state).toBe("ready");
  });

  it("续做时保留书桌记录中的 Workspace、新建分支起点与待恢复目录", async () => {
    await harness.registerPool();
    await harness.seedDesk("work2");
    const kept = { paseoWorkspaceId: "ws-1", startTask: { branch: "feat/a", starts: [{ repo: "backend", sha: "a".repeat(40) }] }, archivedDirs: ["/x"] };
    await harness.deps.registry.mutate((draft) => void Object.assign(draft.pools[0].desks[1], kept));
    await rm(harness.deskPath("work2/frontend"), { recursive: true });
    await run(2, 2);
    expect(savedDesk("work2")).toEqual({ index: 2, name: "work2", state: "ready", ...kept });
  });
});

describe("写入 registry", () => {
  it("K-23 写 creating 失败时不建目录、不挂载，继续下一张", async () => {
    await harness.registerPool();
    harness.failRegistryWrite(1);
    const snapshot = await run(2, 3);
    for (const repo of REPOS) expect(repoStep(snapshot, "work2", repo)).toMatchObject({ status: "failed", message: expect.stringContaining("模拟 registry 写入失败") });
    expect(existsSync(harness.deskPath("work2"))).toBe(false);
    expect(savedDesks().map(({ name, state }) => [name, state])).toEqual([["work1", "ready"], ["work3", "ready"]]);
  });

  it("K-23 写 ready 失败时仍为 creating 并写明原因，重跑后为 ready", async () => {
    await harness.registerPool();
    harness.failRegistryWrite(2);
    const snapshot = await run(2, 2);
    expect(snapshot.status).toBe("failed");
    expect(deskSteps(snapshot, "work2")).toContainEqual({ desk: "work2", status: "failed", message: expect.stringContaining("仍显示为不完整；重试即可") });
    expect(savedDesk("work2")?.state).toBe("creating");
    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
    expect(savedDesk("work2")?.state).toBe("ready");
  });

  it("新子仓写入失败时抛出错误，不启动 job", async () => {
    await harness.registerPool();
    await addRepo("extra", { remote: true });
    harness.failRegistryWrite(1);
    await expect(call(2, 2)).rejects.toThrow("模拟 registry 写入失败");
    expect(harness.deps.deskLocks.holder(deskKey(savedPool().id, "work2"))).toBeNull();
  });

  it("fetch 期间注销书桌池后不再写回，也不建目录", async () => {
    const { id } = await harness.registerPool();
    const release = await harness.holdGit({ slots: 3 });
    const { jobId } = await call(2, 3);
    await expect(harness.call(unregisterPoolRpc, { poolId: id })).resolves.toEqual({ ok: true });
    await release();
    const snapshot = await harness.waitJob(jobId ?? "");
    expect(snapshot.status).toBe("failed");
    for (const desk of ["work2", "work3"]) {
      expect(repoStep(snapshot, desk, "frontend")).toMatchObject({ status: "failed", message: expect.stringContaining("项目不存在") });
      expect(existsSync(harness.deskPath(desk))).toBe(false);
    }
    expect(harness.deps.registry.read().pools).toEqual([]);
  });

  it("fetch 期间改前缀再扩容同一编号，只建出一张", async () => {
    await harness.registerPool();
    const release = await harness.holdGit({ slots: 3 });
    const first = await call(2, 2);
    await harness.call(registerPoolRpc, { name: "测试系统", rootDir: harness.fixture.rootDir, deskPrefix: "desk" });
    const second = await call(2, 2);
    await release();
    const snapshots = [await harness.waitJob(first.jobId ?? ""), await harness.waitJob(second.jobId ?? "")];
    expect(snapshots.map(({ status }) => status).sort()).toEqual(["failed", "succeeded"]);
    expect(savedDesks().filter(({ index }) => index === 2)).toEqual([expect.objectContaining({ state: "ready" })]);
    expect(snapshots.find(({ status }) => status === "failed")?.steps[0].message).toContain("编号 2 已由");
  });
});

describe("本地配置", () => {
  it("T460 copyIgnoredFiles 拷贝 .env.local 且不覆盖已有文件", async () => {
    await writeFile(path.join(harness.fixture.mainRepo("frontend"), ".env.local"), "PORT=1\n");
    await harness.registerPool({ copyIgnoredFiles: ["frontend/.env.local"] });
    const snapshot = await run(2, 2);
    expect(deskSteps(snapshot, "work2")).toContainEqual({ desk: "work2", status: "done", message: "已复制本地配置文件 frontend/.env.local" });
    const target = harness.deskPath("work2/frontend/.env.local");
    await expect(readFile(target, "utf8")).resolves.toBe("PORT=1\n");
    await writeFile(target, "PORT=2\n");
    const again = await run(2, 2);
    await expect(readFile(target, "utf8")).resolves.toBe("PORT=2\n");
    expect(deskSteps(again, "work2").some(({ message }) => message?.includes(".env.local"))).toBe(false);
  });

  it("T460 P6b1 未被 check-ignore 忽略的路径跳过并告警", async () => {
    await writeFile(path.join(harness.fixture.mainRepo("frontend"), "local.yml"), "a: 1\n");
    await harness.registerPool({ copyIgnoredFiles: ["frontend/local.yml"] });
    const snapshot = await run(2, 2);
    expect(snapshot.status).toBe("succeeded");
    expect(deskSteps(snapshot, "work2")).toContainEqual({
      desk: "work2", status: "skipped", message: expect.stringMatching(/^frontend\/local\.yml 在这个工作区中没有被 \.gitignore 忽略，未复制.*\.gitignore 或.*\.git\/info\/exclude.*再对该编号执行一次「新建工作区」$/),
    });
    expect(existsSync(harness.deskPath("work2/frontend/local.yml"))).toBe(false);
  });

  it("T460 未被忽略而跳过的，写进书桌的 .gitignore 或主仓的 info/exclude 之后重跑就会补上；只写进主仓的 .gitignore 不行", async () => {
    const mainRepo = harness.fixture.mainRepo("frontend");
    const files = ["a.yml", "b.yml", "c.yml"];
    for (const file of files) await writeFile(path.join(mainRepo, file), "a: 1\n");
    await harness.registerPool({ copyIgnoredFiles: files.map((file) => `frontend/${file}`) });
    await run(2, 2);
    const copied = (): string[] => files.filter((file) => existsSync(harness.deskPath(`work2/frontend/${file}`)));
    expect(copied()).toEqual([]);
    await appendFile(harness.deskPath("work2/frontend/.gitignore"), "/a.yml\n");
    await appendFile(path.join(mainRepo, ".git/info/exclude"), "/b.yml\n");
    await appendFile(path.join(mainRepo, ".gitignore"), "/c.yml\n");
    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
    expect(copied()).toEqual(["a.yml", "b.yml"]);
  });

  it("T460 目标父目录是指向书桌外的 symlink 时拒绝拷贝", async () => {
    await mkdir(path.join(harness.fixture.mainRepo("frontend"), "data"));
    await writeFile(path.join(harness.fixture.mainRepo("frontend"), "data", "app.yml"), "a: 1\n");
    await harness.registerPool({ copyIgnoredFiles: ["frontend/data/app.yml"] });
    await harness.seedDesk("work2");
    const outside = path.join(harness.fixture.root, "outside");
    await mkdir(outside);
    await symlink(outside, harness.deskPath("work2/frontend/data"));
    const snapshot = await run(2, 2);
    expect(deskSteps(snapshot, "work2")).toContainEqual({
      desk: "work2", status: "failed", message: expect.stringContaining("源文件或目标目录在仓库之外，拒绝复制"),
    });
    await expect(readdir(outside)).resolves.toEqual([]);
    expect(savedDesk("work2")?.state).toBe("ready");
  });

  it("T457 补充 copyIgnoredFiles 后重跑，配置拷贝到已有书桌", async () => {
    const { name, rootDir } = await harness.registerPool();
    await run(2, 2);
    await writeFile(path.join(harness.fixture.mainRepo("backend"), ".env.local"), "PORT=1\n");
    await harness.call(registerPoolRpc, { name, rootDir, copyIgnoredFiles: ["backend/.env.local"] });
    await run(2, 2, { syncTemplates: false });
    await expect(readFile(harness.deskPath("work2/backend/.env.local"), "utf8")).resolves.toBe("PORT=1\n");
  });
});

describe("书桌名称", () => {
  it("T457 改 deskPrefix 后已有书桌名不变且不重复建桌，新编号用新前缀", async () => {
    const { name, rootDir } = await harness.registerPool();
    await run(2, 2);
    await harness.call(registerPoolRpc, { name, rootDir, deskPrefix: "desk" });
    await expect(run(2, 3)).resolves.toMatchObject({ status: "succeeded" });
    expect(savedDesks().map((desk) => [desk.index, desk.name])).toEqual([[1, "work1"], [2, "work2"], [3, "desk3"]]);
    expect(existsSync(harness.deskPath("desk2"))).toBe(false);
    await expectSingleEntries("frontend", "work2", "desk3");
  });

  it("T457 新前缀与其他编号重名返回 dir_exists", async () => {
    const { name, rootDir } = await harness.registerPool({ deskPrefix: "desk1" });
    await run(2, 2); // desk12
    await harness.call(registerPoolRpc, { name, rootDir, deskPrefix: "desk" });
    const snapshot = await run(11, 12);
    expect(deskSteps(snapshot, "desk12")).toEqual([
      { desk: "desk12", status: "failed", blockedReason: "dir_exists", message: "名称 desk12 已被编号 2 的工作区使用，请换用其他前缀" },
    ]);
    expect(savedDesks().map((desk) => [desk.index, desk.name, desk.state])).toEqual([[1, "work1", "ready"], [2, "desk12", "ready"], [11, "desk11", "ready"]]);
  });
});

describe("书桌忙", () => {
  it("T461 一张 dir_exists、一张忙，其余照常建好", async () => {
    const { id } = await harness.registerPool();
    await harness.seedDesk("work3");
    await mkdir(harness.deskPath("work2"));
    const lease = harness.deps.deskLocks.tryAcquire(deskKey(id, "work3"), { operation: "fetch-all", signature: "fetch-all" });
    lease?.setJobId("job-fetch");
    const unstarted = harness.deps.deskLocks.tryAcquire(deskKey(id, "work5"), { operation: "remove", signature: "remove" });
    const snapshot = await run(2, 5);
    expect(deskSteps(snapshot, "work2")).toEqual([expect.objectContaining({ status: "failed", blockedReason: "dir_exists" })]);
    expect(snapshot.steps.filter(({ desk }) => desk === "work3")).toEqual([
      { desk: "work3", status: "skipped", message: "工作区正在执行「获取远端更新」，结束后重试即可" },
    ]);
    expect(snapshot.steps.filter(({ desk }) => desk === "work5")).toEqual([
      { desk: "work5", status: "skipped", message: "工作区正在执行「删除」，结束后重试即可" },
    ]);
    expect(savedDesk("work4")?.state).toBe("ready");
    expect(harness.deps.deskLocks.holder(deskKey(id, "work3"))).toMatchObject({ jobId: "job-fetch" });
    expect(harness.deps.deskLocks.holder(deskKey(id, "work4"))).toBeNull();
    lease?.release();
    unstarted?.release();
  });

  it("T461 全部属于同一运行中的 expand 时返回同一 jobId", async () => {
    await harness.registerPool();
    const release = await harness.holdGit({ slots: 3 });
    const [first, second] = await Promise.all([call(2, 3), call(2, 3)]);
    expect(first.jobId).toEqual(expect.any(String));
    expect(second).toEqual(first);
    await expect(call(3, 3)).resolves.toEqual(first);
    await expect(call(2, 3, { syncTemplates: true, forceOverwriteTemplates: false })).resolves.toEqual(first);
    await release();
    await expect(harness.waitJob(first.jobId ?? "")).resolves.toMatchObject({ status: "succeeded" });
  });

  it("T461 syncTemplates 或 forceOverwriteTemplates 不同时跳过", async () => {
    await harness.registerPool();
    const release = await harness.holdGit({ slots: 3 });
    const first = await call(2, 2);
    for (const options of [{ syncTemplates: false }, { forceOverwriteTemplates: true }]) {
      const other = await run(2, 2, options);
      expect(other.jobId).not.toBe(first.jobId);
      expect(other).toMatchObject({ status: "succeeded", steps: [{ desk: "work2", status: "skipped", message: expect.stringContaining("正在执行「新建工作区」") }] });
    }
    await release();
    await expect(harness.waitJob(first.jobId ?? "")).resolves.toMatchObject({ status: "succeeded" });
  });

  it("T461 范围只有一部分在运行中的 expand 里时，另起一个 job 处理其余书桌", async () => {
    await harness.registerPool();
    const release = await harness.holdGit({ slots: 3 });
    const first = await call(2, 2);
    const second = await call(2, 3);
    expect(second.jobId).not.toBe(first.jobId);
    await release();
    const snapshot = await harness.waitJob(second.jobId ?? "");
    expect(snapshot.steps.filter(({ desk }) => desk === "work2")).toEqual([expect.objectContaining({ status: "skipped", message: expect.stringContaining("正在执行「新建工作区」") })]);
    await harness.waitJob(first.jobId ?? "");
    expect(savedDesks().map(({ name, state }) => [name, state]).sort()).toEqual([["work1", "ready"], ["work2", "ready"], ["work3", "ready"]]);
  });

  it("T461 模板差异写在不带 repo 的 step", async () => {
    await writeFile(path.join(harness.fixture.mainDesk, "AGENTS.md"), "主工作区\n");
    await harness.registerPool();
    const created = await run(2, 2);
    expect(deskSteps(created, "work2")).toEqual([{ desk: "work2", status: "done", message: "已复制根目录文件 AGENTS.md；主工作区中没有根目录文件 paseo.json" }]);
    await writeFile(harness.deskPath("work2/AGENTS.md"), "我的改动\n");
    const snapshot = await run(2, 2);
    expect(snapshot.status).toBe("succeeded");
    expect(deskSteps(snapshot, "work2")).toContainEqual({
      desk: "work2", status: "skipped", message: "根目录文件 AGENTS.md 与主工作区不同，未覆盖；需要覆盖时勾选「用主工作区的文件覆盖」，会先备份",
    });
    const unsynced = await run(2, 2, { syncTemplates: false, forceOverwriteTemplates: true });
    expect(deskSteps(unsynced, "work2")).toEqual([]);
    await expect(readFile(harness.deskPath("work2/AGENTS.md"), "utf8")).resolves.toBe("我的改动\n");
  });
});

describe("中断的挂载", () => {
  /** 用拖慢的 smudge filter 停在检出中途，再对整个进程组发 SIGKILL。脚本用任务控制得到独立的进程组。 */
  async function interruptAdd(repo: string, target: string): Promise<void> {
    const { fixture } = harness;
    const mainRepo = fixture.mainRepo(repo);
    const started = path.join(fixture.root, "smudge-started");
    const script = path.join(fixture.root, "interrupt.sh");
    const attributes = path.join(mainRepo, ".git", "info", "attributes");
    await writeFile(script, [
      "set -m",
      "unset GIT_DIR GIT_WORK_TREE GIT_PREFIX",
      'git worktree add --detach "$1" "$2" >/dev/null 2>&1 &',
      'until [ -e "$3" ] || ! kill -0 "$!"; do sleep 0.02; done',
      'kill -KILL -- "-$!"',
      "wait",
      "",
    ].join("\n"));
    await mkdir(path.dirname(attributes), { recursive: true });
    await writeFile(attributes, "* filter=slow\n");
    await fixture.git(mainRepo, "config", "filter.slow.smudge", `touch '${started}'; sleep 30; cat`);
    await fixture.git(mainRepo, "-c", `alias.interrupt=!bash '${script}'`, "interrupt", target, "refs/remotes/origin/master", started);
    await rm(attributes);
  }

  /** 旧进程仍在执行时用户可能做的手工处理：登记与目录因此变成其他状态，旧进程失败时照样按路径删除。 */
  const HANDLING: Array<[string, (mainRepo: string, target: string) => Promise<unknown>]> = [
    ["没有手动处理", async () => {}],
    ["用户已解锁", (mainRepo, target) => harness.fixture.git(mainRepo, "worktree", "unlock", target)],
    ["用户已移走目录并清除登记", async (mainRepo, target) => {
      await rename(target, path.join(harness.fixture.root, "moved"));
      await harness.fixture.git(mainRepo, "worktree", "unlock", target);
      await harness.fixture.git(mainRepo, "worktree", "remove", target);
    }],
  ];
  it.each(HANDLING)("L260 旧的 worktree add 仍在执行、%s时续做被拒绝；它失败退出并清理后，续做成功且书桌保留", async (_title, handle) => {
    await harness.registerPool();
    await harness.deps.registry.mutate((draft) => void draft.pools[0].desks.push({ index: 2, name: "work2", state: "creating" }));
    const target = harness.deskPath("work2/backend");
    const letFail = await harness.fixture.startStuckAdd("backend", target);
    try {
      await handle(harness.fixture.mainRepo("backend"), target);
      const refused = await run(2, 2);
      expect(refused.status).toBe("failed");
      // 不能提示用户解锁或移走目录：旧进程仍会删除该路径
      expect(refused.steps.find(({ repo }) => repo === "backend")).toMatchObject({
        status: "failed", blockedReason: "check_failed", message: expect.stringMatching(/仍在执行.*请等它结束后重试$/),
      });
      expect(worktreeCalls("backend")).toEqual([]);
    } finally {
      await letFail();
    }
    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
    await expect(health()).resolves.toEqual({ work1: "ok", work2: "ok" });
  });

  it("T465 SIGKILL 中断的 worktree add：残留目录进隔离区、unlock、remove、add 后书桌 clean，完成前 state 为 creating 且 paseo.calls 中没有 open/create", async () => {
    await harness.registerPool();
    await harness.deps.registry.mutate((draft) => void draft.pools[0].desks.push({ index: 2, name: "work2", state: "creating" }));
    const deskRepo = harness.deskPath("work2/backend");
    await interruptAdd("backend", deskRepo);
    expect(existsSync(deskRepo)).toBe(true);
    const interrupted = (await entries("backend")).find((entry) => entry.path === deskRepo);
    expect(interrupted?.locked).toBe("initializing");

    const states: Array<string | undefined> = [];
    harness.onGit(isWorktree("add"), async () => void states.push(savedDesk("work2")?.state));
    const since = harness.gitCalls().length;
    const snapshot = await run(2, 2);
    expect(snapshot.status).toBe("succeeded");
    expect(states).toEqual(["creating", "creating", "creating"]);
    expect(savedDesk("work2")?.state).toBe("ready");
    expect(harness.paseo.calls).toEqual([]);

    const quarantine = path.join(harness.fixture.rootDir, ".polydesk-quarantine");
    const names = await readdir(quarantine);
    expect(names).toEqual([expect.stringMatching(/^work2-backend-\d{8}T\d{9}Z$/)]);
    await expect(readdir(path.join(quarantine, names[0]))).resolves.toContain(".git");
    expect(repoStep(snapshot, "work2", "backend")).toMatchObject({ status: "done", message: `已创建。残留目录已移到待清理目录：${path.join(quarantine, names[0])}` });
    expect(worktreeCalls("backend", since)).toEqual(["unlock", "remove", "add"]);
    expect(harness.gitCalls().flatMap(({ args }) => args).filter((arg) => arg === "--force" || arg === "-f" || arg === "prune")).toEqual([]);
    await expect(harness.fixture.git(deskRepo, "status", "--porcelain")).resolves.toBe("");
    await expect(rescued("backend")).resolves.toBe(interrupted?.head);
    await expectSingleEntries("backend", "work2");
    await expect(health()).resolves.toEqual({ work1: "ok", work2: "ok" });
  });
});

describe("目录丢失", () => {
  beforeEach(async () => {
    await harness.registerPool();
    await harness.seedDesk("work2");
  });
  const deskRepo = (repo: string): string => harness.deskPath(`work2/${repo}`);
  const commit = (repo: string, cwd = deskRepo(repo)): Promise<string> => harness.fixture.commit(cwd, "work.txt", `${repo} ${Date.now()}\n`);

  it("T466 P4b 整桌删除后重跑，旧 detached 提交可由 rescue ref 找到且每个路径只有一条登记", async () => {
    const shas = Object.fromEntries(await Promise.all(REPOS.map(async (repo) => [repo, await commit(repo)])));
    await rm(harness.deskPath("work2"), { recursive: true });
    await expect(health()).resolves.toMatchObject({ work2: "dir_missing" });
    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
    for (const repo of REPOS) {
      await expect(rescued(repo)).resolves.toBe(shas[repo]);
      await expectSingleEntries(repo, "work2");
      expect(worktreeCalls(repo).slice(-2)).toEqual(["remove", "add"]);
    }
    await expect(health()).resolves.toEqual({ work1: "ok", work2: "ok" });
  });

  it("L260 移走的书桌含 submodule：重建被拒绝，没有改动任何子仓，移回后其中未推送的提交仍在", async () => {
    const { git, root, mainRepo, bare } = harness.fixture;
    await git(mainRepo("frontend"), "submodule", "--quiet", "add", bare("backend"), "lib");
    await git(mainRepo("frontend"), "commit", "--quiet", "-m", "add submodule");
    await git(deskRepo("frontend"), "switch", "--quiet", "--detach", await git(mainRepo("frontend"), "rev-parse", "HEAD"));
    await git(deskRepo("frontend"), "submodule", "--quiet", "update", "--init");
    const own = await harness.fixture.commit(deskRepo("frontend/lib"), "own.txt", "只此一份\n");
    const away = path.join(root, "away");
    await rename(harness.deskPath("work2"), away);

    const snapshot = await run(2, 2);
    expect(snapshot.status).toBe("failed");
    expect(snapshot.steps.find(({ repo }) => repo === "frontend")).toMatchObject({
      status: "failed", blockedReason: "check_failed", message: expect.stringContaining("submodule 的 Git 数据"),
    });
    for (const repo of REPOS) expect(worktreeCalls(repo).filter((name) => name !== "list")).toEqual([]);
    await rename(away, harness.deskPath("work2"));
    await expect(git(deskRepo("frontend/lib"), "rev-parse", "HEAD")).resolves.toBe(own);
    await expect(health()).resolves.toMatchObject({ work2: "ok" });
  });

  it("T466 P4b 单仓删除后重跑，旧 detached 提交可由 rescue ref 找到且每个路径只有一条登记", async () => {
    const [lost, kept] = [await commit("frontend"), await commit("backend")];
    await rm(deskRepo("frontend"), { recursive: true });
    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
    await expect(rescued("frontend")).resolves.toBe(lost);
    await expectSingleEntries("frontend", "work2");
    await expect(rescued("backend")).resolves.toBe("");
    await expect(harness.fixture.git(deskRepo("backend"), "rev-parse", "HEAD")).resolves.toBe(kept);
    await expect(health()).resolves.toMatchObject({ work2: "ok" });
  });

  it("T466 排队期间在移走的目录里提交：没有执行 worktree remove，登记仍在，该仓 step 为 failed；重跑后新提交可由 rescue ref 找到，书桌为 ready", async () => {
    const away = path.join(harness.fixture.root, "away");
    const old = await commit("frontend");
    await rename(deskRepo("frontend"), away);
    let hold: Promise<() => Promise<void>> | undefined;
    harness.onGit((args) => args[0] === "update-ref", async () => {
      hold ??= harness.holdGit({ slots: 3 }); // 这条命令自己占着名额，不能在这里等待
    });
    const { jobId } = await call(2, 2);
    await vi.waitFor(() => expect(hold).toBeDefined(), { timeout: 10_000 });
    const release = await hold;
    await harness.waitGitIdle();
    const added = await commit("frontend", away);
    await release?.();
    const snapshot = await harness.waitJob(jobId ?? "");
    expect(worktreeCalls("frontend")).toEqual([]);
    expect(repoStep(snapshot, "work2", "frontend")).toMatchObject({ status: "failed", message: expect.stringContaining("worktree 记录中的提交在检查之后有变化") });
    expect((await entries("frontend")).find((entry) => entry.path === deskRepo("frontend"))?.head).toBe(added);
    expect(savedDesk("work2")?.state).toBe("creating");
    await expect(rescued("frontend")).resolves.toBe(old);

    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
    expect((await rescued("frontend")).split("\n").sort()).toEqual([old, added].sort());
    expect(savedDesk("work2")?.state).toBe("ready");
    await expectSingleEntries("frontend", "work2");
  });

  it("T466 写 rescue ref 失败时不清理登记，只停该仓", async () => {
    await rm(harness.deskPath("work2"), { recursive: true });
    harness.onGit((args) => args[0] === "update-ref" && args[1].startsWith("refs/polydesk/rescue/"), async ({ cwd }) => (cwd.endsWith("frontend") ? "fail" : undefined));
    const snapshot = await run(2, 2);
    expect(repoStep(snapshot, "work2", "frontend")).toMatchObject({ status: "failed", message: expect.stringContaining("无法保存 worktree 记录中的提交") });
    expect(repoStep(snapshot, "work2", "backend")).toMatchObject({ status: "done" });
    expect(worktreeCalls("frontend")).toEqual([]);
    expect(savedDesk("work2")?.state).toBe("creating");
  });

  it("T466 登记已清除但目录还在返回 check_failed 且 HEAD、state、登记不变，移走目录后可以继续", async () => {
    const head = await commit("frontend");
    const admin = path.join(harness.fixture.mainRepo("frontend"), ".git", "worktrees", "frontend");
    const saved = path.join(harness.fixture.root, "admin");
    await rename(admin, saved); // 登记清除，目录还在
    await rm(deskRepo("backend"), { recursive: true });
    const before = await registryText();
    const snapshot = await run(2, 2);
    expect(repoStep(snapshot, "work2", "frontend")).toMatchObject({ status: "failed", blockedReason: "check_failed", message: expect.stringContaining("后重试") });
    expect(repoStep(snapshot, "work2", "backend")).toMatchObject({ status: "skipped", message: "同一工作区的 frontend 需要先处理" });
    expect(harness.gitCalls().filter(({ args }) => args[0] === "update-ref" || (args[0] === "worktree" && args[1] !== "list"))).toEqual([]);
    await expect(registryText()).resolves.toBe(before);
    expect((await entries("backend")).map((entry) => entry.path)).toContain(deskRepo("backend"));
    expect(existsSync(deskRepo("backend"))).toBe(false);
    await rename(saved, admin);
    await expect(harness.fixture.git(deskRepo("frontend"), "rev-parse", "HEAD")).resolves.toBe(head);
    await rename(admin, saved);

    await rename(deskRepo("frontend"), path.join(harness.fixture.root, "moved"));
    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
    await expect(health()).resolves.toMatchObject({ work2: "ok" });
  });

  it("T466 .git 文件缺失返回 check_failed，处理后可以继续", async () => {
    await rm(path.join(deskRepo("frontend"), ".git"));
    const before = await registryText();
    const snapshot = await run(2, 2);
    expect(repoStep(snapshot, "work2", "frontend")).toMatchObject({ status: "failed", blockedReason: "check_failed" });
    await expect(registryText()).resolves.toBe(before);
    expect(existsSync(path.join(deskRepo("frontend"), "README.md"))).toBe(true);
    await rename(deskRepo("frontend"), path.join(harness.fixture.root, "moved"));
    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
  });

  it("T466 因其他原因锁定的登记不解锁，返回 check_failed", async () => {
    const mainRepo = harness.fixture.mainRepo("frontend");
    await harness.fixture.git(mainRepo, "worktree", "lock", "--reason", "移动硬盘", deskRepo("frontend"));
    await rm(deskRepo("frontend"), { recursive: true });
    const snapshot = await run(2, 2);
    expect(repoStep(snapshot, "work2", "frontend")).toMatchObject({ status: "failed", blockedReason: "check_failed", message: expect.stringContaining("移动硬盘") });
    expect(worktreeCalls("frontend")).toEqual([]);
    expect(savedDesk("work2")?.state).toBe("ready");
  });

  it("T466 书桌换成指向另一张书桌的 symlink，且那张书桌有登记而目录缺失：拒绝，不改动那张书桌的登记", async () => {
    await harness.seedDesk("work3");
    for (const repo of REPOS) await harness.fixture.git(harness.fixture.mainRepo(repo), "worktree", "remove", deskRepo(repo));
    await rm(harness.deskPath("work2"), { recursive: true });
    await symlink(harness.deskPath("work3"), harness.deskPath("work2"));
    await rm(harness.deskPath("work3/frontend"), { recursive: true });
    const before = await registryText();
    const since = harness.gitCalls().length;
    const snapshot = await run(2, 2);
    for (const repo of REPOS) {
      expect(repoStep(snapshot, "work2", repo)).toMatchObject({ status: "failed", blockedReason: "check_failed", message: expect.stringContaining(`经 symlink 指向 work3/${repo}`) });
      expect(worktreeCalls(repo, since)).toEqual([]);
      await expectSingleEntries(repo, "work3");
    }
    await expect(registryText()).resolves.toBe(before);
  });
});

describe("fetch 与主干", () => {
  const T1 = "2026-12-24T01:00:00.000Z";
  const goOffline = (repo: string): Promise<void> => rename(harness.fixture.bare(repo), `${harness.fixture.bare(repo)}.off`);

  it("T475 远端主干改名后建桌返回 check_failed，没有书桌记录与目录，重新注册新主干后成功", async () => {
    const { name, rootDir } = await harness.registerPool();
    await harness.fixture.git(harness.fixture.bare("frontend"), "branch", "-m", "main", "trunk");
    const before = await registryText();
    const snapshot = await run(2, 2);
    expect(snapshot).toMatchObject({ status: "failed", blockedReason: "check_failed" });
    expect(repoStep(snapshot, "work2", "frontend")).toMatchObject({ status: "failed", message: expect.stringContaining("选择新的基准分支") });
    expect(repoStep(snapshot, "work2", "backend")).toMatchObject({ status: "skipped" });
    await expect(registryText()).resolves.toBe(before);
    expect(existsSync(harness.deskPath("work2"))).toBe(false);

    await harness.call(registerPoolRpc, { name, rootDir, repos: [{ name: "frontend", defaultRef: "refs/remotes/origin/trunk" }] });
    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
  });

  it("T488 离线时返回 stale_base 与上次成功 fetch 的时间，没有记录与目录", async () => {
    await harness.registerPool();
    harness.deps.now = () => new Date(T1);
    await run(2, 2);
    harness.deps.now = () => new Date("2026-12-24T02:00:00.000Z");
    await goOffline("frontend");
    const before = await registryText();
    const snapshot = await run(3, 4);
    expect(snapshot).toMatchObject({ status: "failed", needsConfirm: ["stale_base"], lastFetchAt: T1 });
    expect(snapshot.blockedReason).toBeUndefined();
    for (const desk of ["work3", "work4"]) {
      expect(repoStep(snapshot, desk, "frontend")).toMatchObject({ status: "failed", message: expect.stringContaining("fetch 失败") });
      expect(existsSync(harness.deskPath(desk))).toBe(false);
    }
    await expect(registryText()).resolves.toBe(before);
    expect(JSON.parse(before).pools[0].desks.map(({ name }: DeskRecord) => name)).toEqual(["work1", "work2"]);
  });

  it("T488 从未 fetch 过且没有 FETCH_HEAD 时省略 lastFetchAt", async () => {
    await harness.registerPool();
    for (const repo of REPOS) await goOffline(repo);
    const before = await registryText();
    const snapshot = await run(2, 2);
    expect(snapshot).toMatchObject({ status: "failed", needsConfirm: ["stale_base"] });
    expect(snapshot).not.toHaveProperty("lastFetchAt");
    await expect(registryText()).resolves.toBe(before);
    expect(savedDesks()).toHaveLength(1);
  });

  it("T488 带 confirmStaleBase 重试成功，每张书桌有一条不带 repo 的 step，message 含「可能过时」", async () => {
    await harness.registerPool({ syncFiles: [] });
    await goOffline("frontend");
    await expect(run(2, 3)).resolves.toMatchObject({ needsConfirm: ["stale_base"] });
    expect(savedDesks()).toHaveLength(1);
    const snapshot = await run(2, 3, { confirmStaleBase: true });
    expect(snapshot).toMatchObject({ status: "succeeded" });
    for (const desk of ["work2", "work3"]) {
      expect(deskSteps(snapshot, desk)).toEqual([{ desk, status: "done", message: expect.stringContaining("可能不是最新") }]);
      expect(savedDesk(desk)?.state).toBe("ready");
    }
  });
});

describe("链接知识", () => {
  let tools: string;
  let fake: FakeMaestro;
  const workflow = (desk: string): string => harness.deskPath(`${desk}/.workflow`);

  beforeEach(async () => {
    tools = await mkdtemp(path.join(os.tmpdir(), "polydesk-tools-"));
    fake = await createFakeMaestro(tools);
    await use({ maestroPath: fake.path });
  });
  afterEach(() => rm(tools, { recursive: true, force: true }));

  /** 换一个环境，主书桌已初始化 Maestro。 */
  async function use(options: Parameters<typeof createHarness>[0]): Promise<void> {
    await harness.cleanup();
    harness = await createHarness(options);
    await mkdir(workflow("work1"));
  }
  const register = (settings: Pick<RpcInput<typeof registerPoolRpc>, "knowledgeEngine" | "knowledgeSources"> = { knowledgeEngine: "maestro" }) =>
    harness.call(registerPoolRpc, { name: "测试系统", rootDir: harness.fixture.rootDir, ...settings });
  const linkCalls = async (): Promise<string[][]> => (await fake.calls()).map(({ args }) => args).filter((args) => args[1] === "link");

  it.each([undefined, "none"] as const)("N-02 引擎为 %s 时不启动任何 maestro 进程，书桌中没有 .workflow", async (knowledgeEngine) => {
    await register({ knowledgeEngine });
    const snapshot = await run(2, 2);
    expect(snapshot.status).toBe("succeeded");
    expect(await fake.calls()).toEqual([]);
    expect(harness.maestroCalls()).toEqual([]);
    expect(existsSync(workflow("work2"))).toBe(false);
  });

  it("N-02 每张新书桌链接主书桌与来源，执行 link 时书桌仍为 creating，还没有注册 Workspace", async () => {
    const old = path.join(tools, "old");
    await mkdir(path.join(old, ".workflow"), { recursive: true });
    await register({ knowledgeEngine: "maestro", knowledgeSources: [{ name: "old", path: old }] });
    const { maestro } = harness.deps;
    const seen: unknown[] = [];
    harness.deps.maestro = {
      ...maestro,
      run(args, options) {
        if (args[1] === "link") seen.push(savedDesk(path.basename(options.cwd))?.state, harness.paseo.calls.some(({ method }) => method === "workspaces.create"));
        return maestro.run(args, options);
      },
    };
    const snapshot = await run(2, 3);
    expect(snapshot.status).toBe("succeeded");
    expect(seen).toEqual(Array.from({ length: 4 }, () => ["creating", false]).flat());
    for (const desk of ["work2", "work3"]) {
      expect(deskSteps(snapshot, desk)).toContainEqual({ desk, status: "done", message: "已链接知识：main、old" });
      expect(savedDesk(desk)?.state).toBe("ready");
    }
  });

  it.each<[string, string, () => Promise<void>]>([
    ["不存在", "找不到 maestro", () => use({})],
    ["退出码为 1", "模拟失败", () => fake.fail("", "exit1")],
    ["挂起", "超时", async () => {
      await use({ maestroPath: fake.path, maestroTimeoutMs: 300 });
      await fake.fail("", "hang");
    }],
  ])("N-02 maestro %s时 job 仍成功，书桌进入 ready，说明为 skipped", async (_title, reason, prepare) => {
    await prepare();
    await register();
    const snapshot = await run(2, 2);
    expect(snapshot.status).toBe("succeeded");
    expect(savedDesk("work2")?.state).toBe("ready");
    expect(deskSteps(snapshot, "work2")).toContainEqual({ desk: "work2", status: "skipped", message: expect.stringMatching(new RegExp(`^未链接知识：.*${reason}`)) });
  });

  it("maestro 超时一次之后，同一个 job 的其余书桌不再等待，写明稍后重跑；下一个 job 重新尝试", async () => {
    await use({ maestroPath: fake.path, maestroTimeoutMs: 2_000 });
    await fake.fail("identity init", "hang");
    await register();
    const attempts = async (): Promise<number> => (await fake.calls()).filter(({ args }) => args[1] === "identity").length;
    const snapshot = await run(2, 4);
    expect(snapshot.status).toBe("succeeded");
    expect(await attempts()).toBe(1);
    const message = "未链接知识：maestro workspace identity 超时。本次不再重试，请稍后对该编号执行一次「新建工作区」";
    for (const desk of ["work3", "work4"]) {
      expect(deskSteps(snapshot, desk)).toContainEqual({ desk, status: "skipped", message });
      expect(savedDesk(desk)?.state).toBe("ready");
    }
    await run(2, 2);
    expect(await attempts()).toBe(2);
  });

  it("链接知识抛错时 job 仍成功，书桌进入 ready", async () => {
    await register();
    const { poolQueue } = harness.deps;
    harness.deps.poolQueue = {
      ...poolQueue,
      run: (key, fn) => (key.startsWith("knowledge:") ? Promise.reject(new Error("模拟队列出错")) : poolQueue.run(key, fn)),
    };
    const snapshot = await run(2, 2);
    expect(snapshot.status).toBe("succeeded");
    expect(savedDesk("work2")?.state).toBe("ready");
    expect(deskSteps(snapshot, "work2")).toContainEqual({ desk: "work2", status: "skipped", message: "未链接知识：模拟队列出错" });
  });

  it("两个 job 的链接排队执行，不会同时初始化主书桌", async () => {
    await register();
    const { maestro } = harness.deps;
    const visited: string[] = [];
    harness.deps.maestro = {
      ...maestro,
      async run(args, options) {
        if (args[0] === "kg") return maestro.run(args, options); // 建立代码索引不排在其中
        visited.push(path.basename(options.cwd));
        if (visited.length === 1) {
          // 等另一个 job 也走到这一步
          const mounted = ["work2", "work3"].flatMap((desk) => savedPool().repos.map(({ name }) => harness.deskPath(`${desk}/${name}/.git`)));
          await vi.waitFor(() => expect(mounted.every((file) => existsSync(file))).toBe(true), 20_000);
          await harness.waitGitIdle();
        }
        return maestro.run(args, options);
      },
    };
    const snapshots = await Promise.all([run(2, 2), run(3, 3)]);
    expect(snapshots.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
    const [first, second] = visited[1] === "work2" ? ["work2", "work3"] : ["work3", "work2"];
    expect(visited).toEqual(["work1", first, first, first, "work1", second, second, second]);
  });

  const indexJobs = (): JobSnapshot[] => harness.deps.jobs.running(savedPool().id).flatMap((id) => harness.deps.jobs.get(id) ?? []).filter(({ kind }) => kind === "index");
  const synced = async (): Promise<string[]> => (await fake.calls()).filter(({ args }) => args[0] === "kg").map(({ cwd }) => path.basename(cwd));

  it("建好之后在后台建立代码索引，几张书桌合成一个 job，不占书桌锁", async () => {
    await register();
    await fake.fail("kg sync", "hang");
    const snapshot = await run(2, 3);
    expect(snapshot).toMatchObject({ kind: "expand", status: "succeeded" });
    expect(indexJobs().map(({ steps }) => steps.map(({ desk }) => desk))).toEqual([["work2", "work3"]]);
    for (const desk of ["work2", "work3"]) expect(harness.deps.deskLocks.holder(`${savedPool().id}/${desk}`)).toBeNull();
    await vi.waitFor(async () => expect(await synced()).toEqual(["work2"]), 10_000);
    await harness.deps.codeIndex.stop();
  });

  it("已完整的书桌再执行时不重复建立索引，补上了子仓的才重新建立", async () => {
    await register();
    await run(2, 2);
    await harness.waitIndex();
    expect(await synced()).toEqual(["work2"]);
    expect(existsSync(harness.deskPath("work2/.maestroignore"))).toBe(false);
    await run(2, 2);
    await harness.waitIndex();
    expect(await synced()).toEqual(["work2"]);
    await rm(harness.deskPath("work2/frontend"), { recursive: true });
    await run(2, 2);
    await harness.waitIndex();
    expect(await synced()).toEqual(["work2", "work2"]);
  });

  it("已是 ready 的书桌重跑扩容时补上链接，再跑一次不重复", async () => {
    await register({});
    await run(2, 2);
    const output = await register();
    expect(output.warnings).toEqual(["已有工作区（work2）需要对其编号执行一次「新建工作区」才会链接"]);
    const snapshot = await run(2, 2);
    expect(deskSteps(snapshot, "work2")).toContainEqual({ desk: "work2", status: "done", message: "已链接知识：main" });
    await harness.waitIndex();
    expect(await synced()).toEqual(["work2"]); // 第一次链接后才有 .workflow
    const again = await run(2, 2);
    await harness.waitIndex();
    expect(await synced()).toEqual(["work2"]);
    expect(deskSteps(again, "work2").map(({ message }) => message)).not.toContainEqual(expect.stringContaining("知识"));
    expect(await linkCalls()).toHaveLength(1);
  });

  it("有子仓没有挂载成功时不链接，续做时才链接", async () => {
    await register();
    let shouldFail = true;
    harness.onGit(isWorktree("add"), async ({ cwd }) => (shouldFail && cwd === harness.fixture.mainRepo("frontend") ? "fail" : undefined));
    await expect(run(2, 2)).resolves.toMatchObject({ status: "failed" });
    expect(savedDesk("work2")?.state).toBe("creating");
    expect(await fake.calls()).toEqual([]);
    shouldFail = false;
    await expect(run(2, 2)).resolves.toMatchObject({ status: "succeeded" });
    expect(await linkCalls()).toHaveLength(1);
  });
});
