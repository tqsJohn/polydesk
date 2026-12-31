import { mkdir, rename, symlink } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listBranchesRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../../test/support/harness";

let harness: Harness;
afterEach(() => harness.cleanup());

async function use(options?: Parameters<typeof createHarness>[0], pool?: Parameters<Harness["registerPool"]>[0]): Promise<void> {
  harness = await createHarness(options);
  await harness.registerPool(pool);
  await harness.seedDesk("work2");
  await harness.seedDesk("work3");
}
const git = (cwd: string, ...args: string[]): Promise<string> => harness.fixture.git(cwd, ...args);
const main = (repo: string): string => harness.fixture.mainRepo(repo);
const at = (desk: string, repo: string): string => path.join(harness.deskPath(desk), repo);
const list = (desk = "work2") => harness.call(listBranchesRpc, { workspaceDir: harness.deskPath(desk) });
const fetchMain = (repo: string): Promise<string> => git(main(repo), "fetch", "--quiet", "--prune");
const committedAt = expect.any(String);

describe("listBranches", () => {
  it("合并本地与远端的分支，不列基准分支，最近提交的在前；只执行读取命令", async () => {
    await use();
    await git(main("frontend"), "branch", "old");
    await harness.fixture.commitRemote("frontend", "feat/a");
    await fetchMain("frontend");
    // 提交时间的精度为秒，另造一个时间更早的提交
    const early = await git(main("frontend"), "-c", "alias.early=!GIT_COMMITTER_DATE='2020-01-01T00:00:00Z' git commit-tree HEAD^{tree} -m early", "early");
    await git(main("frontend"), "branch", "early", early);
    const before = harness.gitCalls().length;
    const { repos, blockedReason } = await list();
    expect(blockedReason).toBeUndefined();
    expect(repos.map(({ repo, remote }) => [repo, remote])).toEqual([["backend", "origin"], ["frontend", "origin"], ["middleware", "origin"]]);
    expect(repos[0].branches).toEqual([]);
    const branches = repos[1].branches;
    expect(branches.map(({ name }) => name).toSorted()).toEqual(["early", "feat/a", "old"]);
    expect(branches.at(-1)).toMatchObject({ name: "early", committedAt: "2020-01-01T00:00:00.000Z" });
    const times = branches.map((branch) => branch.committedAt);
    expect(times).toEqual(times.toSorted().reverse());
    const commands = new Set(harness.gitCalls().slice(before).map(({ args }) => args[0]));
    expect([...commands].sort()).toEqual(["for-each-ref", "remote", "rev-parse", "worktree"]);
  });

  it("写明占用：别的工作区写名称，项目之外的只写路径，自己占着的不算", async () => {
    await use();
    const outside = path.join(harness.fixture.root, "outside");
    await git(main("frontend"), "worktree", "add", "--quiet", "-b", "ext", outside);
    await git(at("work3", "frontend"), "switch", "--quiet", "-c", "theirs");
    await git(at("work2", "frontend"), "switch", "--quiet", "-c", "own");
    await git(main("frontend"), "switch", "--quiet", "-c", "in-main");
    const branches = (await list()).repos[1].branches.toSorted((left, right) => left.name.localeCompare(right.name));
    const item = (name: string, occupied: object) => ({ name, committedAt, ...occupied });
    expect(branches).toEqual([
      item("ext", { occupiedPath: outside }),
      item("in-main", { occupiedByDesk: "work1", occupiedPath: main("frontend") }),
      item("own", {}),
      item("theirs", { occupiedByDesk: "work3", occupiedPath: at("work3", "frontend") }),
    ]);
  });

  it("总目录经 symlink 访问时，也能写出占用的是哪个工作区", async () => {
    await use();
    await git(at("work3", "frontend"), "switch", "--quiet", "-c", "theirs");
    const moved = path.join(harness.fixture.root, "moved");
    await rename(harness.fixture.rootDir, moved);
    await symlink(moved, harness.fixture.rootDir);
    await git(path.join(moved, "work1", "frontend"), "worktree", "repair", path.join(moved, "work2", "frontend"), path.join(moved, "work3", "frontend"));
    expect((await list()).repos[1].branches).toEqual([
      { name: "theirs", committedAt, occupiedByDesk: "work3", occupiedPath: path.join(moved, "work3", "frontend") },
    ]);
  });

  it("基准是 dev 而 origin/HEAD 指向 main：去掉的是 dev，main 照常列出", async () => {
    harness = await createHarness({ repos: [{ name: "frontend" }] });
    await harness.fixture.commitRemote("frontend", "dev");
    await fetchMain("frontend");
    await harness.registerPool({ repos: [{ name: "frontend", defaultRef: "refs/remotes/origin/dev" }] });
    await harness.seedDesk("work2");
    expect(await git(main("frontend"), "symbolic-ref", "refs/remotes/origin/HEAD")).toBe("refs/remotes/origin/main");
    expect((await list()).repos[0].branches.map(({ name }) => name)).toEqual(["main"]);
  });

  it("基准是本地分支时没有 remote，只列本地分支", async () => {
    await use({ repos: [{ name: "frontend", remote: false }] }, { repos: [{ name: "frontend", defaultRef: "refs/heads/main" }] });
    await git(main("frontend"), "branch", "feat/a");
    expect((await list()).repos).toEqual([{ repo: "frontend", branches: [{ name: "feat/a", committedAt }] }]);
  });

  it("读不到的仓写明原因，不当作没有分支，其他仓照常列出", async () => {
    await use();
    await git(main("backend"), "branch", "feat/a");
    await mkdir(path.join(main("frontend"), ".git/BISECT_START"));
    const { repos } = await list();
    expect(repos[0].branches).toHaveLength(1);
    expect(repos[1]).toEqual({ repo: "frontend", checkMessage: expect.stringContaining("BISECT_START"), branches: [] });
    expect(repos[2]).not.toHaveProperty("checkMessage");
  });

  it("registry 不可读时返回原因；不是工作区时抛错", async () => {
    await use();
    await expect(harness.call(listBranchesRpc, { workspaceDir: harness.fixture.root })).rejects.toThrow("PolyDesk 中没有这个工作区");
    const file = path.join(harness.dataDir, "registry.json");
    await rename(file, `${file}.bak`);
    await mkdir(file);
    await harness.restart();
    expect(await list()).toEqual({ blockedReason: "registry_error", repos: [] });
  });
});
