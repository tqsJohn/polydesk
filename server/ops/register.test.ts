import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listPoolsRpc, registerPoolRpc, removeDeskRpc, resetDeskRpc, takeoverPoolRpc, unregisterPoolRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../../test/support/harness";
import { BOARD_FILE, SLOT_FILE } from "../legacy-files";
import { DEFAULT_CACHE_DIR_NAMES, DEFAULT_SYNC_FILES } from "../registry";

let harness: Harness;
afterEach(() => harness.cleanup());

const use = async (options: Parameters<typeof createHarness>[0] = {}): Promise<void> => {
  harness = await createHarness(options);
};
const register = (input: Partial<RpcInput<typeof registerPoolRpc>> = {}): Promise<RpcOutput<typeof registerPoolRpc>> =>
  harness.call(registerPoolRpc, { name: "测试系统", rootDir: harness.fixture.rootDir, ...input });
const unregister = (poolId: string, confirmedDeskNames?: string[]): Promise<RpcOutput<typeof unregisterPoolRpc>> =>
  harness.call(unregisterPoolRpc, { poolId, confirmedDeskNames });
const takeover = (): Promise<RpcOutput<typeof takeoverPoolRpc>> => harness.call(takeoverPoolRpc, { rootDir: harness.fixture.rootDir });
const savedPools = () => harness.deps.registry.read().pools;

const registryPath = (): string => path.join(harness.dataDir, "registry.json");
const ownerPath = (): string => path.join(harness.fixture.rootDir, ".polydesk-owner.json");
/** 不存在时为 null。 */
const text = async (file: string): Promise<string | null> => {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};
const written = async (): Promise<Array<string | null>> => [await text(registryPath()), await text(ownerPath())];
const giveToOther = (): Promise<void> => writeFile(ownerPath(), JSON.stringify({ plugin: "paseo-polydesk", registryId: "other-registry" }));
const useOldGit = (): void => {
  harness.deps.runner = { ...harness.deps.runner, version: async () => ({ supported: false, text: "git version 2.37.0" }) };
};

