import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { knowledgeCollectRpc, knowledgeInboxRpc } from "../../shared/rpc";
import { createFakeMaestro, type FakeMaestro, seedCandidate } from "../../test/support/fake-maestro";
import { createHarness, type Harness } from "../../test/support/harness";
import { createMaestroRunner } from "../git/run";
import { readKnowledgeInbox } from "./knowledge";

let directory: string;
let harness: Harness;
let fake: FakeMaestro;
let poolId: string;
const inMain = (...parts: string[]): string => path.join(harness.fixture.mainDesk, ".workflow", ...parts);

beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-rpc-maestro-")));
  fake = await createFakeMaestro(directory);
  harness = await createHarness({ repos: [{ name: "frontend" }], maestroPath: fake.path });
  poolId = (await harness.registerPool()).id;
  await harness.seedDesk("work2");
  await harness.deps.registry.mutate(({ pools: [pool] }) => {
    pool.knowledgeEngine = "maestro";
    pool.desks[0].paseoWorkspaceId = "wks-main";
  });
  await mkdir(inMain());
});
afterEach(async () => {
  await harness.cleanup();
  await rm(directory, { recursive: true, force: true });
});

const inbox = (includeAuto?: boolean) => harness.call(knowledgeInboxRpc, { poolId, includeAuto });
const collect = () => harness.call(knowledgeCollectRpc, { poolId });
async function collectAll() {
  const { jobId } = await collect();
  if (jobId === undefined) throw new Error("收集没有启动");
  return harness.waitJob(jobId);
}

/** 主书桌目录下全部文件的内容与修改时间。 */
async function mainDesk(): Promise<Record<string, string>> {
  const dir = harness.fixture.mainDesk;
  const names = await readdir(dir, { recursive: true });
  return Object.fromEntries(await Promise.all(names.sort().map(async (name): Promise<[string, string]> => {
    const stats = await stat(path.join(dir, name));
    return [name, `${stats.mtimeMs} ${stats.isFile() ? await readFile(path.join(dir, name), "base64") : ""}`];
  })));
}

describe("knowledge.inbox", () => {
  it("N-05 没有待审 Session 时返回 0，不建立它，主书桌目录不变", async () => {
    const before = await mainDesk();
    expect(await inbox()).toEqual({ pending: 0, autoPending: 0, instruction: "", mainWorkspaceId: "wks-main", warnings: [] });
    expect(await mainDesk()).toEqual(before);
  });

  it("N-05 指令只含有待审候选的 Session，自动一类要 includeAuto", async () => {
    await seedCandidate(harness.deskPath("work2"), "s1", { title: "手动" });
    await seedCandidate(harness.deskPath("work2"), "s1", { title: "自动", sourceKind: "report-decision" });
    expect(await collectAll()).toMatchObject({ kind: "collect", status: "succeeded" });
    const manual = await inbox();
    expect(manual).toMatchObject({ pending: 1, autoPending: 1 });
    expect(manual.instruction).toContain("knowledge review polydesk-inbox --refresh");
    expect(manual.instruction).not.toContain("knowledge review polydesk-inbox-auto --refresh");
    expect((await inbox(true)).instruction).toContain("knowledge review polydesk-inbox-auto --refresh");
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ["review 退出码非 0", () => fake.fail("knowledge review", "exit1"), "模拟失败"],
    ["review 的输出不是 JSON", async () => {
      const { maestro } = harness.deps;
      harness.deps.maestro = { ...maestro, run: async (args, options) => ({ ...(await maestro.run(args, options)), ...(args[1] === "review" ? { stdout: "不是 JSON" } : {}) }) };
    }, "输出无法识别"],
    ["session.json 损坏、session list 没有列出", () => writeFile(inMain("sessions", "polydesk-inbox", "session.json"), "{"), "已损坏或版本不符"],
    ["主工作区没有 .workflow", () => rm(inMain(), { recursive: true }), "请先在主工作区初始化 Maestro"],
  ])("N-05 %s时只有原因，没有条数与指令", async (_title, breakInbox, reason) => {
    await seedCandidate(harness.fixture.mainDesk, "polydesk-inbox", {});
    expect(await inbox()).toMatchObject({ pending: 1 });
    await breakInbox();
    expect(await inbox()).toEqual({ detail: expect.stringContaining(reason), mainWorkspaceId: "wks-main", warnings: [] });
  });
});

