// 自动 gc 会执行 git worktree prune，清掉暂时移走的书桌的登记，其中的 detached 提交随之失去保管。
// 对照用例不带插件附加的参数，说明夹具确实会触发自动 gc；不成立时其余用例没有意义。
// 触发条件（objects/17 的文件数、登记的修改时间）来自 Git 2.43.0。
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expandPoolRpc, fetchAllRpc, removeDeskRpc, resetDeskRpc, startTaskRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../support/harness";

const REF = "refs/remotes/origin/main";
/** 用户自己避免自动 gc 的写法，只用于在操作之前把提交取到本地。 */
const NO_GC = ["-c", "maintenance.auto=false"];
const DAY_MS = 24 * 60 * 60 * 1000;

interface GcFixture {
  harness: Harness;
  poolId: string;
  mainRepo: string;
  git(cwd: string, ...args: string[]): Promise<string>;
  /** work8 中没有推送、也不在任何分支上的提交。 */
  sha: string;
  isRegistered(): Promise<boolean>;
  bringBack(): Promise<void>;
}

let current: Harness | null = null;
afterEach(async () => {
  await current?.cleanup();
  current = null;
});

/** 重新克隆 frontend 主仓，文件内容按需补取。 */
async function usePartialClone({ fixture }: Harness): Promise<void> {
  const bare = fixture.bare("frontend");
  await fixture.git(bare, "config", "uploadpack.allowFilter", "true");
  await fixture.git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  await rm(fixture.mainRepo("frontend"), { recursive: true });
  await fixture.git(fixture.mainDesk, "clone", "--quiet", "--filter=blob:none", `file://${bare}`, fixture.mainRepo("frontend"));
}

/** Git 以 objects/17 中的文件数估计松散对象总数，所以只需要写入对象名以 17 开头的。 */
async function addLooseObjects({ fixture }: Harness, mainRepo: string, count: number): Promise<void> {
  const file = path.join(fixture.root, "loose-object");
  let written = 0;
  for (let serial = 0; written < count; serial += 1) {
    const content = `loose ${serial}\n`;
    const name = createHash("sha1").update(`blob ${content.length}\0${content}`).digest("hex");
    if (!name.startsWith("17")) continue;
    await writeFile(file, content);
    expect(await fixture.git(mainRepo, "hash-object", "-w", file)).toBe(name);
    written += 1;
  }
}

/** 登记名由 Git 决定（重名时加序号），所以按 gitdir 文件的内容查找。 */
async function findRegistration(mainRepo: string, deskRepo: string): Promise<string> {
  const root = path.join(mainRepo, ".git", "worktrees");
  for (const name of await readdir(root)) {
    const gitdir = await readFile(path.join(root, name, "gitdir"), "utf8");
    if (gitdir.trim() === path.join(deskRepo, ".git")) return path.join(root, name);
  }
  throw new Error(`没有找到 ${deskRepo} 的登记`);
}

async function makeOld(directory: string, days: number): Promise<void> {
  const time = new Date(Date.now() - days * DAY_MS);
  const entries = await readdir(directory, { recursive: true });
  for (const entry of [...entries.map((name) => path.join(directory, name)), directory]) await utimes(entry, time, time);
}

/** work2、work3 正常，work8 的目录已暂时移走且登记超过 3 个月，frontend 主仓达到自动 gc 的阈值。 */
async function makeGcFixture(partial: boolean): Promise<GcFixture> {
  const harness = await createHarness();
  current = harness;
  const { fixture } = harness;
  const git = fixture.git;
  if (partial) await usePartialClone(harness);
  const mainRepo = fixture.mainRepo("frontend");
  const { id: poolId } = await harness.registerPool();
  for (const desk of ["work2", "work3", "work8"]) await harness.seedDesk(desk);

  const deskRepo = path.join(harness.deskPath("work8"), "frontend");
  const sha = await fixture.commit(deskRepo, "detached.txt", "only in work8\n");
  const registration = await findRegistration(mainRepo, deskRepo);
  const away = path.join(fixture.root, "away");
  await mkdir(away);
  await rename(harness.deskPath("work8"), path.join(away, "work8"));

  await git(mainRepo, "config", "gc.auto", "1");
  await git(mainRepo, "config", "gc.autoDetach", "false"); // 同步执行，命令返回时 gc 已经结束
  await addLooseObjects(harness, mainRepo, 3);
  await makeOld(registration, 100);

  return {
    harness, poolId, mainRepo, git, sha,
    isRegistered: async () => (await git(mainRepo, "worktree", "list", "--porcelain")).split("\n").includes(`worktree ${deskRepo}`),
    bringBack: () => rename(path.join(away, "work8"), harness.deskPath("work8")),
  };
}

const KINDS: Array<[string, boolean]> = [["普通仓", false], ["部分克隆", true]];