describe("新注册", () => {
  beforeEach(() => use());

  it("T456 发现三个子仓，主干为 ref 全名，其余设置取默认值", async () => {
    const output = await register();
    expect(output).toMatchObject({ ok: true, needsDefaultRef: [], warnings: [] });
    const repos = [
      { name: "backend", defaultRef: "refs/remotes/origin/master" },
      { name: "frontend", defaultRef: "refs/remotes/origin/main" },
      { name: "middleware", defaultRef: "refs/remotes/origin/main" },
    ];
    expect(output.discoveredRepos).toEqual(repos.map((repo) => ({
      ...repo, candidateRefs: expect.arrayContaining([repo.defaultRef]), hasSubmodules: false,
    })));
    expect(output.pool).toEqual({
      id: expect.stringMatching(/^pool-[0-9a-f]{8}$/),
      name: "测试系统",
      rootDir: harness.fixture.rootDir,
      mainDeskName: "work1",
      deskPrefix: "work",
      repos,
      syncFiles: [...DEFAULT_SYNC_FILES],
      copyIgnoredFiles: [],
      cacheDirNames: [...DEFAULT_CACHE_DIR_NAMES],
      desks: [{ index: 1, name: "work1", path: harness.fixture.mainDesk, isMain: true, state: "ready", health: "ok" }],
      quarantine: [],
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(savedPools()).toHaveLength(1);
    expect(JSON.parse((await text(ownerPath())) ?? "")).toMatchObject({ registryId: harness.deps.registry.read().registryId });
  });

  it("T456 带 repos 重新注册时修改主干，书桌池仍只有一个", async () => {
    const { id } = await harness.registerPool();
    const chosen = { name: "frontend", defaultRef: "refs/heads/main" };
    const output = await register({ repos: [chosen] });
    expect(output).toMatchObject({ ok: true, pool: { id, repos: expect.arrayContaining([chosen, { name: "backend", defaultRef: "refs/remotes/origin/master" }]) } });
    expect(output.discoveredRepos.find(({ name }) => name === "frontend")).toMatchObject(chosen);
    expect(savedPools()).toHaveLength(1);
  });

  it("T456 重复添加同一目录时返回 existed，传入的设置照常更新；首次添加不返回", async () => {
    const first = await register({ syncFiles: ["AGENTS.md"], cacheDirNames: ["dist"] });
    expect(first).toMatchObject({ ok: true, existed: undefined });
    const again = await register({ syncFiles: [] });
    expect(again).toMatchObject({ ok: true, existed: true, pool: { id: first.pool?.id, syncFiles: [], cacheDirNames: ["dist"] } });
    expect(savedPools()).toHaveLength(1);
  });

  it("T456 不纳入 symlink 目录与 .git 损坏的目录，后者写明原因", async () => {
    const { mainDesk, mainRepo } = harness.fixture;
    await symlink(mainRepo("frontend"), path.join(mainDesk, "linked"));
    await mkdir(path.join(mainDesk, "docs"));
    await mkdir(path.join(mainDesk, "broken"));
    await writeFile(path.join(mainDesk, "broken", ".git"), "gitdir: /nonexistent\n");
    const output = await register();
    expect(output.ok).toBe(true);
    expect(output.discoveredRepos.map(({ name }) => name)).toEqual(["backend", "frontend", "middleware"]);
    expect(output.warnings).toEqual([expect.stringMatching(/^broken 未纳入：./)]);
  });

  it("T456 一个子仓是另一个的 linked worktree 时只纳入主仓并提示，建出的书桌可以复位与拆除", async () => {
    const { git, mainDesk, mainRepo } = harness.fixture;
    // 名称排在主仓之前，确认不是按名称取的
    await git(mainRepo("frontend"), "worktree", "add", "--quiet", "-b", "next", path.join(mainDesk, "a-next"));
    const output = await register();
    expect(output.ok).toBe(true);
    expect(output.discoveredRepos.map(({ name }) => name)).toEqual(["backend", "frontend", "middleware"]);
    expect(output.pool?.repos.map(({ name }) => name)).toEqual(["backend", "frontend", "middleware"]);
    expect(output.warnings).toEqual([expect.stringMatching(/^a-next 未纳入：它与 frontend 共用同一个 Git 仓库/)]);

    expect((await harness.expand(2, 2)).status).toBe("succeeded");
    const workspaceDir = harness.deskPath("work2");
    const { heads } = await harness.call(resetDeskRpc, { workspaceDir });
    const confirmedHeads = heads.map(({ repo, headSha }) => ({ repo, headSha }));
    const reset = await harness.call(resetDeskRpc, { workspaceDir, confirmedHeads });
    await expect(harness.waitJob(reset.jobId ?? "")).resolves.toMatchObject({ status: "succeeded" });
    const removed = await harness.call(removeDeskRpc, { poolId: output.pool?.id, deskName: "work2", confirmedHeads });
    await expect(harness.waitJob(removed.jobId ?? "")).resolves.toMatchObject({ status: "succeeded" });
  });

  it("T456 主仓不在主书桌中的几个 linked worktree 只纳入名称靠前的一个；已保存的优先于名称", async () => {
    const { bare, git, mainDesk, root } = harness.fixture;
    const outside = path.join(root, "outside");
    await git(root, "clone", "--quiet", bare("frontend"), outside);
    const addWorktree = (name: string): Promise<string> => git(outside, "worktree", "add", "--quiet", "-b", name, path.join(mainDesk, name));
    const repoNames = ["backend", "frontend", "middleware", "shared-b"];
    await addWorktree("shared-b");
    await addWorktree("shared-c");
    const output = await register();
    expect(output.pool?.repos.map(({ name }) => name)).toEqual(repoNames);
    expect(output.warnings).toEqual([expect.stringMatching(/^shared-c 未纳入：它与 shared-b 共用/)]);

    await addWorktree("shared-a");
    const again = await register();
    expect(again.discoveredRepos.map(({ name }) => name)).toEqual(repoNames);
    expect(again.warnings).toEqual(["shared-a", "shared-c"].map((name) => expect.stringMatching(new RegExp(`^${name} 未纳入：它与 shared-b 共用`))));
  });

  it("T456 registry 写入失败时抛错，并删除本次创建的标记", async () => {
    harness.failRegistryWrite(2); // 第 1 次是 registryId 落盘
    await expect(register()).rejects.toThrow("模拟 registry 写入失败");
    expect(savedPools()).toEqual([]);
    await expect(text(ownerPath())).resolves.toBeNull();
    await expect(register()).resolves.toMatchObject({ ok: true });
  });

  it("同时注册同一目录只建立一个书桌池", async () => {
    const outputs = await Promise.all([register(), register()]);
    expect(outputs.map(({ ok }) => ok)).toEqual([true, true]);
    expect(savedPools()).toHaveLength(1);
  });

  it("合并请求的来源写成简写时在 warnings 中提示，仍可注册", async () => {
    const refspec = "+merge-requests/1/head:refs/remotes/origin/merge-requests/1/head";
    await harness.fixture.git(harness.fixture.mainRepo("frontend"), "config", "--add", "remote.origin.fetch", refspec);
    await expect(register()).resolves.toMatchObject({ ok: true, warnings: [expect.stringContaining(refspec)] });
  });
});

it("T456 没有探测到主干时返回 needsDefaultRef，不写 registry 与标记，选择后注册成功", async () => {
  await use({ repos: [{ name: "frontend" }, { name: "local", trunk: "dev", remote: false }] });
  const before = await written();
  const output = await register();
  expect(output).toMatchObject({ ok: false, needsDefaultRef: ["local"] });
  expect(output.blockedReason).toBeUndefined();
  expect(output.discoveredRepos.find(({ name }) => name === "local")).toEqual({ name: "local", candidateRefs: ["refs/heads/dev"], hasSubmodules: false });
  expect(before[1]).toBeNull();
  await expect(written()).resolves.toEqual(before);
  await expect(register({ repos: [{ name: "local", defaultRef: "refs/heads/dev" }] })).resolves.toMatchObject({ ok: true, needsDefaultRef: [] });
});

describe("修改设置", () => {
  beforeEach(async () => {
    await use();
    await harness.registerPool({ syncFiles: ["AGENTS.md"], copyIgnoredFiles: ["frontend/.env.local"], cacheDirNames: ["node_modules", ".turbo"] });
  });

  it("T457 只更新传入的字段，空数组表示清空", async () => {
    const [before] = savedPools();
    await expect(register({ cacheDirNames: ["dist"] })).resolves.toMatchObject({ ok: true, warnings: [] });
    expect(savedPools()).toEqual([{ ...before, cacheDirNames: ["dist"], updatedAt: expect.any(String) }]);
    await register({ copyIgnoredFiles: [] });
    expect(savedPools()).toEqual([{ ...before, cacheDirNames: ["dist"], copyIgnoredFiles: [], updatedAt: expect.any(String) }]);
  });

  it("T457 系统名与主书桌目录名保持原值，并在 warnings 中说明", async () => {
    await mkdir(harness.deskPath("work9"));
    const output = await register({ name: "新名称", mainDeskName: "work9" });
    expect(output).toMatchObject({ ok: true, pool: { name: "测试系统", mainDeskName: "work1" } });
    expect(output.warnings).toEqual(["项目名称不能修改，仍为 测试系统", "主工作区目录名不能修改，仍为 work1"]);
  });

  it("T457 修改 deskPrefix 不改变已有书桌的名称", async () => {
    await harness.seedDesk("work2");
    const { pool } = await register({ deskPrefix: "desk-" });
    expect(pool?.deskPrefix).toBe("desk-");
    expect(pool?.desks.map(({ name, health }) => [name, health])).toEqual([["work1", "ok"], ["work2", "ok"]]);
  });

  it("T457 新发现的仓只在返回值中列出，选定主干后才保存", async () => {
    const { git, mainRepo, commit } = harness.fixture;
    await mkdir(mainRepo("tools"));
    await git(mainRepo("tools"), "init", "--quiet", "-b", "dev");
    await commit(mainRepo("tools"), "a.txt", "a");
    const output = await register({ cacheDirNames: ["dist"] });
    expect(output).toMatchObject({ ok: true, needsDefaultRef: ["tools"], pool: { cacheDirNames: ["dist"] } });
    expect(output.pool?.repos.map(({ name }) => name)).toEqual(["backend", "frontend", "middleware"]);
    const chosen = { name: "tools", defaultRef: "refs/heads/dev" };
    expect((await register({ repos: [chosen] })).pool?.repos).toContainEqual(chosen);
  });

  it("T457 已保存的主干不存在时保持原值并提示", async () => {
    await register({ repos: [{ name: "frontend", defaultRef: "refs/heads/main" }] });
    const repo = harness.fixture.mainRepo("frontend");
    await harness.fixture.git(repo, "switch", "--quiet", "--detach");
    await harness.fixture.git(repo, "branch", "-D", "main");
    const output = await register();
    expect(output.pool?.repos).toContainEqual({ name: "frontend", defaultRef: "refs/heads/main" });
    expect(output.warnings).toContain("frontend 的基准分支 refs/heads/main 已不存在，请重新选择");
  });

  it("T490 标记缺失时重新注册会重建，并在 warnings 中说明", async () => {
    const owner = await text(ownerPath());
    await rm(ownerPath());
    const output = await register();
    expect(output).toMatchObject({ ok: true, warnings: ["归属文件缺失，已重新创建"] });
    expect(JSON.parse((await text(ownerPath())) ?? "")).toEqual(JSON.parse(owner ?? ""));
  });

  it("T490 标记缺失时可以用接管重建", async () => {
    await rm(ownerPath());
    await expect(takeover()).resolves.toEqual({ ok: true });
    await expect(register()).resolves.toMatchObject({ ok: true, warnings: [] });
  });

  it("T490 标记无法读取时返回 not_owner 与原因，接管后恢复", async () => {
    await writeFile(ownerPath(), "{");
    const output = await register();
    expect(output).toMatchObject({ ok: false, blockedReason: "not_owner", warnings: [expect.stringMatching(/./)] });
    await expect(text(ownerPath())).resolves.toBe("{");
    await expect(takeover()).resolves.toEqual({ ok: true });
    await expect(register()).resolves.toMatchObject({ ok: true });
  });
});

describe("非法入参", () => {
  beforeEach(() => use());

  const invalid: Array<[string, Partial<RpcInput<typeof registerPoolRpc>>]> = [
    ["项目名称只有空白", { name: "  " }],
    ["项目根目录为相对路径", { rootDir: "pool" }],
    ["项目根目录不存在", { rootDir: "/nonexistent/polydesk" }],
    ["主工作区不存在", { mainDeskName: "none" }],
    ["mainDeskName 含路径分隔符", { mainDeskName: "../work1" }],
    ["mainDeskName 以 . 开头（T459）", { mainDeskName: ".work" }],
    ["mainDeskName 以 .lock 结尾（T459）", { mainDeskName: "work.lock" }],
    ["deskPrefix 含路径分隔符", { deskPrefix: "a/b" }],
    ["deskPrefix 含空格（T459）", { deskPrefix: "my desk" }],
    ["cacheDirNames 含路径", { cacheDirNames: ["a/b"] }],
    ["cacheDirNames 为 .git", { cacheDirNames: [".git"] }],
    ["syncFiles 为绝对路径", { syncFiles: ["/etc/passwd"] }],
    ["syncFiles 含 ..", { syncFiles: ["../x"] }],
    ["syncFiles 位于仓库内（T459）", { syncFiles: ["frontend/README.md"] }],
    ["copyIgnoredFiles 含 ..", { copyIgnoredFiles: ["frontend/../../x"] }],
    ["copyIgnoredFiles 不在仓库内", { copyIgnoredFiles: ["none/.env"] }],
    ["repos 重名", { repos: [{ name: "frontend", defaultRef: "refs/heads/main" }, { name: "frontend", defaultRef: "refs/heads/main" }] }],
    ["repos 含主工作区下没有的仓", { repos: [{ name: "none", defaultRef: "refs/heads/main" }] }],
    ["基准分支以 - 开头（T459）", { repos: [{ name: "frontend", defaultRef: "--remotes" }] }],
    ["基准分支不是完整 ref（T459）", { repos: [{ name: "frontend", defaultRef: "origin/main" }] }],
    ["基准分支为 tag（T459）", { repos: [{ name: "frontend", defaultRef: "refs/tags/x" }] }],
    ["基准分支不存在（T459）", { repos: [{ name: "frontend", defaultRef: "refs/heads/none" }] }],
  ];

  it.each(invalid)("T458 新注册时拒绝且不写入任何内容：%s", async (_title, input) => {
    await harness.fixture.git(harness.fixture.mainRepo("frontend"), "tag", "x");
    const before = await written();
    await expect(register(input)).rejects.toThrow(/[\u4e00-\u9fff]/);
    await expect(written()).resolves.toEqual(before);
    expect(savedPools()).toEqual([]);
  });

  it("T459 不能用在 Git 引用中的名称，原因写明是哪一项，界面据此标出输入框", async () => {
    await expect(register({ deskPrefix: "my desk" })).rejects.toThrow("工作区名称前缀的值「my desk」无效：不能用在 Git 引用中");
    await expect(register({ mainDeskName: ".work" })).rejects.toThrow("主工作区目录名的值「.work」无效：不能用在 Git 引用中");
  });

  it("T458 修改设置时同样全部拒绝，registry.json 字节不变", async () => {
    await harness.registerPool();
    await harness.fixture.git(harness.fixture.mainRepo("frontend"), "tag", "x");
    const before = await written();
    // 已注册的书桌池沿用保存的主目录名，不存在的新名称只是提示
    for (const [title, input] of invalid.filter(([name]) => name !== "主工作区不存在")) {
      await expect(register(input), title).rejects.toThrow(/[\u4e00-\u9fff]/);
    }
    await expect(written()).resolves.toEqual(before);
  });

  it("T458 主目录本身是 Git 仓，或其中没有子仓时拒绝", async () => {
    await mkdir(harness.deskPath("empty"));
    await expect(register({ mainDeskName: "empty" })).rejects.toThrow("主工作区中未找到 Git 仓库");
    await harness.fixture.git(harness.fixture.mainDesk, "init", "--quiet");
    await expect(register()).rejects.toThrow("它本身是一个 Git 仓库");
    await expect(text(ownerPath())).resolves.toBeNull();
  });

  it("T459 经 symlink 的另一路径注册时更新原书桌池，保存的路径不变", async () => {
    const { id } = await harness.registerPool();
    const alias = path.join(harness.fixture.root, "alias");
    await symlink(harness.fixture.rootDir, alias);
    await expect(register({ rootDir: alias, cacheDirNames: ["dist"] })).resolves.toMatchObject({
      ok: true, pool: { id, rootDir: harness.fixture.rootDir, cacheDirNames: ["dist"] },
    });
    expect(savedPools()).toHaveLength(1);
  });

  it("T459 syncFiles 的父目录是指向子仓的 symlink 时拒绝", async () => {
    await symlink("frontend", path.join(harness.fixture.mainDesk, "shared"));
    await expect(register({ syncFiles: ["shared/AGENTS.md"] })).rejects.toThrow(/shared\/AGENTS\.md/);
    await expect(text(ownerPath())).resolves.toBeNull();
  });
});

it("T478 子仓含已初始化的 submodule 时提示不支持拆除，仍可注册", async () => {
  await use({ repos: [{ name: "frontend" }, { name: "lib" }] });
  const { git, mainRepo, bare } = harness.fixture;
  await git(mainRepo("frontend"), "submodule", "--quiet", "add", bare("lib"), "lib");
  const output = await register();
  expect(output.ok).toBe(true);
  expect(output.discoveredRepos.map(({ name, hasSubmodules }) => [name, hasSubmodules])).toEqual([["frontend", true], ["lib", false]]);
  expect(output.warnings).toEqual([expect.stringMatching(/^frontend 含已初始化的 submodule：.*不支持删除/)]);
});

describe("归属与注销", () => {
  beforeEach(() => use());

  it("T489 标记属于其他 registryId 时返回 not_owner 且不改动，接管后可以注册", async () => {
    await giveToOther();
    const before = await written();
    await expect(register()).resolves.toEqual({
      ok: false, discoveredRepos: [], needsDefaultRef: [], blockedReason: "not_owner", warnings: [expect.stringContaining("other-registry")],
    });
    await expect(written()).resolves.toEqual(before);
    await expect(takeover()).resolves.toEqual({ ok: true, previousRegistryId: "other-registry" });
    await expect(takeover()).resolves.toEqual({ ok: true });
    await expect(register()).resolves.toMatchObject({ ok: true, warnings: [] });
  });

  it("T489 没有确认或确认的书桌与现有不同时返回 desks_exist，不改动任何内容", async () => {
    const { id } = await harness.registerPool();
    await harness.seedDesk("work2");
    await harness.seedDesk("work3");
    const before = await written();
    for (const confirmed of [undefined, [], ["work2"], ["work2", "work3", "work4"]]) {
      await expect(unregister(id, confirmed)).resolves.toEqual({ ok: false, needsConfirm: ["desks_exist"], desks: ["work2", "work3"] });
    }
    await expect(written()).resolves.toEqual(before);
  });

  it("T489 确认后只删除记录与标记，书桌目录、worktree 登记与可恢复提交不变", async () => {
    const { id } = await harness.registerPool();
    await harness.seedDesk("work2");
    const { git, mainRepo, rootDir } = harness.fixture;
    await git(mainRepo("frontend"), "update-ref", "refs/polydesk/rescue/work2/20260101T000000000Z", "HEAD");
    const state = async () => ({
      entries: (await readdir(rootDir, { recursive: true })).filter((entry) => entry !== ".polydesk-owner.json").sort(),
      worktrees: await git(mainRepo("frontend"), "worktree", "list", "--porcelain"),
      refs: await git(mainRepo("frontend"), "for-each-ref"),
    });
    const before = await state();
    await expect(unregister(id, ["work2"])).resolves.toEqual({ ok: true });
    await expect(state()).resolves.toEqual(before);
    await expect(text(ownerPath())).resolves.toBeNull();
    await expect(harness.call(listPoolsRpc, {})).resolves.toEqual({ pools: [], backups: [] });
    await expect(unregister(id)).rejects.toThrow("项目不存在");
  });

  it("T489 标记缺失时仍可注销；属于其他 registryId 时拒绝，且不删除对方的标记", async () => {
    const first = await harness.registerPool();
    await rm(ownerPath());
    await expect(unregister(first.id)).resolves.toEqual({ ok: true });
    const second = await harness.registerPool();
    await giveToOther();
    const before = await written();
    await expect(unregister(second.id)).resolves.toEqual({ ok: false, blockedReason: "not_owner" });
    await expect(written()).resolves.toEqual(before);
  });

  it("T489 Git 低于 2.38 时注册、接管与注销都返回 git_too_old，不写入", async () => {
    const { id } = await harness.registerPool();
    const before = await written();
    useOldGit();
    await expect(register({ cacheDirNames: ["dist"] })).resolves.toEqual({
      ok: false, discoveredRepos: [], needsDefaultRef: [], blockedReason: "git_too_old", warnings: [expect.stringContaining("git version 2.37.0")],
    });
    await expect(takeover()).resolves.toEqual({ ok: false, blockedReason: "git_too_old" });
    await expect(unregister(id)).resolves.toEqual({ ok: false, blockedReason: "git_too_old" });
    await expect(written()).resolves.toEqual(before);
  });

  it("T487 有书桌忙时注销返回 desk_busy 与 jobId，释放后可以注销", async () => {
    const { id } = await harness.registerPool();
    await harness.seedDesk("work2");
    const before = await written();
    const lease = harness.deps.deskLocks.tryAcquire(`${id}/work2`, { operation: "reset", signature: "reset" });
    await expect(unregister(id, ["work2"])).resolves.toEqual({ ok: false, blockedReason: "desk_busy" });
    lease?.setJobId("job-1");
    await expect(unregister(id, ["work2"])).resolves.toEqual({ ok: false, blockedReason: "desk_busy", activeJobId: "job-1" });
    await expect(written()).resolves.toEqual(before);
    lease?.release();
    await expect(unregister(id, ["work2"])).resolves.toEqual({ ok: true });
  });

  it("总目录已不存在时仍可注销", async () => {
    const { id } = await harness.registerPool();
    await rename(harness.fixture.rootDir, `${harness.fixture.rootDir}.moved`);
    await expect(unregister(id)).resolves.toEqual({ ok: true });
    expect(savedPools()).toEqual([]);
  });

  it("registry.json 不可读时接管与注销返回 registry_error，标记不变", async () => {
    const { id } = await harness.registerPool();
    await writeFile(registryPath(), "{");
    await harness.restart();
    const before = await written();
    await expect(takeover()).resolves.toEqual({ ok: false, blockedReason: "registry_error" });
    await expect(unregister(id)).resolves.toEqual({ ok: false, blockedReason: "registry_error" });
    await expect(written()).resolves.toEqual(before);
  });
});

describe("知识引擎与来源", () => {
  const HINT = "可以开启";
  const initMain = (): Promise<string | undefined> => mkdir(path.join(harness.fixture.mainDesk, ".workflow"), { recursive: true });
  /** 建一个来源目录，默认已初始化 Maestro。 */
  async function source(name: string, ready = true): Promise<{ name: string; path: string }> {
    const target = path.join(harness.fixture.root, "sources", name);
    await mkdir(ready ? path.join(target, ".workflow") : target, { recursive: true });
    return { name, path: target };
  }

  beforeEach(() => use());

  it("只在传入时写这两个字段，未传时保持原值", async () => {
    await register();
    const saved = async () => JSON.parse((await text(registryPath())) ?? "").pools[0];
    expect(await saved()).not.toHaveProperty("knowledgeEngine");
    expect(await saved()).not.toHaveProperty("knowledgeSources");
    const old = await source("old");
    const output = await register({ knowledgeEngine: "maestro", knowledgeSources: [{ name: "old", path: `${old.path}/` }] });
    expect(output).toMatchObject({ ok: true, warnings: [], pool: { knowledgeEngine: "maestro", knowledgeSources: [old] } });
    await register({ deskPrefix: "desk" });
    expect(await saved()).toMatchObject({ deskPrefix: "desk", knowledgeEngine: "maestro", knowledgeSources: [old] });
    await register({ knowledgeEngine: "none", knowledgeSources: [] });
    expect(await saved()).toMatchObject({ knowledgeEngine: "none", knowledgeSources: [] });
  });

  it("新注册时一并保存", async () => {
    const old = await source("old");
    const output = await register({ knowledgeEngine: "maestro", knowledgeSources: [old] });
    expect(output).toMatchObject({ ok: true, warnings: [], pool: { knowledgeEngine: "maestro", knowledgeSources: [old] } });
  });

  it("主书桌有 .workflow 而没有开启时返回 maestroDetected，不放进 warnings", async () => {
    await initMain();
    for (const input of [{}, { knowledgeEngine: "none" as const }]) {
      const output = await register(input);
      expect(output).toMatchObject({ ok: true, maestroDetected: true, warnings: [] });
      expect(output.warnings.join()).not.toContain(HINT);
    }
  });

  it("已开启，或主书桌没有 .workflow 时，输出中没有 maestroDetected", async () => {
    expect(await register()).not.toHaveProperty("maestroDetected", true);
    await initMain();
    const output = await register({ knowledgeEngine: "maestro" });
    expect(output.ok).toBe(true);
    expect(output.maestroDetected).toBeUndefined();
  });

  it("不合法的来源被拒绝，没有写入任何内容", async () => {
    await register();
    await harness.seedDesk("work2");
    const [one, two] = [await source("one"), await source("two")];
    const linked = path.join(harness.fixture.root, "linked");
    await symlink(one.path, linked);
    const file = path.join(harness.fixture.root, "file");
    await writeFile(file, "");
    const before = await written();
    for (const [knowledgeSources, reason] of [
      [[{ name: "Main", path: one.path }], "名称不能是 main 或 current"],
      [[{ name: "a b", path: one.path }], "名称只能含"],
      [[one, { ...two, name: "one" }], "知识来源 one 重复"],
      [[{ name: "one", path: "sources/one" }], "必须是绝对路径"],
      [[{ name: "one", path: `${one.path}-gone` }], "目录不存在"],
      [[{ name: "one", path: file }], "目录不存在"],
      [[one, { name: "two", path: linked }], "知识来源 two 与 one 是同一个目录"],
      [[{ name: "one", path: harness.deskPath("work1") }], "是本项目的工作区"],
      [[{ name: "one", path: harness.deskPath("work2") }], "是本项目的工作区"],
    ] as const) {
      await expect(register({ knowledgeEngine: "maestro", knowledgeSources: [...knowledgeSources] }), reason).rejects.toThrow(reason);
    }
    await expect(register({ syncFiles: ["polydesk_board.md"] })).rejects.toThrow("属于旧版 PolyDesk 的任务文件");
    await expect(written()).resolves.toEqual(before);
  });

  it("来源没有 .workflow 时只警告", async () => {
    const plain = await source("plain", false);
    const output = await register({ knowledgeSources: [plain] });
    expect(output).toMatchObject({ ok: true, pool: { knowledgeSources: [plain] } });
    expect(output.warnings).toEqual([expect.stringMatching(/^知识来源 plain 的目录中没有 \.workflow\//)]);
  });

  it("主书桌或来源的 .workflow 读取失败时按没有处理，注册与保存仍成功", async () => {
    const plain = await source("plain", false);
    for (const dir of [harness.fixture.mainDesk, plain.path]) await symlink(".workflow", path.join(dir, ".workflow"));
    const output = await register();
    expect(output).toMatchObject({ ok: true, warnings: [] });
    expect(output.maestroDetected).toBeUndefined();
    const saved = await register({ knowledgeSources: [plain] });
    expect(saved).toMatchObject({ ok: true, pool: { knowledgeSources: [plain] } });
    expect(saved.warnings).toEqual([expect.stringMatching(/^知识来源 plain 的目录中没有 \.workflow\/ 或无法读取/)]);
  });

  it("只改来源的名称时，说明已有书桌要先去掉旧名称再重跑扩容", async () => {
    await register();
    await harness.seedDesk("work2");
    const [one, two] = [await source("one"), await source("two")];
    await register({ knowledgeEngine: "maestro", knowledgeSources: [one] });
    const renamed = "知识来源 one 改名为 uno：已有工作区（work2）要先在工作区中执行 maestro workspace unlink one，再对其编号执行一次「新建工作区」，才会按新名称链接";
    const uno = { ...one, name: "uno" };
    expect((await register({ knowledgeSources: [uno] })).warnings).toEqual([renamed]);
    await register({ knowledgeSources: [one] });
    expect((await register({ knowledgeSources: [uno, two] })).warnings).toEqual([renamed, "已有工作区（work2）需要对其编号执行一次「新建工作区」才会链接"]);
  });

  it("有分身书桌时，开启、新增与移除来源都说明对已有书桌的影响", async () => {
    await register();
    for (const desk of ["work2", "work3"]) await harness.seedDesk(desk);
    const [one, two] = [await source("one"), await source("two")];
    const rerun = "已有工作区（work2、work3）需要对其编号执行一次「新建工作区」才会链接";
    const unlink = (name: string): string => `已有工作区上的链接不会自动删除，需要时在该工作区执行 maestro workspace unlink ${name}`;
    const warnings = async (input: Parameters<typeof register>[0]): Promise<string[]> => (await register(input)).warnings;
    expect(await warnings({ knowledgeSources: [one] })).toEqual([]);
    expect(await warnings({ knowledgeEngine: "maestro" })).toEqual([rerun]);
    expect(await warnings({ knowledgeEngine: "maestro" })).toEqual([]);
    expect(await warnings({ knowledgeSources: [one, two] })).toEqual([rerun]);
    expect(await warnings({ knowledgeSources: [two] })).toEqual([unlink("one")]);
    expect(await warnings({ knowledgeSources: [{ name: "two", path: one.path }] })).toEqual([unlink("two"), rerun]);
  });

  it("开启后不生成任务文件，也没有 warnings", async () => {
    await register();
    expect(await register({ knowledgeEngine: "maestro" })).toMatchObject({ ok: true, warnings: [] });
    for (const name of [BOARD_FILE, SLOT_FILE]) expect(await text(path.join(harness.fixture.mainDesk, name))).toBeNull();
  });
});

describe("代码索引", () => {
  beforeEach(() => use());

  it.each([
    ["移除项目", "项目已移除，已停止", (poolId: string) => unregister(poolId, ["work2"])],
    ["改为不使用 Maestro", "项目已不使用 Maestro，已停止", () => register({ knowledgeEngine: "none" })],
  ])("%s时停止，返回时已经结束，写明原因", async (_title, message, act) => {
    await register({ knowledgeEngine: "maestro" });
    const [{ id }] = savedPools();
    await harness.seedDesk("work2");
    await mkdir(path.join(harness.deskPath("work2"), ".workflow"));
    const { maestro } = harness.deps;
    harness.deps.maestro = {
      ...maestro,
      run: (args, options) => (args[0] !== "kg" ? maestro.run(args, options) : new Promise((resolve) => {
        options.signal?.addEventListener("abort", () => resolve({ ok: false, code: null, stdout: "", stderr: "", timedOut: false, message: "已终止" }));
      })),
    };
    await harness.deps.codeIndex.request(savedPools()[0].id, ["work2"]);
    const [jobId] = harness.deps.jobs.running(id);
    const status = () => harness.deps.jobs.get(jobId)?.steps[0].status;
    await vi.waitFor(() => expect(status()).toBe("running"), 5_000);
    expect(await act(id)).toMatchObject({ ok: true });
    expect(harness.deps.jobs.get(jobId)?.steps[0]).toMatchObject({ status: "done", message });
  });
});
