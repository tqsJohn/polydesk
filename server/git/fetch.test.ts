import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rename, stat, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGitFixture, type GitFixture } from "../../test/support/git-fixture";
import { createKeyedQueue } from "../locks";
import type { FetchTarget, GitFetcher, GitRepo, GitRunner } from "../types";
import { createGitFetcher, exclusionArgs, fetchWarnings, isCovered, planFetch, selectRemote, trunkRemote } from "./fetch";
import { createGitRunner } from "./run";

// 只为了能在读取 FETCH_HEAD 的过程中插入一次 fetch，默认仍是真实的 stat
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

const ORIGIN_MAIN = "refs/remotes/origin/main";
const DEFAULT_REFSPEC = "+refs/heads/*:refs/remotes/origin/*";
const FIXED_ARGS = ["fetch", "--prune", "--no-prune-tags", "--no-tags", "--no-recurse-submodules", "--refmap=", "origin", DEFAULT_REFSPEC];

describe("排除项", () => {
  it.each<[string, string, string[]]>([
    ["R408", "+refs/heads/*:refs/remotes/origin/*", []],
    ["R408", "+refs/pull/*/head:refs/remotes/origin/pr/*", ["^refs/heads/pr/*"]],
    ["R408", "refs/pull/*/head:refs/remotes/origin/pr/*", ["^refs/heads/pr/*"]],
    ["R408", "+refs/pull/1/head:refs/remotes/origin/pr/1", ["^refs/heads/pr/1"]],
    ["R408", "+refs/heads/main:refs/remotes/origin/trunk", ["^refs/heads/trunk"]],
    ["R408", "+refs/*:refs/remotes/origin/*", ["^refs/heads/*"]],
    ["R409", "main:refs/remotes/origin/main", []],
    ["R409", "heads/main:remotes/origin/main", []],
    ["R409", "+HEAD:refs/remotes/origin/HEAD", ["^refs/heads/HEAD"]],
    ["R408", "^refs/heads/archive/*", ["^refs/heads/archive/*"]],
    ["R408", "^archive/x", ["^archive/x"]],
    ["R408", "+refs/tags/*:refs/tags/*", []],
    ["R408", "+refs/heads/x:refs/heads/x", []],
    ["R408", "+refs/heads/*:refs/remotes/fork/*", []],
    ["R408", "+refs/remotes/*:refs/remotes/*", ["^refs/heads/*"]],
    ["R408", "+refs/*:refs/*", ["^refs/heads/*"]],
    ["R408", "refs/svn/*:refs/remotes/ori*", ["^refs/heads/*"]],
    ["R409", "+refs/remotes/*:remotes/*", ["^refs/heads/*"]],
    ["R408", "main", []],
    ["R409", "+pull/1/head:refs/remotes/origin/pull/1/head", []],
    ["R409", "+pull/1/head:refs/remotes/origin/pr/1", ["^refs/heads/pr/1"]],
  ])("%s %s → %j", (_rule, refspec, expected) => {
    expect(exclusionArgs("origin", [refspec])).toEqual(expected);
  });

  it("R408 多条 refspec 保持原顺序，不去重，跳过空串与空目标", () => {
    const refspecs = ["^refs/heads/b", "", "+refs/pull/*/head:refs/remotes/origin/pr/*", "+refs/x:refs/remotes/origin/", "^refs/heads/b", DEFAULT_REFSPEC];
    expect(exclusionArgs("origin", refspecs)).toEqual(["^refs/heads/b", "^refs/heads/pr/*", "^refs/heads/b"]);
  });

  it("R408 远端名含 / 时只处理该远端的目标", () => {
    const refspecs = ["+refs/pull/*/head:refs/remotes/team/up/pr/*", "+refs/pull/*/head:refs/remotes/team/pr/*"];
    expect(exclusionArgs("team/up", refspecs)).toEqual(["^refs/heads/pr/*"]);
  });

  it.each<[string, string, boolean]>([
    ["^refs/heads/*", "refs/heads/main", true],
    ["^refs/heads/pr/*", "refs/heads/main", false],
    ["^refs/heads/main", "refs/heads/main", true],
    ["^refs/heads/main", "refs/heads/main2", false],
    ["^main", "refs/heads/main", false],
    ["^refs/heads/m*n", "refs/heads/main", true],
    ["^refs/heads/ma*ain", "refs/heads/main", false],
  ])("R410 排除项 %s 覆盖 %s：%s", (exclusion, branchRef, expected) => {
    expect(isCovered(["^refs/heads/other", exclusion], branchRef)).toBe(expected);
  });
});

