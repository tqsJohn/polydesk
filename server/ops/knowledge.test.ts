import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { knowledgeInboxRpc, syncWikiRpc } from "../../shared/rpc";
import { createFakeEvolve, type FakeEvolve, seedProposals, writeWiki } from "../../test/support/fake-evolve";
import { createHarness, type Harness } from "../../test/support/harness";
import type { PoolConfig } from "../types";
import { readKnowledgeInbox } from "./knowledge";

let directory: string;
let harness: Harness;
let fake: FakeEvolve;
let poolId: string;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-rpc-evolve-")));
  fake = await createFakeEvolve(directory);
  harness = await createHarness({ repos: [{ name: "frontend" }], evolvePath: fake.path });
  poolId = (await harness.registerPool()).id;
  await harness.seedDesk("work2");
  await harness.seedDesk("work3");
  await setPool((pool) => void (pool.knowledgeEngine = "evolve"));
});
afterEach(async () => {
  await harness.cleanup();
  await rm(directory, { recursive: true, force: true });
});

const setPool = (change: (pool: PoolConfig) => void): Promise<void> => harness.deps.registry.mutate(({ pools: [pool] }) => change(pool));
const inbox = () => harness.call(knowledgeInboxRpc, { poolId });
const sync = () => harness.call(syncWikiRpc, { poolId });
const wikiOf = (desk: string): string => path.join(harness.deskPath(desk), "wiki", "entries", "a.md");

/** 项目目录下全部文件的内容与修改时间。 */
async function readAll(): Promise<Record<string, string>> {
  const dir = harness.fixture.rootDir;
  const names = (await readdir(dir, { recursive: true })).filter((name) => !name.split(path.sep).includes(".git"));
  return Object.fromEntries(await Promise.all(names.sort().map(async (name): Promise<[string, string]> => {
    const stats = await stat(path.join(dir, name));
    return [name, `${stats.mtimeMs} ${stats.isFile() ? await readFile(path.join(dir, name), "base64") : ""}`];
  })));
}

describe("knowledge.inbox", () => {
  it("N-05 没有提案时为 0，不启动 evolve，不改动任何文件", async () => {
    await writeWiki(harness.fixture.mainDesk, { "a.md": "规则" });
    const before = await readAll();
    expect(await inbox()).toEqual({
      pending: 0, strays: [], outdated: ["work2", "work3"], command: `evolve kb ui --root ${harness.fixture.mainDesk}`, warnings: [],
    });
    expect(await fake.calls()).toEqual([]);
    expect(await readAll()).toEqual(before);
  });

  it("N-05 主书桌的条数、没有提到主书桌的提案、Wiki 不是最新的书桌各自列出", async () => {
    await writeWiki(harness.fixture.mainDesk, { "a.md": "规则" });
    await sync();
    await writeFile(wikiOf("work3"), "自己改的");
    await seedProposals(harness.fixture.mainDesk, "pending", "applied");
    await seedProposals(harness.deskPath("work2"), "pending", "pending");
    await seedProposals(path.join(harness.deskPath("work3"), "frontend"), "pending");
    expect(await inbox()).toMatchObject({
      pending: 1, strays: [{ place: "work2", pending: 2 }, { place: "work3/frontend", pending: 1 }], outdated: ["work3"], warnings: [],
    });
  });

  it.each([["exit1", "模拟失败"], ["garbage", "输出无法识别"]] as const)("N-05 主书桌的结果为 %s 时只有原因，没有条数；其他书桌的写在 warnings 中", async (behavior, reason) => {
    await writeWiki(harness.fixture.mainDesk, { "a.md": "规则" });
    await seedProposals(harness.fixture.mainDesk, "pending");
    await seedProposals(harness.deskPath("work2"), "pending");
    await fake.fail("kb changes", behavior);
    const output = await inbox();
    expect(output).not.toHaveProperty("pending");
    expect(output.detail).toContain(reason);
    expect(output.warnings).toEqual([expect.stringMatching(new RegExp(`^work2 的待审提案读取失败：.*${reason}`, "s"))]);
  });

  it("evolve 一直不结束时在期限内返回原因", async () => {
    await seedProposals(harness.fixture.mainDesk, "pending");
    await fake.fail("", "hang");
    const started = Date.now();
    const output = await readKnowledgeInbox(harness.deps, harness.paseo.api, { poolId }, 1_000);
    expect(output.detail).toContain("超时");
    expect(Date.now() - started).toBeLessThan(6_000);
  });

  it.each([undefined, "none", "maestro"] as const)("引擎为 %s 时写明没有启用；读取与同步都不执行", async (knowledgeEngine) => {
    await setPool((pool) => void (pool.knowledgeEngine = knowledgeEngine));
    await writeWiki(harness.fixture.mainDesk, { "a.md": "规则" });
    expect(await inbox()).toEqual({ detail: "项目没有启用 Evolve", warnings: [] });
    expect(await sync()).toEqual({ detail: "项目没有启用 Evolve", synced: [], warnings: [] });
    expect(harness.evolveCalls()).toEqual([]);
    expect(existsSync(wikiOf("work2"))).toBe(false);
  });
});

