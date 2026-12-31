import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listRescueRpc, resolveRescueRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../../test/support/harness";
import { utcStamp } from "../data-dir";
import { createGitRunner } from "../git/run";
import type { PoolConfig } from "../types";
import { sweepRescueRefs } from "./rescue";

const MAIN = "refs/remotes/origin/main";

let harness: Harness;
let poolId: string;
let frontend: string;
beforeEach(async () => {
  harness = await createHarness();
  poolId = (await harness.registerPool()).id;
  frontend = harness.fixture.mainRepo("frontend");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await harness.cleanup();
});

const git = (...args: string[]): Promise<string> => harness.fixture.git(frontend, ...args);
const allRefs = (): Promise<string> => git("for-each-ref");
const list = () => harness.call(listRescueRpc, { poolId });
const pool = (): PoolConfig => harness.deps.registry.read().pools[0];
const changesRefs = ({ args }: { args: readonly string[] }): boolean => args[0] === "branch" || (args[0] === "update-ref" && args[1] === "-d");
const refChanges = () => harness.gitCalls().filter(changesRefs).map(({ args }) => args);

/** 建一个不属于任何分支的提交，并用 rescue ref 保管。 */
async function addRescue({ repo = "frontend", desk = "work2", stamp = "20260102T030405678Z", subject = "未推送的改动" } = {}) {
  const cwd = harness.fixture.mainRepo(repo);
  const sha = await harness.fixture.git(cwd, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", subject);
  const ref = `refs/polydesk/rescue/${desk}/${stamp}`;
  await harness.fixture.git(cwd, "update-ref", ref, sha);
  return { repo, ref, sha, desk, createdAt: "2026-01-02T03:04:05.678Z", subject };
}

const useOtherOwner = (): Promise<void> =>
  writeFile(path.join(harness.fixture.rootDir, ".polydesk-owner.json"), JSON.stringify({ schemaVersion: 1, registryId: "other", createdAt: "2026-01-01T00:00:00.000Z" }));

/** 只替换 version，其余命令仍用真实 git。 */
async function useOldGit(): Promise<void> {
  const script = path.join(harness.fixture.root, "old-git");
  await writeFile(script, "#!/bin/sh\necho 'git version 2.37.0'\n");
  await chmod(script, 0o755);
  const old = createGitRunner({ gitPath: script });
  harness.deps.runner = { ...harness.deps.runner, version: () => old.version() };
}

describe("listRescue", () => {
  it("列出各仓的可恢复提交，从新到旧；没有 rescue ref 时为空", async () => {
    await expect(list()).resolves.toEqual({ items: [] });
    const oldest = await addRescue({ stamp: "20250102T030405678Z" });
    const newest = await addRescue({ repo: "backend", desk: "work3", stamp: "20270102T030405678Z" });
    const middle = await addRescue();
    await expect(list()).resolves.toEqual({
      items: [{ ...newest, createdAt: "2027-01-02T03:04:05.678Z" }, middle, { ...oldest, createdAt: "2025-01-02T03:04:05.678Z" }],
    });
  });

  it("T469 提交推到远端 feat 后列出仍保留 rescue ref", async () => {
    const item = await addRescue();
    await git("push", "--quiet", "origin", `${item.sha}:refs/heads/feat`);
    await expect(git("rev-parse", "refs/remotes/origin/feat")).resolves.toBe(item.sha);
    await expect(list()).resolves.toEqual({ items: [item] });
    await expect(git("rev-parse", item.ref)).resolves.toBe(item.sha);
  });

  it("R406 rescue ref 是指向本地分支的符号引用：自动删除只删它本身，分支仍在", async () => {
    const { ref, sha } = await addRescue();
    await git("branch", "feat", sha);
    await git("symbolic-ref", ref, "refs/heads/feat");
    await expect(list()).resolves.toEqual({ items: [] });
    await expect(git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/feat", "refs/polydesk/")).resolves.toBe(`refs/heads/feat ${sha}`);
  });

  it("T469 远端删除 feat 并 fetch 后仍有 rescue ref", async () => {
    const item = await addRescue();
    await git("push", "--quiet", "origin", `${item.sha}:refs/heads/feat`);
    await list();
    await harness.fixture.git(harness.fixture.bare("frontend"), "update-ref", "-d", "refs/heads/feat");
    await expect(harness.deps.fetcher.fetch({ mainRepo: frontend, defaultRef: MAIN })).resolves.toEqual({ status: "fetched" });
    await expect(git("for-each-ref", "--contains", item.sha, "--format=%(refname)")).resolves.toBe(item.ref);
    await expect(list()).resolves.toEqual({ items: [item] });
  });

  it.each<[string, (sha: string) => Promise<unknown>]>([
    ["本地分支", (sha) => git("branch", "feat", sha)],
    [" tag ", (sha) => git("tag", "v1", sha)],
    [" defaultRef ", async (sha) => {
      await git("push", "--quiet", "origin", `${sha}:refs/heads/main`);
      await expect(git("rev-parse", MAIN)).resolves.toBe(sha);
      await expect(git("rev-parse", "main")).resolves.not.toBe(sha);
    }],
  ])("T469 被%s包含时自动删除", async (_title, include) => {
    const { ref, sha } = await addRescue();
    const kept = await addRescue({ desk: "work3", subject: "另一个提交" });
    await include(sha);
    const before = await allRefs();
    await expect(list()).resolves.toEqual({ items: [kept] });
    await expect(allRefs()).resolves.toBe(before.split("\n").filter((line) => !line.endsWith(ref)).join("\n"));
    expect(refChanges()).toEqual([["update-ref", "-d", "--no-deref", ref, sha]]);
  });

  it("T469 defaultRef 不存在时保留并列出", async () => {
    const item = await addRescue();
    await git("branch", "feat", item.sha); // 命令能执行的话会判为冗余
    await harness.deps.registry.mutate((draft) => {
      for (const repo of draft.pools[0].repos) repo.defaultRef = "refs/remotes/origin/gone";
    });
    await expect(list()).resolves.toEqual({ items: [item] });
    expect(refChanges()).toEqual([]);
  });

  it.each([
    ["归属文件不符", "not_owner", useOtherOwner],
    ["Git 低于 2.38 ", "git_too_old", useOldGit],
  ])("T469 %s时返回列表与 %s 且不删除", async (_title, blockedReason, arrange) => {
    const item = await addRescue();
    const redundant = await addRescue({ desk: "work3", subject: "已在分支中" });
    await git("branch", "feat", redundant.sha);
    await arrange();
    const before = await allRefs();
    await expect(list()).resolves.toEqual({ blockedReason, items: [item] });
    await expect(allRefs()).resolves.toBe(before);
    expect(refChanges()).toEqual([]);
  });

  it("T469 等名额期间使它冗余的本地分支被删除：rescue ref 仍在并列出，没有执行 update-ref -d", async () => {
    const item = await addRescue();
    await git("branch", "feat", item.sha);
    const release = await harness.holdGit({ slots: 3 });
    const listing = list();
    await harness.waitGitIdle();
    await git("branch", "-D", "feat");
    await release();
    await expect(listing).resolves.toEqual({ items: [item] });
    await expect(git("rev-parse", item.ref)).resolves.toBe(item.sha);
    expect(refChanges()).toEqual([]);
  });

  it("T469 长命令名额一直占满：到 deadline 就返回，rescue ref 仍在并列出，failures 为空，没有执行 update-ref -d", async () => {
    const item = await addRescue();
    await git("branch", "feat", item.sha);
    const release = await harness.holdGit({ slots: 3 });
    const startedAt = Date.now();
    await expect(sweepRescueRefs(harness.deps, pool(), { deleteRedundant: true, deadline: startedAt + 1_000 })).resolves.toEqual({ items: [item], failures: [] });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    await release();
    await harness.waitGitIdle();
    await expect(git("rev-parse", item.ref)).resolves.toBe(item.sha);
    expect(refChanges()).toEqual([]);
  });

  it("T469 再次判断结束时已到 deadline：不删除，照常列出", async () => {
    const item = await addRescue();
    await git("branch", "feat", item.sha);
    const isRescueRedundant = vi.spyOn(harness.deps.repo, "isRescueRedundant");
    let deadline = 0;
    const now = vi.spyOn(Date, "now");
    isRescueRedundant.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      now.mockReturnValue(deadline);
      return true;
    });
    deadline = Date.now() + 18_000;
    await expect(sweepRescueRefs(harness.deps, pool(), { deleteRedundant: true, deadline })).resolves.toEqual({ items: [item], failures: [] });
    expect(isRescueRedundant).toHaveBeenCalledTimes(2);
    expect(refChanges()).toEqual([]);
  });

  it("T469 已过 deadline 的不再判断，原样列出；不自动删除时也一样", async () => {
    const item = await addRescue();
    await git("branch", "feat", item.sha);
    const isRescueRedundant = vi.spyOn(harness.deps.repo, "isRescueRedundant");
    for (const deleteRedundant of [true, false]) {
      await expect(sweepRescueRefs(harness.deps, pool(), { deleteRedundant, deadline: Date.now() })).resolves.toEqual({ items: [item], failures: [] });
    }
    expect(isRescueRedundant).not.toHaveBeenCalled();
  });

  it("T469 删除失败时照常列出，不算错误", async () => {
    const item = await addRescue();
    await git("branch", "feat", item.sha);
    harness.onGit((args) => args[0] === "update-ref", async () => "fail");
    await expect(list()).resolves.toEqual({ items: [item] });
  });

  it("任一仓读取失败时整体报错并写明是哪个仓，不返回不完整的列表（K-20）；其他仓照常处理", async () => {
    const { ref, sha } = await addRescue();
    await git("branch", "feat", sha);
    harness.onGit((args) => args[0] === "for-each-ref", async ({ cwd }) => (cwd === harness.fixture.mainRepo("backend") ? "fail" : undefined));
    await expect(list()).rejects.toThrow("backend：模拟失败");
    await expect(allRefs()).resolves.not.toContain(ref);
  });

  it("书桌池不存在时报错；registry.json 不可读时返回 registry_error", async () => {
    await expect(harness.call(listRescueRpc, { poolId: "pool-00000000" })).rejects.toThrow("项目不存在，可能已被删除，请刷新页面");
    await writeFile(path.join(harness.dataDir, "registry.json"), "{ broken");
    await harness.restart();
    await expect(list()).resolves.toEqual({ blockedReason: "registry_error", items: [] });
  });
});