describe("远端选择", () => {
  it.each<[string[], string, string]>([
    [["origin"], ORIGIN_MAIN, "origin"],
    [["fork", "origin"], ORIGIN_MAIN, "origin"],
    [["origin", "origin2"], ORIGIN_MAIN, "origin"],
    [["origin", "team/up"], "refs/remotes/team/up/main", "team/up"],
    [["team/up"], "refs/remotes/team/up/release/1.0", "team/up"],
  ])("R410 %j 与 %s → %s", (remotes, defaultRef, remote) => {
    expect(selectRemote(remotes, defaultRef)).toEqual({ ok: true, remote });
  });

  it.each<[string[], string, string]>([
    [[], ORIGIN_MAIN, `基准分支 ${ORIGIN_MAIN} 对不上唯一的远端，请在设置中点「重新扫描仓库」，为该仓库重新选择基准分支`],
    [["fork"], ORIGIN_MAIN, "对不上唯一的远端"],
    [["origin"], "refs/remotes/origin", "对不上唯一的远端"],
    [["origin"], "refs/tags/v1", "对不上唯一的远端"],
    [["team", "team/up"], "refs/remotes/team/up/main", "对不上唯一的远端"],
    [["team", "team/up"], "refs/remotes/team/main", "远端 team 与 team/up 互为路径前缀，无法判断远端 ref 属于哪一个"],
    [["-x"], "refs/remotes/-x/main", "远端名 -x 以 - 开头，插件不执行 fetch"],
  ])("R410 %j 与 %s 失败：%s", (remotes, defaultRef, message) => {
    expect(selectRemote(remotes, defaultRef)).toEqual({ ok: false, message: expect.stringContaining(message) });
  });
});