describe("T472 对照：不带插件附加的参数", () => {
  it("T472 对照：不带三个 -c 参数的 git fetch 会清掉 work8 的登记（普通仓）", async () => {
    const { harness, mainRepo, git, isRegistered } = await makeGcFixture(false);
    await harness.fixture.commitRemote("frontend");
    expect(await isRegistered()).toBe(true);
    await git(mainRepo, "fetch", "--quiet", "origin");
    expect(await isRegistered()).toBe(false);
  });

  // 与部分克隆的正式用例次序相同：先提前 fetch，之后的 fetch 没有新内容，仍会触发自动 gc
  it("T472 对照：不带三个 -c 参数的 git fetch 会清掉 work8 的登记（部分克隆，已提前 fetch）", async () => {
    const { harness, mainRepo, git, isRegistered } = await makeGcFixture(true);
    await harness.fixture.commitRemote("frontend");
    await git(mainRepo, ...NO_GC, "fetch", "--quiet", "origin");
    expect(await isRegistered()).toBe(true);
    await git(mainRepo, "fetch", "--quiet", "origin");
    expect(await isRegistered()).toBe(false);
  });
});

// ---- 正式用例 ----

type Operation = (fixture: GcFixture) => Promise<string | undefined>;

const headsOf = ({ harness, git }: GcFixture, desk: string) =>
  Promise.all(["backend", "frontend", "middleware"].map(async (repo) => ({
    repo, headSha: await git(path.join(harness.deskPath(desk), repo), "rev-parse", "HEAD"),
  })));

const fetchAll = async ({ harness }: GcFixture, desk: string) =>
  (await harness.call(fetchAllRpc, { workspaceDir: harness.deskPath(desk) })).jobId;

/** checksOut 表示会检出新提交，在部分克隆中需要补取文件内容。 */
const OPERATIONS: Array<{ name: string; checksOut: boolean; run: Operation }> = [
  { name: "fetch-all", checksOut: false, run: (fixture) => fetchAll(fixture, "work2") },
  {
    name: "expand 建 work9",
    checksOut: true,
    run: async ({ harness, poolId }) => (await harness.call(expandPoolRpc, { poolId, startIndex: 9, endIndex: 9 })).jobId,
  },
  {
    name: "start-task 于 work2",
    checksOut: true,
    run: async ({ harness }) =>
      (await harness.call(startTaskRpc, {
        workspaceDir: harness.deskPath("work2"), mode: "new", branchName: "feat/gc", repos: ["frontend"],
      })).jobId,
  },
  {
    name: "reset work2",
    checksOut: true,
    run: async (fixture) =>
      (await fixture.harness.call(resetDeskRpc, {
        workspaceDir: fixture.harness.deskPath("work2"), confirmedHeads: await headsOf(fixture, "work2"),
      })).jobId,
  },
  {
    // 与界面的次序相同：先 fetch 再拆除
    name: "remove work3",
    checksOut: false,
    run: async (fixture) => {
      const fetched = await fetchAll(fixture, "work3");
      if (fetched === undefined) throw new Error("fetch-all 没有启动");
      expect((await fixture.harness.waitJob(fetched)).status).toBe("succeeded");
      return (await fixture.harness.call(removeDeskRpc, {
        poolId: fixture.poolId, deskName: "work3", confirmedHeads: await headsOf(fixture, "work3"),
      })).jobId;
    },
  },
];

/** 把新提交取到本地而不取文件内容，返回新增文件的对象名。 */
async function fetchWithoutBlob({ harness, mainRepo, git }: GcFixture, commit: string): Promise<string> {
  const added = await git(harness.fixture.bare("frontend"), "diff-tree", "-r", "--no-commit-id", "--diff-filter=A", commit);
  const [, , , blob] = added.split(/\s+/);
  await git(mainRepo, ...NO_GC, "fetch", "--quiet", "origin"); // 不带该参数会先清掉 work8 的登记
  return blob;
}

/** 不能用 cat-file -e 判断：它自己会触发补取，结果总是存在。 */
const isMissingBlob = async ({ git, mainRepo }: GcFixture, blob: string): Promise<boolean> =>
  (await git(mainRepo, "rev-list", "--objects", "--missing=print", REF)).split("\n").includes(`?${blob}`);

describe.each(KINDS)("T472 %s", (kind, partial) => {
  const table = OPERATIONS.map((operation) => [operation.name, operation] as const);

  it.each(table)(`T472 ${kind}：%s 后 work8 的登记与提交仍在，移回后可用`, async (_name, { run, checksOut }) => {
    const fixture = await makeGcFixture(partial);
    const { harness, mainRepo, git, sha } = fixture;
    const latest = await harness.fixture.commitRemote("frontend");
    const blob = partial && checksOut ? await fetchWithoutBlob(fixture, latest) : null;
    if (blob !== null) expect(await isMissingBlob(fixture, blob)).toBe(true);
    expect(await fixture.isRegistered()).toBe(true);

    const jobId = await run(fixture);
    if (jobId === undefined) throw new Error("操作没有启动");
    expect((await harness.waitJob(jobId)).status).toBe("succeeded");
    expect(await git(mainRepo, "rev-parse", REF)).toBe(latest);
    if (blob !== null) expect(await isMissingBlob(fixture, blob)).toBe(false);

    expect(await fixture.isRegistered()).toBe(true);
    await git(mainRepo, "cat-file", "-e", sha); // 从未推送，不会被补取
    await fixture.bringBack();
    const deskRepo = path.join(harness.deskPath("work8"), "frontend");
    expect(await git(deskRepo, "status", "--porcelain")).toBe("");
    expect(await git(deskRepo, "rev-parse", "HEAD")).toBe(sha);
  });
});