describe("resolveRescue", () => {
  type Input = RpcInput<typeof resolveRescueRpc>;
  type Item = Awaited<ReturnType<typeof addRescue>>;
  const input = ({ repo, ref, sha }: Item, patch: Partial<Input> = {}): Input => ({ poolId, repo, ref, sha, action: "delete", ...patch });
  const resolve = (item: Item, patch: Partial<Input> = {}) => harness.call(resolveRescueRpc, input(item, patch));
  const restore = (branchName: string): Partial<Input> => ({ action: "restore", branchName });
  /** 删除与恢复都被拒绝，ref 逐字不变。 */
  async function expectRejected(item: Item, patch: Partial<Input>): Promise<void> {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const before = await allRefs();
    for (const action of [{}, restore("rescued")]) {
      await expect(resolve(item, { ...action, ...patch })).resolves.toEqual({ ok: false, blockedReason: "check_failed" });
    }
    await expect(allRefs()).resolves.toBe(before);
    expect(refChanges()).toEqual([]);
  }

  it("T470 refs/heads/x 返回 check_failed", async () => {
    const item = await addRescue();
    await git("branch", "x", item.sha);
    await expectRejected(item, { ref: "refs/heads/x" });
  });

  it("T470 该仓列不出的 ref 返回 check_failed", async () => {
    await expectRejected(await addRescue(), { ref: "refs/polydesk/rescue/work2/20990102T030405678Z" });
    // 属于另一个仓的 ref 也一样
    await expectRejected(await addRescue({ repo: "backend", desk: "work3", subject: "后端的改动" }), { repo: "frontend" });
  });

  it("T470 sha 不符返回 check_failed", async () => {
    const item = await addRescue();
    await expectRejected(item, { sha: await git("rev-parse", "HEAD") });
    await expectRejected(item, { sha: item.sha.slice(0, 12) });
    await expectRejected(item, { sha: "" });
  });

  it.each([["同名", "feat"], ["是已有分支的下级", "feat/sub"]])("T470 恢复为已有分支名返回 branch_exists：%s", async (_title, branchName) => {
    const item = await addRescue();
    await git("branch", "feat", "HEAD");
    const before = await allRefs();
    await expect(resolve(item, restore(branchName))).resolves.toEqual({ ok: false, blockedReason: "branch_exists" });
    await expect(allRefs()).resolves.toBe(before);
    expect(refChanges()).toEqual([]);
  });

  it("T470 rescue ref 读取失败返回 check_failed", async () => {
    const item = await addRescue();
    harness.onGit((args) => args[0] === "for-each-ref", async () => "fail");
    await expectRejected(item, {});
  });

  it("T470 长命令名额一直占满：到 deadline 返回 check_failed，删除与恢复都没有执行 update-ref -d 或 git branch，放行之后也不执行", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const item = await addRescue();
    const before = await allRefs();
    const release = await harness.holdGit({ slots: 3 });
    const startedAt = Date.now();
    await expect(Promise.all([resolve(item), resolve(item, restore("rescued"))])).resolves.toEqual([
      { ok: false, blockedReason: "check_failed" },
      { ok: false, blockedReason: "check_failed" },
    ]);
    expect(Date.now() - startedAt).toBeLessThan(20_000);
    await release();
    await harness.waitGitIdle();
    await expect(allRefs()).resolves.toBe(before);
    expect(refChanges()).toEqual([]);
  }, 60_000);

  it("T470 删除只删除指定的 rescue ref", async () => {
    const item = await addRescue();
    await addRescue({ desk: "work3", subject: "另一个提交" });
    await git("update-ref", "refs/polydesk/rescue/work2/20270102T030405678Z", item.sha); // 同一提交的另一个 ref
    const before = await allRefs();
    await expect(resolve(item)).resolves.toEqual({ ok: true });
    await expect(allRefs()).resolves.toBe(before.split("\n").filter((line) => !line.endsWith(item.ref)).join("\n"));
  });

  it("T470 恢复后分支指向该提交", async () => {
    const item = await addRescue();
    await expect(resolve(item, restore("rescued/demo"))).resolves.toEqual({ ok: true, branch: "rescued/demo" });
    await expect(git("rev-parse", "refs/heads/rescued/demo")).resolves.toBe(item.sha);
    await expect(git("rev-parse", item.ref)).resolves.toBe(item.sha);
    // 已被新分支包含，下次列出时删除
    await expect(list()).resolves.toEqual({ items: [] });
    await expect(allRefs()).resolves.not.toContain(item.ref);
  });

  it("P2a 恢复出的分支含原 detached 提交", async () => {
    await harness.seedDesk("work2");
    const deskRepo = path.join(harness.deskPath("work2"), "frontend");
    const first = await harness.fixture.commit(deskRepo, "a.txt", "a\n");
    const sha = await harness.fixture.commit(deskRepo, "b.txt", "b\n");
    await expect(harness.deps.repo.writeRescueRef(deskRepo, "work2", utcStamp(new Date()), sha)).resolves.toEqual({ ok: true });
    await expect(harness.deps.repo.switchDetach(deskRepo, MAIN)).resolves.toEqual({ ok: true, value: { hookError: null } });
    const { items } = await list();
    expect(items).toMatchObject([{ repo: "frontend", desk: "work2", sha, subject: "add b.txt" }]);
    await expect(harness.call(resolveRescueRpc, { poolId, repo: "frontend", ref: items[0].ref, sha, ...restore("rescued") })).resolves.toEqual({ ok: true, branch: "rescued" });
    await expect(git("rev-list", `${MAIN}..rescued`)).resolves.toBe(`${sha}\n${first}`);
  });

  it.each([["not_owner", useOtherOwner], ["git_too_old", useOldGit]])("%s 时拒绝，ref 不变", async (blockedReason, arrange) => {
    const item = await addRescue();
    await arrange();
    const before = await allRefs();
    for (const patch of [{}, restore("rescued")]) {
      await expect(resolve(item, patch)).resolves.toEqual({ ok: false, blockedReason });
    }
    await expect(allRefs()).resolves.toBe(before);
  });

  it("registry.json 不可读时返回 registry_error，ref 不变", async () => {
    const item = await addRescue();
    await writeFile(path.join(harness.dataDir, "registry.json"), "{ broken");
    await harness.restart();
    const before = await allRefs();
    await expect(resolve(item)).resolves.toEqual({ ok: false, blockedReason: "registry_error" });
    await expect(allRefs()).resolves.toBe(before);
  });

  it.each<[string, Partial<Input>, string]>([
    ["项目不存在", { poolId: "pool-00000000" }, "项目不存在，可能已被删除，请刷新页面"],
    ["仓库不在项目中", { repo: "../work1/frontend" }, "项目中没有仓库「../work1/frontend」，请刷新页面"],
    ["恢复时没有分支名", { action: "restore" }, "恢复为分支时必须填写分支名"],
    ["分支名以 - 开头", restore("-D"), "分支名「-D」不合法"],
    ["分支名不合法", restore("a..b"), "分支名「a..b」不合法"],
  ])("%s 时报错，ref 不变", async (_title, patch, message) => {
    const item = await addRescue();
    const before = await allRefs();
    await expect(resolve(item, patch)).rejects.toThrow(message);
    await expect(allRefs()).resolves.toBe(before);
  });
});