describe("真实 Git", () => {
  let f: GitFixture;
  let m: string;
  let runner: GitRunner;
  let fetcher: GitFetcher;
  let target: FetchTarget;
  /** 执行过的 git 子命令 */
  let commands: string[];
  /** 已完成的 common dir 查询次数 */
  let located: number;
  let clock: Date;

  const fetchCount = (): number => commands.filter((name) => name === "fetch").length;
  const git = (...args: string[]): Promise<string> => f.git(m, ...args);
  const sha = (ref: string, cwd = m): Promise<string> => f.git(cwd, "rev-parse", "--verify", ref);
  const refs = (pattern: string, cwd = m): Promise<string> => f.git(cwd, "for-each-ref", "--format=%(refname) %(objectname)", pattern);
  const addRefspec = (refspec: string): Promise<string> => git("config", "--add", "remote.origin.fetch", refspec);
  const fetchHead = (): string => path.join(m, ".git", "FETCH_HEAD");
  const breakRemote = (): Promise<void> => rename(f.bare("frontend"), `${f.bare("frontend")}.away`);

  function use(fixture: GitFixture, mainRepo: string, wrap: (inner: GitRunner["run"]) => GitRunner["run"] = (inner) => inner): void {
    f = fixture;
    m = mainRepo;
    target = { mainRepo, defaultRef: ORIGIN_MAIN };
    commands = [];
    located = 0;
    const real = createGitRunner({ env: fixture.env });
    const run = wrap(real.run);
    runner = {
      version: real.version,
      run(args, options) {
        commands.push(args[0]);
        return run(args, options);
      },
    };
    fetcher = createGitFetcher({ runner, repo: commonDirOf(real), repoLocks: createKeyedQueue(), now: () => clock });
  }

  /** TASK-003 的 commonDir 的最小替身 */
  const commonDirOf = (git: GitRunner): Pick<GitRepo, "commonDir"> => ({
    async commonDir(cwd) {
      const result = await git.run(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, class: "query" });
      located += 1;
      return result.ok ? { ok: true, value: result.stdout.trimEnd() } : { ok: false, message: result.message };
    },
  });

  beforeEach(async () => {
    clock = new Date("2026-01-02T03:04:05.678Z");
    const fixture = await createGitFixture({ repos: [{ name: "frontend" }] });
    use(fixture, fixture.mainRepo("frontend"));
  });
  afterEach(() => f.cleanup());

  describe("命令", () => {
    it("R407 只用固定命令，排除项接在最后", async () => {
      expect(await planFetch(runner, target)).toEqual({ kind: "run", remote: "origin", args: FIXED_ARGS });
      await addRefspec("^refs/heads/wip/*");
      await addRefspec("+refs/pull/*/head:refs/remotes/origin/pr/*");
      expect(await planFetch(runner, target)).toEqual({ kind: "run", remote: "origin", args: [...FIXED_ARGS, "^refs/heads/wip/*", "^refs/heads/pr/*"] });
    });

    it("R407 该远端没有 fetch 配置时照常执行", async () => {
      await git("config", "--unset-all", "remote.origin.fetch");
      const latest = await f.commitRemote("frontend");
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await sha(ORIGIN_MAIN)).toBe(latest);
    });

    it("R411 本地分支不执行任何命令；其他 ref 与查询失败都拒绝", async () => {
      expect(await planFetch(runner, { mainRepo: m, defaultRef: "refs/heads/main" })).toEqual({ kind: "skip" });
      expect(commands).toEqual([]);
      expect(await planFetch(runner, { mainRepo: m, defaultRef: "refs/tags/v1" })).toMatchObject({ kind: "reject" });
      const noRepo = await planFetch(runner, { mainRepo: f.home, defaultRef: ORIGIN_MAIN });
      expect(noRepo).toEqual({ kind: "reject", message: expect.stringContaining("not a git repository") });
      const broken: GitRunner = { ...runner, run: (args, options) => runner.run(args[0] === "config" ? ["rev-parse", "nope"] : args, { ...options, okExitCodes: [] }) };
      expect(await planFetch(broken, target)).toEqual({ kind: "reject", message: expect.stringContaining("nope") });
      expect(commands).not.toContain("fetch");
    });
  });

  describe("fetch 隔离", () => {
    it("T471 pruneTags 与 refs/tags refspec 不删本地 tag 与 rescue ref", async () => {
      await git("tag", "keep");
      const own = await f.commit(m, "own.txt", "own");
      await git("update-ref", "refs/polydesk/rescue/work2/x", own, "");
      await git("config", "fetch.pruneTags", "true");
      await addRefspec("+refs/tags/*:refs/tags/*");
      const before = [await refs("refs/tags"), await refs("refs/polydesk"), await refs("refs/heads")];
      const latest = await f.commitRemote("frontend");
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect([await refs("refs/tags"), await refs("refs/polydesk"), await refs("refs/heads")]).toEqual(before);
      expect(await sha(ORIGIN_MAIN)).toBe(latest);
      // 对照：同样的配置下，普通的 fetch 会删掉本地 tag
      await git("fetch", "--prune");
      expect(await refs("refs/tags")).toBe("");
    });

    it("T471 写向 refs/heads/x 的 refspec 不覆盖本地分支", async () => {
      await f.commitRemote("frontend", "x");
      await git("switch", "--quiet", "-c", "x");
      const unpushed = await f.commit(m, "own.txt", "own");
      await git("switch", "--quiet", "main");
      await addRefspec("+refs/heads/x:refs/heads/x");
      const latest = await f.commitRemote("frontend");
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await sha("refs/heads/x")).toBe(unpushed);
      expect(await sha(ORIGIN_MAIN)).toBe(latest);
      // 对照：普通的 fetch 会覆盖
      await git("fetch", "origin");
      expect(await sha("refs/heads/x")).not.toBe(unpushed);
    });

    it("T471 tagOpt=--tags 且同名 tag 不同时仍成功", async () => {
      await git("tag", "v1");
      const old = await sha("refs/tags/v1");
      const latest = await f.commitRemote("frontend");
      await f.git(f.bare("frontend"), "tag", "v1", latest);
      await git("config", "remote.origin.tagOpt", "--tags");
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await sha("refs/tags/v1")).toBe(old);
      expect(await sha(ORIGIN_MAIN)).toBe(latest);
      await expect(git("fetch", "origin")).rejects.toThrow("would clobber existing tag");
    });

    it("T471 当前分支跟踪 fork 时 origin 主干仍更新", async () => {
      const fork = path.join(f.root, "fork.git");
      await f.git(f.root, "clone", "--quiet", "--bare", f.bare("frontend"), fork);
      await git("remote", "add", "fork", fork);
      await git("push", "--quiet", "-u", "fork", "main");
      const forkMain = await sha("refs/remotes/fork/main");
      await f.git(f.root, "clone", "--quiet", fork, "fork-work");
      await f.commit(path.join(f.root, "fork-work"), "fork.txt", "fork");
      await f.git(path.join(f.root, "fork-work"), "push", "--quiet", "origin", "main");
      const latest = await f.commitRemote("frontend");
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await sha(ORIGIN_MAIN)).toBe(latest);
      expect(await sha("refs/remotes/fork/main")).toBe(forkMain);
    });

    it("T471 远端名含 /", async () => {
      await git("remote", "rename", "origin", "team/up");
      const latest = await f.commitRemote("frontend");
      expect(await fetcher.fetch({ mainRepo: m, defaultRef: "refs/remotes/team/up/main" })).toEqual({ status: "fetched" });
      expect(await sha("refs/remotes/team/up/main")).toBe(latest);
    });

    it("T471 defaultRef 对不上远端返回 failed", async () => {
      const gone = { mainRepo: m, defaultRef: "refs/remotes/gone/main" };
      expect(await fetcher.fetch(gone)).toEqual({ status: "failed", message: expect.stringContaining("refs/remotes/gone/main 对不上唯一的远端") });
      expect(fetchCount()).toBe(0);
      expect(await fetcher.isFresh([gone])).toBe(false);
    });

    it("T471 defaultRef 为本地分支返回 skipped 且没有执行 fetch", async () => {
      const local = { mainRepo: m, defaultRef: "refs/heads/main" };
      expect(await fetcher.fetch(local)).toEqual({ status: "skipped" });
      expect(commands).toEqual([]);
      // 不计入上次成功的时间，也不影响是否新鲜
      expect(await fetcher.isFresh([local])).toBe(true);
      expect(await fetcher.lastFetchAt([local])).toBeUndefined();
      await fetcher.fetch(target);
      expect(await fetcher.lastFetchAt([local, target])).toBe(clock.toISOString());
      expect(await fetcher.isFresh([local, target])).toBe(true);
    });
  });

  it("T472 gc.auto=1 且松散对象达到阈值时 fetch 后 worktree 登记仍在", async () => {
    const desk = path.join(f.root, "w8");
    await git("worktree", "add", "--quiet", "--detach", desk, ORIGIN_MAIN);
    const lone = await f.commit(desk, "lone.txt", "lone");
    await rename(desk, `${desk}.away`);
    await git("config", "gc.auto", "1");
    await git("config", "gc.autoDetach", "false");
    // git gc --auto 只数 objects/17 中的松散对象来估算总数，直接造出 3 个落在其中的对象
    const files: string[] = [];
    for (let i = 0; files.length < 3; i += 1) {
      const text = `blob ${i}`;
      if (!createHash("sha1").update(`blob ${text.length}\0${text}`).digest("hex").startsWith("17")) continue;
      files.push(path.join(f.root, `loose-${i}`));
      await writeFile(files[files.length - 1], text);
    }
    await git("hash-object", "-w", "--", ...files);
    expect((await readdir(path.join(m, ".git", "objects", "17"))).length).toBeGreaterThanOrEqual(3);
    const entry = path.join(".git", "worktrees", "w8");
    const old = new Date(Date.now() - 100 * 24 * 3600 * 1000);
    for (const name of await readdir(path.join(m, entry), { recursive: true })) await utimes(path.join(m, entry, name), old, old);
    const copy = path.join(f.root, "copy");
    await cp(m, copy, { recursive: true, preserveTimestamps: true });
    const latest = await f.commitRemote("frontend");

    expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
    expect(await sha(ORIGIN_MAIN)).toBe(latest);
    expect(existsSync(path.join(m, entry))).toBe(true);
    await rename(`${desk}.away`, desk);
    expect(await sha("HEAD", desk)).toBe(lone);

    // 对照：同一条命令不带 run.ts 附加的参数时，自动 gc 会清掉登记
    await rename(desk, `${desk}.away`);
    expect(existsSync(path.join(copy, entry))).toBe(true);
    await f.git(copy, ...FIXED_ARGS);
    expect(existsSync(path.join(copy, entry))).toBe(false);
  });

  describe("自定义远端 ref", () => {
    const PR_REFSPEC = "refs/pull/*/head:refs/remotes/origin/pr/*";
    let src: string;

    /** 在远端造出 PR 1，加入用户的 refspec 并由用户取回一次，返回 PR 的提交。 */
    async function seedPullRequest(refspec: string): Promise<string> {
      src = path.join(f.root, "pr-src");
      await f.git(f.root, "clone", "--quiet", f.bare("frontend"), src);
      await f.git(src, "switch", "--quiet", "-c", "p1");
      const pr = await f.commit(src, "pr.txt", "1");
      await f.git(src, "push", "--quiet", "origin", "HEAD:refs/pull/1/head");
      await addRefspec(refspec);
      await git("fetch", "origin");
      expect(await sha("refs/remotes/origin/pr/1")).toBe(pr);
      return pr;
    }

    it.each([
      ["通配，带 +", `+${PR_REFSPEC}`],
      ["通配，不带 +", PR_REFSPEC],
      ["非通配", "+refs/pull/1/head:refs/remotes/origin/pr/1"],
    ])("T473 %s：origin/pr/1 不变，主干已更新", async (_name, refspec) => {
      const pr = await seedPullRequest(refspec);
      const latest = await f.commitRemote("frontend");
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await refs("refs/remotes/origin/pr")).toBe(`refs/remotes/origin/pr/1 ${pr}`);
      expect(await sha(ORIGIN_MAIN)).toBe(latest);
      // 对照：不带排除项时会被 --prune 删除
      await git(...FIXED_ARGS);
      expect(await refs("refs/remotes/origin/pr")).toBe("");
    });

    it("T473 来源已删除且远端另有同名分支 pr/1：origin/pr/1 不变，主干已更新", async () => {
      const refspec = "+refs/pull/1/head:refs/remotes/origin/pr/1";
      const pr = await seedPullRequest(refspec);
      await f.git(f.bare("frontend"), "update-ref", "-d", "refs/pull/1/head");
      await f.commitRemote("frontend", "pr/1");
      const latest = await f.commitRemote("frontend");
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await refs("refs/remotes/origin/pr")).toBe(`refs/remotes/origin/pr/1 ${pr}`);
      expect(await sha(ORIGIN_MAIN)).toBe(latest);
      // 对照：附上原 refspec 时失败
      await expect(git(...FIXED_ARGS, refspec)).rejects.toThrow();
    });

    it("T473 来源被强推后 fetch 仍成功，origin/pr/* 不变且主干已更新", async () => {
      const old = await seedPullRequest(PR_REFSPEC);
      await f.git(src, "commit", "--quiet", "--amend", "-m", "forced");
      const forced = await sha("HEAD", src);
      await f.git(src, "push", "--quiet", "--force", "origin", "HEAD:refs/pull/1/head");
      const latest = await f.commitRemote("frontend");
      expect(await sha("refs/pull/1/head", f.bare("frontend"))).toBe(forced);
      expect(forced).not.toBe(old);
      expect(await sha(ORIGIN_MAIN)).not.toBe(latest);

      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await refs("refs/remotes/origin/pr")).toBe(`refs/remotes/origin/pr/1 ${old}`);
      expect(await sha(ORIGIN_MAIN)).toBe(latest);
      // 对照：附上原 refspec 时，非快进更新使 fetch 失败
      await expect(git(...FIXED_ARGS, PR_REFSPEC)).rejects.toThrow("失败（1）");
    });

    it("T473 +refs/*:refs/remotes/origin/* 返回 failed 且没有执行 fetch", async () => {
      await addRefspec("+refs/*:refs/remotes/origin/*");
      const before = await refs("refs");
      await f.commitRemote("frontend");
      expect(await fetcher.fetch(target)).toEqual({ status: "failed", message: `基准分支 ${ORIGIN_MAIN} 被该远端的 fetch 配置排除，插件不执行 fetch` });
      expect(fetchCount()).toBe(0);
      expect(await refs("refs")).toBe(before);
    });

    it("R408 目标比 refs/remotes/origin/ 更宽时返回 failed，没有执行 fetch，远端没有同名分支的 ref 仍在", async () => {
      await f.git(f.bare("frontend"), "update-ref", "refs/remotes/origin/rel", "refs/heads/main");
      await addRefspec("+refs/remotes/*:refs/remotes/*");
      await git("fetch", "origin");
      const before = await refs("refs");
      expect(before).toContain("refs/remotes/origin/rel ");
      await f.commitRemote("frontend");
      expect(await fetcher.fetch(target)).toEqual({ status: "failed", message: `基准分支 ${ORIGIN_MAIN} 被该远端的 fetch 配置排除，插件不执行 fetch` });
      expect(fetchCount()).toBe(0);
      expect(await refs("refs")).toBe(before);
      // 对照：没有排除项时，固定命令会清掉它
      await git(...FIXED_ARGS);
      expect(await refs("refs/remotes/origin/rel")).toBe("");
    });

    it("M3 +pull/1/head 简写来源在 fetch 后被清理且 fetchWarnings 给出改写建议", async () => {
      await seedPullRequest(`+${PR_REFSPEC}`);
      const refspec = "+pull/1/head:refs/remotes/origin/pull/1/head";
      await addRefspec(refspec);
      await git("fetch", "origin");
      expect(await sha("refs/remotes/origin/pull/1/head")).toBe(await sha("refs/remotes/origin/pr/1"));
      expect(await fetchWarnings(runner, target)).toEqual([
        `remote.origin.fetch 中的 ${refspec} 使用了来源简写，插件会把它当作同名分支，fetch 后 refs/remotes/origin/pull/1/head 会被清理；` +
          "请改写为 +refs/pull/1/head:refs/remotes/origin/pull/1/head",
      ]);
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await refs("refs/remotes/origin/pull")).toBe("");

      // 照提示改写后保留，也不再提示
      await git("config", "--replace-all", "remote.origin.fetch", "+refs/pull/1/head:refs/remotes/origin/pull/1/head", "^\\+pull/1/head");
      await git("fetch", "origin");
      expect(await fetchWarnings(runner, target)).toEqual([]);
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await refs("refs/remotes/origin/pull")).not.toBe("");
    });

    it("M3 跳过的仓与找不到远端时 fetchWarnings 为空", async () => {
      await addRefspec("+pull/1/head:refs/remotes/origin/pull/1/head");
      expect(await fetchWarnings(runner, { mainRepo: m, defaultRef: "refs/heads/main" })).toEqual([]);
      expect(await fetchWarnings(runner, { mainRepo: m, defaultRef: "refs/remotes/gone/main" })).toEqual([]);
    });
  });

  describe("负向与简写 refspec", () => {
    it("T474 ^refs/heads/archive/* 时保留 origin/archive/x", async () => {
      const kept = await f.commitRemote("frontend", "archive/x");
      await f.commitRemote("frontend", "gone");
      await git("fetch", "origin");
      await addRefspec("^refs/heads/archive/*");
      for (const branch of ["archive/x", "gone"]) await f.git(f.bare("frontend"), "update-ref", "-d", `refs/heads/${branch}`);
      const latest = await f.commitRemote("frontend");
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await sha("refs/remotes/origin/archive/x")).toBe(kept);
      expect(await refs("refs/remotes/origin/gone")).toBe("");
      expect(await sha(ORIGIN_MAIN)).toBe(latest);
    });

    it("T474 负向 refspec 含主干时返回 failed", async () => {
      await addRefspec("^refs/heads/m*");
      expect(await fetcher.fetch(target)).toEqual({ status: "failed", message: expect.stringContaining("被该远端的 fetch 配置排除") });
      expect(fetchCount()).toBe(0);
    });

    it("T474 main:refs/remotes/origin/main 时主干更新", async () => {
      await git("config", "--replace-all", "remote.origin.fetch", "main:refs/remotes/origin/main");
      const latest = await f.commitRemote("frontend");
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await sha(ORIGIN_MAIN)).toBe(latest);
    });
  });

  it("T475 远端主干改名后 fetch 成功且原 ref 被清理", async () => {
    await f.git(f.bare("frontend"), "branch", "-m", "main", "trunk");
    expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
    await expect(sha(ORIGIN_MAIN)).rejects.toThrow("Needed a single revision");
    expect(await sha("refs/remotes/origin/trunk")).toBe(await sha("refs/heads/trunk", f.bare("frontend")));
  });

  it("T479 fetch 后 submodule 中的 tag 与远端 ref 不变", async () => {
    await f.cleanup();
    const fixture = await createGitFixture({ repos: [{ name: "frontend", trunk: "main" }, { name: "lib", trunk: "main" }] });
    use(fixture, path.join(fixture.root, "super"));
    const up = path.join(f.root, "up");
    await f.git(f.root, "clone", "--quiet", f.bare("frontend"), up);
    await f.git(up, "submodule", "--quiet", "add", f.bare("lib"), "lib");
    await f.git(up, "commit", "--quiet", "-m", "sub");
    await f.git(up, "push", "--quiet", "origin", "main");

    await f.git(f.root, "clone", "--quiet", "--recurse-submodules", f.bare("frontend"), m);
    const sub = path.join(m, "lib");
    await git("config", "submodule.recurse", "true");
    await git("config", "fetch.recurseSubmodules", "true");
    await f.git(sub, "tag", "localtag");
    await f.git(sub, "config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*");
    const old = await sha("HEAD", sub);

    const libSha = await f.commitRemote("lib");
    await f.git(f.bare("lib"), "tag", "v9", libSha);
    await f.git(path.join(up, "lib"), "pull", "--quiet", "origin", "main");
    await f.git(up, "commit", "--quiet", "-am", "bump");
    await f.git(up, "push", "--quiet", "origin", "main");

    const before = await refs("refs", sub);
    expect(before.split("\n")).toEqual(expect.arrayContaining([`refs/tags/localtag ${old}`, `${ORIGIN_MAIN} ${old}`]));
    expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
    expect(await sha(ORIGIN_MAIN)).toBe(await sha("HEAD", up));
    expect(await refs("refs", sub)).toBe(before);
    expect(before).not.toContain("refs/tags/v9");

    // 对照：允许递归时，submodule 中的本地 tag 会被清掉
    await git("fetch", "--prune", "--no-prune-tags", "origin", DEFAULT_REFSPEC);
    expect(await refs("refs", sub)).not.toBe(before);
    expect(await refs("refs/tags/localtag", sub)).toBe("");
  });

  describe("并发", () => {
    /** 让 fetch 停在启动之前，直到 open 被调用。 */
    function holdFetch(): { open(): void; started: Promise<void> } {
      let open!: () => void;
      let markStarted!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      const started = new Promise<void>((resolve) => (markStarted = resolve));
      use(f, m, (inner) => async (args, options) => {
        if (args[0] === "fetch") {
          markStarted();
          await opened;
        }
        return inner(args, options);
      });
      return { open, started };
    }

    it("T486 同一主仓并发 10 次只执行 1 次 fetch", async () => {
      const latest = await f.commitRemote("frontend");
      const outcomes = await Promise.all(Array.from({ length: 10 }, () => fetcher.fetch({ ...target })));
      expect(outcomes).toEqual(Array(10).fill({ status: "fetched" }));
      expect(fetchCount()).toBe(1);
      // 第一个调用在任何 await 之前就已登记，其余的没有各自去查主仓
      expect(located).toBe(1);
      expect(await sha(ORIGIN_MAIN)).toBe(latest);
      // 不复用已经结束的结果
      const next = await f.commitRemote("frontend");
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(fetchCount()).toBe(2);
      expect(await sha(ORIGIN_MAIN)).toBe(next);
    });

    it("T486 同一主仓的不同路径写法共用一次 fetch", async () => {
      const link = path.join(f.root, "link");
      await symlink(m, link);
      const held = holdFetch();
      const first = fetcher.fetch(target);
      await held.started;
      const others = [fetcher.fetch({ ...target, mainRepo: link }), fetcher.fetch({ ...target, mainRepo: `${m}/` })];
      // 结尾的 / 在查询之前就已归一，只有 symlink 需要再查一次；查完之后才放行，否则可能赶不上
      while (located < 2) await new Promise((resolve) => setTimeout(resolve, 5));
      held.open();
      expect(await Promise.all([first, ...others])).toEqual(Array(3).fill({ status: "fetched" }));
      expect(fetchCount()).toBe(1);
    });

    it("T486 同一主仓使用不同主干时各自 fetch，由主仓锁排队", async () => {
      await f.commitRemote("frontend", "dev");
      let active = 0;
      let peak = 0;
      use(f, m, (inner) => async (args, options) => {
        if (args[0] !== "fetch") return inner(args, options);
        peak = Math.max(peak, (active += 1));
        return inner(args, options).finally(() => (active -= 1));
      });
      const outcomes = await Promise.all([ORIGIN_MAIN, "refs/remotes/origin/dev"].map((defaultRef) => fetcher.fetch({ mainRepo: m, defaultRef })));
      expect(outcomes).toEqual(Array(2).fill({ status: "fetched" }));
      expect(fetchCount()).toBe(2);
      expect(peak).toBe(1);
    });
  });

  describe("上次成功 fetch 的时间", () => {
    const userFetchAt = new Date("2025-06-07T08:09:10.000Z");
    const userFetch = async (): Promise<void> => {
      await git("fetch", "origin");
      await utimes(fetchHead(), userFetchAt, userFetchAt);
    };

    it("T488 从未 fetch 时为 undefined", async () => {
      expect(existsSync(fetchHead())).toBe(false);
      expect(await fetcher.lastFetchAt([target])).toBeUndefined();
      expect(await fetcher.isFresh([target])).toBe(false);
      await breakRemote();
      expect(await fetcher.fetch(target)).toEqual({ status: "failed", message: expect.stringMatching(/^git fetch 失败（退出码 128）/) });
      expect(await fetcher.lastFetchAt([target])).toBeUndefined();
    });

    it("T488 fetch 失败后 lastFetchAt 不是本次失败的时刻", async () => {
      await userFetch();
      await breakRemote();
      expect(await fetcher.fetch(target)).toMatchObject({ status: "failed" });
      expect((await stat(fetchHead())).mtimeMs).not.toBe(userFetchAt.getTime());
      expect(await fetcher.lastFetchAt([target])).toBe(userFetchAt.toISOString());
      expect(await fetcher.isFresh([target])).toBe(false);
    });

    it("T488 部分失败留下非空的 FETCH_HEAD 时，也不当作成功的时间", async () => {
      await userFetch();
      await f.commitRemote("frontend");
      await mkdir(path.join(m, ".git", "refs", "remotes", "origin"), { recursive: true });
      await writeFile(path.join(m, ".git", `${ORIGIN_MAIN}.lock`), "");
      expect(await fetcher.fetch(target)).toMatchObject({ status: "failed" });
      expect((await stat(fetchHead())).size).toBeGreaterThan(0);
      expect(await fetcher.lastFetchAt([target])).toBe(userFetchAt.toISOString());
      // 同一主仓的其他主干读的是同一个文件
      expect(await fetcher.lastFetchAt([{ mainRepo: m, defaultRef: "refs/remotes/origin/dev" }])).toBe(userFetchAt.toISOString());
    });

    it("T488 本进程内成功的时间优先，之后失败不更新，再次成功后恢复新鲜", async () => {
      await userFetch();
      const success = clock.toISOString();
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await fetcher.lastFetchAt([target])).toBe(success);
      expect(await fetcher.isFresh([target])).toBe(true);
      await breakRemote();
      clock = new Date("2026-02-03T04:05:06.000Z");
      expect(await fetcher.fetch(target)).toMatchObject({ status: "failed" });
      expect(await fetcher.lastFetchAt([target])).toBe(success);
      expect(await fetcher.isFresh([target])).toBe(false);
      await rename(`${f.bare("frontend")}.away`, f.bare("frontend"));
      expect(await fetcher.fetch(target)).toEqual({ status: "fetched" });
      expect(await fetcher.lastFetchAt([target])).toBe(clock.toISOString());
      expect(await fetcher.isFresh([target])).toBe(true);
    });

    /** 让 fetch 写入一半内容后停住，release 之后按失败返回。 */
    function holdPartialFetch(): { written: Promise<void>; release(): void } {
      let release!: () => void;
      let markWritten!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const written = new Promise<void>((resolve) => (markWritten = resolve));
      use(f, m, (inner) => async (args, options) => {
        if (args[0] !== "fetch") return inner(args, options);
        await writeFile(fetchHead(), "partial");
        markWritten();
        await released;
        return { ok: false, code: 1, stdout: "", stderr: "", timedOut: false, truncated: false, message: "失败" };
      });
      return { written, release };
    }

    it("T488 正在 fetch 时不读取写了一半的 FETCH_HEAD", async () => {
      await userFetch();
      const held = holdPartialFetch();
      const pending = fetcher.fetch(target);
      await held.written;
      expect(await fetcher.lastFetchAt([target])).toBe(userFetchAt.toISOString());
      held.release();
      expect(await pending).toEqual({ status: "failed", message: "失败" });
      expect(await fetcher.lastFetchAt([target])).toBe(userFetchAt.toISOString());
    });

    it("T488 读取 FETCH_HEAD 期间开始了 fetch 时，丢弃读到的内容", async () => {
      await userFetch();
      const held = holdPartialFetch();
      let pending: Promise<unknown> | undefined;
      vi.mocked(stat).mockImplementationOnce(async (file) => {
        pending = fetcher.fetch(target);
        await held.written;
        return stat(file);
      });
      expect(await fetcher.lastFetchAt([target])).toBe(userFetchAt.toISOString());
      held.release();
      expect(await pending).toEqual({ status: "failed", message: "失败" });
      expect(await fetcher.lastFetchAt([target])).toBe(userFetchAt.toISOString());
    });

    it("T488 空的 FETCH_HEAD（用户自己的 fetch 失败）不算记录", async () => {
      await breakRemote();
      await expect(git("fetch", "origin")).rejects.toThrow("does not appear to be a git repository");
      expect((await stat(fetchHead())).size).toBe(0);
      expect(await fetcher.lastFetchAt([target])).toBeUndefined();
    });

    it("T488 多个主仓取最早的一个，任一未知则为 undefined", async () => {
      const second = path.join(f.root, "second");
      await f.git(f.root, "clone", "--quiet", f.bare("frontend"), second);
      const other = { mainRepo: second, defaultRef: ORIGIN_MAIN };
      await fetcher.fetch(target);
      expect(await fetcher.lastFetchAt([target, other])).toBeUndefined();
      expect(await fetcher.isFresh([target, other])).toBe(false);
      await f.git(second, "fetch", "origin");
      await utimes(path.join(second, ".git", "FETCH_HEAD"), userFetchAt, userFetchAt);
      expect(await fetcher.lastFetchAt([target, other])).toBe(userFetchAt.toISOString());
      expect(await fetcher.isFresh([target, other])).toBe(false);
      expect(await fetcher.isFresh([])).toBe(true);
      expect(await fetcher.lastFetchAt([])).toBeUndefined();
    });

    it("T488 查不到主仓或出现意外异常时返回 failed，之前的成功不再算新鲜", async () => {
      await fetcher.fetch(target);
      expect(await fetcher.isFresh([target])).toBe(true);
      const real = runner;
      let commonDir: GitRepo["commonDir"] = commonDirOf(real).commonDir;
      let run: GitRunner["run"] = real.run;
      const fragile = createGitFetcher({
        runner: { version: real.version, run: (args, options) => run(args, options) },
        repo: { commonDir: (cwd) => commonDir(cwd) },
        repoLocks: createKeyedQueue(),
        now: () => clock,
      });
      const working = commonDir;
      const expectFailedThenFresh = async (message: string): Promise<void> => {
        expect(await fragile.fetch(target)).toEqual({ status: "failed", message });
        commonDir = working;
        run = real.run;
        expect(await fragile.isFresh([target])).toBe(false);
        expect(await fragile.fetch(target)).toEqual({ status: "fetched" });
        expect(await fragile.isFresh([target])).toBe(true);
      };
      await fragile.fetch(target);
      commonDir = async () => ({ ok: false, message: "git rev-parse 超时" });
      await expectFailedThenFresh("git rev-parse 超时");
      commonDir = async () => Promise.reject(new Error("意外"));
      await expectFailedThenFresh("意外");
      run = async (args, options) => (args[0] === "fetch" ? Promise.reject(new Error("意外")) : real.run(args, options));
      await expectFailedThenFresh("意外");
    });
  });

  it("trunkRemote 按基准分支得出远端，不看 origin/HEAD；基准是本地分支时为 null，对不上唯一的远端时失败", async () => {
    const runner = createGitRunner({ env: f.env });
    await f.git(m, "remote", "set-head", "origin", "--delete");
    expect(await trunkRemote(runner, target)).toEqual({ ok: true, value: "origin" });
    expect(await trunkRemote(runner, { ...target, defaultRef: "refs/heads/main" })).toEqual({ ok: true, value: null });
    expect(await trunkRemote(runner, { ...target, defaultRef: "refs/remotes/gone/main" })).toMatchObject({ ok: false });
    expect(await trunkRemote(runner, target, Date.now() - 1)).toMatchObject({ ok: false, message: "查询超时，请稍后重试" });
  });

  it("R434 fetch 按 network 类执行，占用长命令名额", async () => {
    const classes: string[] = [];
    use(f, m, (inner) => (args, options) => {
      classes.push(`${args[0]}:${options.class}`);
      return inner(args, options);
    });
    await fetcher.fetch(target);
    expect(classes).toEqual(["remote:query", "config:query", "rev-parse:query", "fetch:network"]);
  });
});