describe("knowledge.inbox 的时限", () => {
  it("N-05 maestro 迟迟没有确认可用时，到时就返回原因，不等它结束", async () => {
    const maestro = createMaestroRunner({ maestroPath: fake.path, timeoutMs: 2_000 });
    harness.deps.maestro = maestro;
    await fake.fail("--version", "hang");
    const started = Date.now();
    const output = await readKnowledgeInbox(harness.deps, harness.paseo.api, { poolId }, 500);
    expect(output).toEqual({ detail: "Maestro 响应超时", mainWorkspaceId: "wks-main", warnings: [] });
    expect(Date.now() - started).toBeLessThan(1_800);
    expect(await maestro.available()).toMatchObject({ ok: false }); // 等挂起的进程被终止，否则测试退出后它还在
  });
});

describe("knowledge.collect", () => {
  it("N-05 运行中再次调用返回同一个 jobId，结束后才启动新的", async () => {
    let release = (): void => undefined;
    void harness.deps.poolQueue.run(`inbox:${poolId}`, () => new Promise<void>((resolve) => {
      release = resolve;
    }));
    const [first, second] = await Promise.all([collect(), collect()]);
    expect(first).toEqual({ jobId: expect.any(String), warnings: [] });
    expect(second).toEqual(first);
    expect(await collect()).toEqual(first);
    release();
    await harness.waitJob(first.jobId ?? "");
    expect((await collectAll()).jobId).not.toBe(first.jobId);
  });

  it("N-05 一次完整的手动收集不执行 promote，也不带 --refresh，不结束待审 Session", async () => {
    await seedCandidate(harness.deskPath("work2"), "s1", { title: "根目录", status: "promoted" });
    await seedCandidate(harness.fixture.mainDesk, "s2", { title: "主工作区", sourceKind: "report-decision" });
    const { status, steps } = await collectAll();
    expect(status).toBe("succeeded");
    expect(steps).toEqual([
      { desk: "work2", status: "done", message: "已收集 1 条" }, { desk: "work1", status: "done", message: "已收集 1 条" },
      { desk: "work1", status: "done", message: "已收集 2 条知识，待审 1 条，自动暂存 1 条", isNote: true },
    ]);
    const calls = harness.maestroCalls().map(({ args }) => args.join(" "));
    expect(calls.filter((line) => line.startsWith("knowledge stage "))).toHaveLength(2);
    expect(calls.filter((line) => /promote|--refresh|session complete/.test(line))).toEqual([]);
  });

  it("N-05 没有开启 Maestro 时两个 RPC 都只给原因，不启动进程", async () => {
    await harness.deps.registry.mutate(({ pools: [pool] }) => {
      pool.knowledgeEngine = "none";
    });
    expect(await inbox()).toEqual({ detail: expect.stringContaining("未开启 Maestro"), mainWorkspaceId: "wks-main", warnings: [] });
    expect(await collect()).toEqual({ detail: expect.stringContaining("未开启 Maestro"), warnings: [] });
    expect(harness.maestroCalls()).toEqual([]);
  });

  it("检查 Maestro 期间关闭它或移除项目时，不按旧设置启动", async () => {
    const { maestro, jobs } = harness.deps;
    const during = (change: () => Promise<unknown>): void => {
      harness.deps.maestro = { ...maestro, available: async () => {
        await change();
        return { ok: true };
      } };
    };
    during(() => harness.deps.registry.mutate(({ pools: [pool] }) => void (pool.knowledgeEngine = "none")));
    expect(await collect()).toEqual({ detail: expect.stringContaining("未开启 Maestro"), warnings: [] });
    await harness.deps.registry.mutate(({ pools: [pool] }) => void (pool.knowledgeEngine = "maestro"));
    during(() => harness.deps.registry.mutate((draft) => void (draft.pools = [])));
    await expect(collect()).rejects.toThrow("项目不存在");
    expect(jobs.running(poolId)).toEqual([]);
    expect(harness.maestroCalls()).toEqual([]);
  });

  it("检查 Maestro 期间改了知识来源时，按新的设置收集", async () => {
    const { maestro } = harness.deps;
    const source = path.join(directory, "extra");
    await seedCandidate(source, "s1", { title: "新来源" });
    harness.deps.maestro = { ...maestro, available: async () => {
      await harness.deps.registry.mutate(({ pools: [pool] }) => void (pool.knowledgeSources = [{ name: "extra", path: source }]));
      return { ok: true };
    } };
    const { steps } = await collectAll();
    expect(steps.map(({ desk }) => desk).join()).toContain("extra");
  });

  it("找不到书桌池时拒绝", async () => {
    for (const contract of [knowledgeInboxRpc, knowledgeCollectRpc]) {
      await expect(harness.call(contract, { poolId: "pool-ffffffff" })).rejects.toThrow("项目不存在");
    }
  });
});