describe("knowledge.sync-wiki", () => {
  it("复制到全部其他书桌，再执行时都是最新；主书桌的不变", async () => {
    await writeWiki(harness.fixture.mainDesk, { "a.md": "规则" });
    expect(await sync()).toEqual({ synced: ["work2", "work3"], warnings: [] });
    for (const desk of ["work2", "work3"]) expect(await readFile(wikiOf(desk), "utf8")).toBe("规则");
    expect(await sync()).toEqual({ synced: [], warnings: [] });
    expect((await inbox()).outdated).toEqual([]);
    expect(await readdir(harness.fixture.mainDesk)).toEqual(["frontend", "wiki"]);
  });

  it("正在操作的书桌略过并写明；没有建完、正在删除的不同步；结束之后锁都已释放", async () => {
    await writeWiki(harness.fixture.mainDesk, { "a.md": "规则" });
    await harness.seedDesk("work4", "creating");
    const lease = harness.deps.deskLocks.tryAcquire(`${poolId}/work2`, { operation: "reset", signature: "reset" });
    expect(await sync()).toEqual({ synced: ["work3"], warnings: [expect.stringMatching(/^work2 未同步：.*重置/)] });
    expect([existsSync(wikiOf("work2")), existsSync(wikiOf("work4"))]).toEqual([false, false]);
    lease?.release();
    for (const desk of ["work2", "work3"]) expect(harness.deps.deskLocks.holder(`${poolId}/${desk}`)).toBeNull();
    expect((await sync()).synced).toEqual(["work2"]);
  });

  it("书桌有自己的改动时移到隔离区并写明；一张出错不影响其他的", async () => {
    await writeWiki(harness.fixture.mainDesk, { "a.md": "规则" });
    await sync();
    await writeFile(wikiOf("work2"), "自己改的");
    await rm(path.join(harness.deskPath("work3"), "wiki"), { recursive: true });
    await rm(path.join(harness.deskPath("work3"), ".evolve"), { recursive: true });
    await writeFile(path.join(harness.deskPath("work3"), ".evolve"), "占用了这个名称");
    const { synced, warnings } = await sync();
    expect(synced).toEqual(["work2"]);
    expect(warnings).toEqual([expect.stringMatching(/^work2：.*已移到待清理目录：/), expect.stringMatching(/^work3 未同步：/)]);
    const moved = /待清理目录：(\S+)$/.exec(warnings[0])?.[1] ?? "";
    expect(await readFile(path.join(moved, "entries", "a.md"), "utf8")).toBe("自己改的");
  });

  it("主书桌还没有 wiki/ 时写明原因，不改动书桌，也不把各书桌列为不是最新", async () => {
    expect(await inbox()).toMatchObject({ pending: 0, outdated: [], warnings: [expect.stringContaining("主工作区还没有 wiki/")] });
    expect(await sync()).toEqual({ detail: expect.stringContaining("主工作区还没有 wiki/"), synced: [], warnings: [] });
    expect(await readdir(harness.deskPath("work2"))).toEqual(["frontend"]);
  });

  it("归属标记不在时拒绝，没有改动", async () => {
    await writeWiki(harness.fixture.mainDesk, { "a.md": "规则" });
    await rm(path.join(harness.fixture.rootDir, ".polydesk-owner.json"));
    expect(await sync()).toEqual({ blockedReason: "not_owner", synced: [], warnings: [] });
    expect(existsSync(wikiOf("work2"))).toBe(false);
  });
});
