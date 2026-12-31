import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { JobSnapshot, JobStep } from "../shared/rpc";
import { createFakeMaestro, type FakeMaestro, seedCandidate, setStatus } from "../test/support/fake-maestro";
import { createMaestroRunner } from "./git/run";
import { createJobs } from "./jobs";
import type { KnowledgeCandidate } from "./knowledge-adapter";
import { collectAll, collectFromDesk, legacySources, readInbox } from "./knowledge-inbox";
import { createKeyedQueue } from "./locks";
import type { DeskContext, JobControl, MaestroRunner, PoolConfig, ServerDeps } from "./types";

let root: string;
let fake: FakeMaestro;
let deps: ServerDeps;
let pool: PoolConfig;
const at = (...parts: string[]): string => path.join(root, ...parts);
const inMain = (...parts: string[]): string => at("work1", ".workflow", ...parts);
const inInbox = (...parts: string[]): string => inMain("polydesk-inbox", ...parts);

const desk = (index: number): PoolConfig["desks"][number] => ({ index, name: `work${index}`, state: "ready" });
const repo = (name: string): PoolConfig["repos"][number] => ({ name, defaultRef: "refs/remotes/origin/main" });

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-inbox-")));
  fake = await createFakeMaestro(root);
  await mkdir(inMain(), { recursive: true });
  pool = {
    id: "pool-00000001", name: "测试系统", rootDir: root, mainDeskName: "work1", deskPrefix: "work", repos: [repo("frontend"), repo("backend")],
    syncFiles: [], copyIgnoredFiles: [], cacheDirNames: [], knowledgeEngine: "maestro", desks: [desk(1), desk(2), desk(3)], createdAt: "", updatedAt: "",
  };
  // 收集只用到这几项
  const used: Partial<ServerDeps> = { maestro: createMaestroRunner({ maestroPath: fake.path }), poolQueue: createKeyedQueue(), jobs: createJobs() };
  deps = used as ServerDeps;
});
afterEach(() => rm(root, { recursive: true, force: true }));

// ---- 收集 ----

async function runJob(run: (job: JobControl) => Promise<void>): Promise<JobSnapshot> {
  const jobId = deps.jobs.start({ poolId: "pool", kind: "collect", steps: [], leases: [], run });
  return new Promise((resolve) => {
    deps.jobs.watch(jobId, (snapshot) => {
      if (snapshot.status !== "running") resolve(snapshot);
    });
  });
}

/** 复位或拆除开头的收集，返回它写的 step。 */
async function auto(index = 2, options?: { limitMs?: number }): Promise<JobStep[]> {
  const { steps } = await runJob((job) => collectFromDesk(deps, job, { pool, desk: desk(index) } as DeskContext, options));
  return steps;
}

/** 点「收集经验」。steps 不含汇总，写成「来源/子仓 状态 说明」。 */
async function manual(options?: { limitMs?: number }): Promise<{ status: string; steps: string[]; summary: string }> {
  const { status, steps } = await runJob((job) => collectAll(deps, job, pool, options));
  expect(steps.map(({ isNote }) => isNote === true)).toEqual(steps.map((step) => step === steps.at(-1))); // 只有汇总不计入完成数
  const lines = steps.map(({ desk: label, repo: name, status: result, message }) => `${label}${name === undefined ? "" : `/${name}`} ${result} ${message}`);
  return { status, steps: lines.slice(0, -1), summary: lines.at(-1) ?? "" };
}

/** 假 maestro 恢复正常，之前的调用记录仍在。 */
const recover = async (): Promise<void> => {
  fake = await createFakeMaestro(root);
};

/** 在匹配的命令启动之前执行 action，或由它给出 stdout 代替执行。 */
function intercept(match: string, action: (args: readonly string[]) => Promise<string | void>): void {
  const { maestro } = deps;
  const run: MaestroRunner["run"] = async (args, options) => {
    const stdout = `${path.basename(options.cwd)} ${args.join(" ")}`.includes(match) ? await action(args) : undefined;
    return typeof stdout === "string" ? { ok: true, code: 0, stdout, stderr: "", timedOut: false, message: "" } : maestro.run(args, options);
  };
  deps.maestro = { ...maestro, run };
}

// ---- 读取结果 ----

/** 从 since 起含 match 的命令，写成「目录 参数」。 */
const commands = async (match: string, since = 0): Promise<string[]> =>
  (await fake.calls()).slice(since).map(({ cwd, args }) => `${path.basename(cwd)} ${args.join(" ")}`).filter((command) => command.includes(match));

interface Stored { candidate_id: string; title: string; content: string; category: string | null; payload?: { type?: string; keywords: string[] } }
async function stored(sessionId = "polydesk-inbox"): Promise<Stored[]> {
  const file = inMain("sessions", sessionId, "knowledge-delta.json");
  return existsSync(file) ? (JSON.parse(await readFile(file, "utf8")) as { candidates: Stored[] }).candidates : [];
}
const titles = async (sessionId?: string): Promise<string[]> => (await stored(sessionId)).map(({ title }) => title).sort();
async function storedId(title: string, sessionId?: string): Promise<string> {
  const found = (await stored(sessionId)).find((candidate) => candidate.title === title);
  if (!found) throw new Error(`待审区没有「${title}」`);
  return found.candidate_id;
}

async function counts(): Promise<{ pending: number; autoPending: number } | string> {
  const inbox = await readInbox(deps, pool, Date.now() + 15_000);
  return inbox.ok ? { pending: inbox.value.pending, autoPending: inbox.value.autoPending } : inbox.message;
}

/** 这条经验的来源，写成「来源/子仓 Session 状态」。 */
async function origins(title: string): Promise<string[]> {
  const files = (await readdir(inInbox())).filter((name) => name.endsWith(".json"));
  const notes = await Promise.all(files.map(async (name) => JSON.parse(await readFile(inInbox(name), "utf8")) as {
    title: string; sources: Array<{ desk: string; repo?: string; session: string; status: string }>;
  }));
  return notes.filter((note) => note.title === title)
    .flatMap(({ sources }) => sources.map((item) => `${item.desk}${item.repo === undefined ? "" : `/${item.repo}`} ${item.session} ${item.status}`));
}

/** 目录下全部文件的内容与修改时间。 */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const names = await readdir(dir, { recursive: true });
  const entries = await Promise.all(names.sort().map(async (name): Promise<[string, string]> => {
    const stats = await stat(path.join(dir, name));
    return [name, `${stats.mtimeMs} ${stats.isFile() ? await readFile(path.join(dir, name), "utf8") : ""}`];
  }));
  return Object.fromEntries(entries);
}

/** 用户标为不要的，每行一个候选 ID。 */
const dismiss = (...ids: string[]): Promise<void> => writeFile(inInbox("dismissed.txt"), `${ids.join("\n")}\n`);
const seed = (dir: string, title: string, fields: Partial<KnowledgeCandidate> = {}, session = "s1"): Promise<string> =>
  seedCandidate(at(dir), session, { title, content: `${title} 的正文`, ...fields });
const automatic = { sourceKind: "report-constraint" };
const breakSession = (dir: string, session: string): Promise<void> => writeFile(at(dir, ".workflow", "sessions", session, "session.json"), "{ 不是 JSON");
const endSession = (session: string): Promise<void> =>
  writeFile(inMain("sessions", session, "session.json"), JSON.stringify({ schema_version: "session/3.0", session_id: session, objective: "PolyDesk 待审核知识", status: "completed" }));

describe("收集的范围", () => {
  it.each([["工作区根目录", "work2", "work2"], ["仓库", "work2/frontend", "work2/frontend"], ["待清理目录", ".polydesk-quarantine/work4-1", "待清理目录 work4-1"]])(
    "N-05 %s 中待审、入库中与已入库的都进入待审区，已否决的不进入", async (_title, dir, label) => {
      for (const status of ["pending", "promoted", "promoting", "rejected"]) await seed(dir, status, { status });
      const { status, steps, summary } = await manual();
      expect([status, summary]).toEqual(["succeeded", "work1 done 已收集 3 条知识，待审 3 条，自动暂存 0 条"]);
      expect(steps.sort()).toEqual(["work1 done 已收集 0 条", `${label} done 已收集 3 条`]);
      expect(await titles()).toEqual(["pending", "promoted", "promoting"]);
      expect(await origins("promoted")).toEqual([`${label} s1 promoted`]);
    });

  it("N-05 自动收集只读这张书桌的根目录与各子仓，Run 中的也收", async () => {
    await seed("work2", "根目录");
    await seedCandidate(at("work2"), "s1", { title: "Run 中的" }, { runId: "r1" });
    await seed("work2/backend", "-以横线开头");
    await seed("work3", "别的工作区");
    expect(await auto()).toEqual([{ desk: "work2", status: "done", message: "已收集 3 条知识，待审 3 条，自动暂存 0 条" }]);
    expect(await titles()).toEqual(["-以横线开头", "Run 中的", "根目录"]);
    expect(await commands("work3 ")).toEqual([]);
  });

  it("N-05 自动暂存的进入单独的 polydesk-inbox-auto，不计入待审条数", async () => {
    await seed("work2", "手动");
    await seed("work2", "自动", automatic);
    expect(await auto()).toEqual([{ desk: "work2", status: "done", message: "已收集 2 条知识，待审 1 条，自动暂存 1 条" }]);
    expect([await titles(), await titles("polydesk-inbox-auto")]).toEqual([["手动"], ["自动"]]);
  });

  it("N-05 主书桌根目录只收待审的，跳过待审 Session，也不提示近似条数；它的子仓照一般来源", async () => {
    for (const dir of ["work1", "work1/frontend"]) {
      await seed(dir, `${dir} 待审`);
      await seed(dir, `${dir} 已入库`, { status: "promoted" });
      await mkdir(at(dir, ".workflow", "knowhow"));
      for (const name of ["TIP-1.md", "TIP-2.md"]) await writeFile(at(dir, ".workflow", "knowhow", name), "正文\n");
    }
    const expected = {
      status: "succeeded",
      steps: ["work1 done 已收集 1 条", "work1/frontend done 已收集 2 条；另有约 1 条直接写入的条目没有经过暂存，不会收集"],
      summary: "work1 done 已收集 3 条知识，待审 3 条，自动暂存 0 条",
    };
    expect(await manual()).toEqual(expected);
    const since = (await fake.calls()).length;
    expect((await manual()).summary).toBe("work1 done 已收集 0 条知识，待审 3 条，自动暂存 0 条");
    // 待审区只在开头读一次，不再当作来源
    expect(await commands("review polydesk-inbox", since)).toHaveLength(1);
    expect(await titles()).toEqual(["work1 待审", "work1/frontend 已入库", "work1/frontend 待审"]);
  });

  it("N-05 知识来源只收手动暂存且待审的", async () => {
    pool.knowledgeSources = [{ name: "old", path: at("old") }];
    await seed("old", "手动待审");
    await seed("old", "手动已入库", { status: "promoted" });
    await seed("old", "自动待审", automatic);
    expect(legacySources(pool).map(({ label, dir }) => [label, dir])).toEqual([["知识来源 old", at("old")]]);
    expect((await manual()).steps).toContain("知识来源 old done 已收集 1 条");
    expect([await titles(), await titles("polydesk-inbox-auto")]).toEqual([["手动待审"], []]);
  });

  it("N-05 知识来源与书桌同名时各有一条 step，来源读取失败仍为 failed", async () => {
    pool.knowledgeSources = [{ name: "work2", path: at("old") }];
    await seed("old", "旧的");
    await seed("work2", "新的");
    intercept("old session list", async () => "不是 JSON");
    const { status, steps } = await manual();
    expect(steps.filter((step) => step.includes("work2"))).toEqual(["work2 done 已收集 1 条", "知识来源 work2 failed 已收集 0 条；maestro session list 的输出无法识别"]);
    expect(status).toBe("failed");
  });

  it("N-05 来源是另一个系统的主书桌时，不收它的待审 Session，写明还有几个", async () => {
    pool.knowledgeSources = [{ name: "other", path: at("other") }];
    await seed("other", "对方自己记的");
    // 待审 Session 中的候选都由插件重新暂存，自动一类的 source_kind 也是 manual
    await seed("other", "对方不要的", {}, "polydesk-inbox");
    await seed("other", "对方自动暂存的", {}, "polydesk-inbox-auto-2");
    await mkdir(at("other", ".workflow", "knowhow"));
    await writeFile(at("other", ".workflow", "knowhow", "TIP-1.md"), "正文\n");
    const { status, steps } = await manual();
    expect(status).toBe("succeeded");
    expect(steps).toContain("知识来源 other done 已收集 1 条；另有 2 个待审 Session 属于其他项目，由该项目自行整理，未收集");
    expect([await titles(), await titles("polydesk-inbox-auto")]).toEqual([["对方自己记的"], []]);
    expect(await commands("other knowledge review polydesk-inbox")).toEqual([]);

    await seed("work2", "混进工作区的", {}, "polydesk-inbox");
    expect((await auto())[0]).toEqual({
      desk: "work2", status: "done", message: "已收集 0 条知识，待审 1 条，自动暂存 0 条；另有 1 个待审 Session 属于其他项目，由该项目自行整理，未收集",
    });
  });

  it("N-05 .workflow 是 symlink 的不算来源", async () => {
    await seed("work2", "知识");
    await mkdir(at("work3"));
    await symlink(at("work2", ".workflow"), at("work3", ".workflow"));
    expect((await manual()).steps).toEqual(["work2 done 已收集 1 条", "work1 done 已收集 0 条"]);
    expect(await auto(3)).toEqual([]);
  });

  it("N-05 磁盘上找不到经验记录而 session list 不为空时，逐个读取列出的 Session", async () => {
    await mkdir(at("work2", ".workflow"), { recursive: true });
    intercept("work2 session list", async () => JSON.stringify({ result: [{ session_id: "moved", status: "open" }] }));
    intercept("work2 knowledge review moved", async () => JSON.stringify({
      ledger_count: 0,
      candidates: [{
        candidate_id: "KDC-1", target: "knowhow", title: "新目录结构中的", content: "正文", category: null, source_kind: "manual", action: "propose", status: "pending", evidence_refs: [],
      }],
    }));
    expect((await auto())[0].message).toBe("已收集 1 条知识，待审 1 条，自动暂存 0 条");
    expect(await titles()).toEqual(["新目录结构中的"]);
  });

  it.each([undefined, "none"] as const)("N-05 引擎为 %s 时不启动进程、不写 step 与文件", async (knowledgeEngine) => {
    pool = { ...pool, knowledgeEngine };
    await seed("work2", "知识");
    const before = await snapshot(root);
    expect(await auto()).toEqual([]);
    expect(await snapshot(root)).toEqual(before);
  });

  it("N-05 书桌没有经验目录时没有 step；主书桌没有初始化时写明原因", async () => {
    await mkdir(at("work2"));
    expect(await auto()).toEqual([]);
    expect(await commands("")).toEqual([]);
    await seed("work2", "知识");
    await rm(inMain(), { recursive: true });
    expect(await auto()).toEqual([{ desk: "work2", status: "skipped", message: expect.stringContaining("知识未收集完：主工作区没有 .workflow/，请先在主工作区初始化 Maestro") }]);
    expect(existsSync(inMain())).toBe(false);
  });
});

describe("重复收集", () => {
  it("N-05 收集前后来源目录的内容与修改时间不变，重复收集条目不增加", async () => {
    pool.knowledgeSources = [{ name: "old", path: at("old") }];
    for (const dir of ["work2", "work2/frontend", "old"]) await seed(dir, dir);
    const before = [await snapshot(at("work2")), await snapshot(at("old"))];
    await auto();
    await manual();
    const main = await snapshot(at("work1"));
    expect((await auto())[0].message).toBe("已收集 0 条知识，待审 3 条，自动暂存 0 条");
    expect((await manual()).summary).toBe("work1 done 已收集 0 条知识，待审 3 条，自动暂存 0 条");
    expect([await snapshot(at("work2")), await snapshot(at("old"))]).toEqual(before);
    expect(await snapshot(at("work1"))).toEqual(main);
    expect(await commands(" knowledge stage ")).toHaveLength(3);
  });

  it("N-05 两张书桌有同一条经验时只有 1 条，来源说明中有两个来源", async () => {
    for (const dir of ["work2", "work3/frontend"]) await seed(dir, "同一条", { keywords: [dir] });
    expect((await manual()).summary).toBe("work1 done 已收集 1 条知识，待审 1 条，自动暂存 0 条");
    expect(await origins("同一条")).toEqual(["work2 s1 pending", "work3/frontend s1 pending"]);
  });

  it("N-05 标题与正文相同而类型或分类不同时各是一条；省略时按默认的类型与分类比较", async () => {
    const same = { title: "同名", content: "同样的正文" };
    for (const [session, fields] of [
      ["s1", { type: "tip" }], ["s2", { type: "recipe" }], ["s3", { type: null }], ["s4", { type: "tip", category: "ops" }],
      ["s5", { target: "spec", type: null, category: "arch" }], ["s6", { target: "spec", type: null, category: "learning" }], ["s7", { target: "spec", type: null }],
    ] as Array<[string, Partial<KnowledgeCandidate>]>) await seed("work2", "同名", { ...same, ...fields }, session);
    expect((await auto())[0].message).toBe("已收集 5 条知识，待审 5 条，自动暂存 0 条");
    expect(await origins("同名")).toHaveLength(7);
  });

  it("N-05 先自动、后手动暂存同一内容时改在手动一类出现，两个条数不重复计；不要之后都不再计", async () => {
    await seed("work2", "同一条", automatic);
    await auto();
    expect(await counts()).toEqual({ pending: 0, autoPending: 1 });
    await seed("work3", "同一条", { keywords: ["k1"] });
    expect(await auto(3)).toEqual([{ desk: "work3", status: "done", message: "已收集 1 条知识，待审 1 条，自动暂存 0 条" }]);
    expect(await titles()).toEqual(["同一条"]);
    await dismiss(await storedId("同一条"));
    expect(await counts()).toEqual({ pending: 0, autoPending: 0 });
    expect((await manual()).summary).toBe("work1 done 已收集 0 条知识，待审 0 条，自动暂存 0 条");
  });

  it("N-05 先手动、后自动暂存同一内容时自动一类不增加", async () => {
    await seed("work2", "同一条");
    await seed("work3", "同一条", automatic);
    expect((await manual()).summary).toBe("work1 done 已收集 1 条知识，待审 1 条，自动暂存 0 条");
    expect(await titles("polydesk-inbox-auto")).toEqual([]);
    expect(await origins("同一条")).toEqual(["work2 s1 pending", "work3 s1 pending"]);
  });

  it("N-05 自动一类中已入库、已标不要与已否决的，之后手动暂存同样内容时不再暂存，条数不变，只补来源", async () => {
    const names = ["入库", "不要", "否决"];
    for (const name of names) await seed("work2", name, automatic);
    await auto();
    await setStatus(at("work1"), "polydesk-inbox-auto", await storedId("入库", "polydesk-inbox-auto"), "promoted");
    await setStatus(at("work1"), "polydesk-inbox-auto", await storedId("否决", "polydesk-inbox-auto"), "rejected");
    await dismiss(await storedId("不要", "polydesk-inbox-auto"));
    const [before, since] = [await counts(), (await fake.calls()).length];
    for (const name of names) await seed("work3", name, { keywords: ["另加的关键词"] });
    expect(await auto(3)).toEqual([{ desk: "work3", status: "done", message: "已收集 0 条知识，待审 0 条，自动暂存 0 条" }]);
    expect(await commands(" knowledge stage ", since)).toEqual([]);
    expect(before).toEqual({ pending: 0, autoPending: 0 });
    expect(await counts()).toEqual(before);
    for (const name of names) expect(await origins(name)).toEqual(["work2 s1 pending", "work3 s1 pending"]);
  });

  it("N-05 待审区中已入库、已否决与写进 dismissed.txt 的不计入条数，再次收集也不重新出现", async () => {
    for (const name of ["入库", "否决", "不要", "待审"]) await seed("work2", name);
    await auto();
    await setStatus(at("work1"), "polydesk-inbox", await storedId("入库"), "promoted");
    await setStatus(at("work1"), "polydesk-inbox", await storedId("否决"), "rejected");
    await dismiss("KDC-0000000000000000", ` ${await storedId("不要")} `);
    expect(await counts()).toEqual({ pending: 1, autoPending: 0 });
    expect((await auto())[0].message).toBe("已收集 0 条知识，待审 1 条，自动暂存 0 条");
    expect(await stored()).toHaveLength(4);
  });

  it("N-05 待审 Session 结束后改用 -2，两者的条数合并", async () => {
    await seed("work2", "第一条");
    await auto();
    await endSession("polydesk-inbox");
    await seed("work2", "第二条");
    expect((await auto())[0].message).toBe("已收集 1 条知识，待审 2 条，自动暂存 0 条");
    await endSession("polydesk-inbox-2");
    await seed("work2", "第三条");
    expect((await auto())[0].message).toBe("已收集 1 条知识，待审 3 条，自动暂存 0 条");
    expect([await titles(), await titles("polydesk-inbox-2"), await titles("polydesk-inbox-3")]).toEqual([["第一条"], ["第二条"], ["第三条"]]);
  });
});

describe("失败与恢复", () => {
  it("N-05 证据文件已在而上次暂存失败时，再次收集能补上", async () => {
    await seed("work2", "知识");
    await fake.fail("knowledge stage", "exit1");
    expect(await auto()).toEqual([{
      desk: "work2", status: "skipped",
      message: expect.stringMatching(/^知识未收集完：工作区根目录：Session s1 的「知识」未暂存：.*模拟失败.*。之后可用「收集知识」补充收集；已收集 0 条知识，待审 0 条/),
    }]);
    expect((await readdir(inInbox())).filter((name) => name.endsWith(".md"))).toHaveLength(1);
    expect(await counts()).toEqual({ pending: 0, autoPending: 0 });
    await recover();
    expect((await manual()).summary).toBe("work1 done 已收集 1 条知识，待审 1 条，自动暂存 0 条");
  });

  it.each([
    ["退出码非 0", () => fake.fail("knowledge review broken", "exit1"), "模拟失败"],
    ["挂起", async () => {
      deps.maestro = createMaestroRunner({ maestroPath: fake.path, timeoutMs: 1_500 });
      await fake.fail("knowledge review broken", "hang");
    }, "超时"],
    ["输出不是 JSON", async () => intercept("knowledge review broken", async () => "不是 JSON"), "maestro knowledge review 的输出无法识别"],
    ["输出缺少字段", async () => intercept("knowledge review broken", async () => JSON.stringify({ candidates: [] })), "maestro knowledge review 的输出无法识别"],
  ])("N-05 一个来源的 review %s 时算读取失败，其余照常", async (_title, breakReview, reason) => {
    await seed("work2", "读不出", {}, "broken");
    await seed("work2", "同一来源的");
    await seed("work3", "另一来源的");
    await breakReview();
    const { status, steps, summary } = await manual();
    expect(status).toBe("failed");
    expect(steps[0]).toMatch(new RegExp(`^work2 failed 已收集 1 条；Session broken 读取失败：.*${reason}`));
    expect(steps[1]).toBe("work3 done 已收集 1 条");
    expect(summary).toBe("work1 skipped 已收集 2 条知识，待审 2 条，自动暂存 0 条；有 1 个来源未收集完，原因见各来源，处理后请再次点「收集知识」");
  });

  it("N-05 来源有读不出的 Session 时不报告收完；只是 session.json 损坏而仍能读出的照样收进来", async () => {
    await seed("work2", "能读出", {}, "s1");
    await seed("work2", "读不出", {}, "s2");
    await seed("work2", "正常", {}, "s3");
    await breakSession("work2", "s1");
    await breakSession("work2", "s2");
    await fake.fail("knowledge review s2", "exit1");
    expect(await auto()).toEqual([{
      desk: "work2", status: "skipped", message: expect.stringMatching(/^知识未收集完：工作区根目录：Session s2 读取失败：.*已收集 2 条知识，待审 2 条/),
    }]);
    expect(await titles()).toEqual(["正常", "能读出"].sort());
    expect((await manual()).steps[0]).toMatch(/^work2 failed 已收集 0 条；Session s2 读取失败：/);
    await recover();
    expect((await manual()).summary).toBe("work1 done 已收集 1 条知识，待审 3 条，自动暂存 0 条");
  });

  it("N-05 Run 的 run.json 损坏、review 不报错地略过它时，也不报告收完", async () => {
    await seedCandidate(at("work2"), "s1", { title: "Run 中的" }, { runId: "r1" });
    await seed("work2", "Session 的");
    const runFile = at("work2", ".workflow", "sessions", "s1", "runs", "r1", "run.json");
    await writeFile(runFile, "{ 不是 JSON");
    expect(await auto()).toEqual([{
      desk: "work2", status: "skipped", message: expect.stringMatching(/^知识未收集完：工作区根目录：Session s1 有 1 个 Run 的知识未能读取.*已收集 1 条知识/),
    }]);
    expect((await manual()).status).toBe("failed");
    await writeFile(runFile, JSON.stringify({ run_id: "r1" }));
    expect((await manual()).summary).toBe("work1 done 已收集 1 条知识，待审 2 条，自动暂存 0 条");
  });

  it("N-05 待审 Session 损坏时没有条数，也不暂存任何内容", async () => {
    await seed("work2", "第一条");
    await auto();
    await seed("work2", "第二条");
    await breakSession("work1", "polydesk-inbox");
    const [before, since] = [await snapshot(at("work1")), (await fake.calls()).length];
    const reason = "待审 Session polydesk-inbox 已损坏或版本不符，Maestro 没有列出它";
    expect(await counts()).toBe(reason);
    expect(await auto()).toEqual([{ desk: "work2", status: "skipped", message: `知识未收集完：${reason}。之后可用「收集知识」补充收集` }]);
    expect(await manual()).toEqual({ status: "failed", steps: ["work2 skipped 待审区读取失败，未收集", "work1 skipped 待审区读取失败，未收集"], summary: `work1 failed 未收集：${reason}` });
    expect(await commands(" knowledge stage ", since)).toEqual([]);
    expect(await commands(" session open ", since)).toEqual([]);
    expect(await snapshot(at("work1"))).toEqual(before);
  });

  it("N-05 只建了一半的待审 Session 按不存在处理，收集时补建；有任何记录的仍按损坏处理", async () => {
    await seed("work2", "知识");
    await mkdir(inMain("sessions", "polydesk-inbox", "receipts"), { recursive: true });
    expect(await counts()).toEqual({ pending: 0, autoPending: 0 });
    expect((await auto())[0].message).toBe("已收集 1 条知识，待审 1 条，自动暂存 0 条");
    expect(await titles()).toEqual(["知识"]);
    await rm(inMain("sessions", "polydesk-inbox", "session.json"));
    expect(await counts()).toContain("已损坏或版本不符");
    await mkdir(inMain("sessions", "polydesk-inbox-auto", "runs", "r1"), { recursive: true });
    await rm(inMain("sessions", "polydesk-inbox"), { recursive: true });
    expect(await counts()).toContain("polydesk-inbox-auto 已损坏或版本不符");
  });

  it("N-05 dismissed.txt 读不出时没有条数，也不暂存任何内容", async () => {
    await seed("work2", "知识");
    await mkdir(inInbox("dismissed.txt"), { recursive: true });
    expect(await counts()).toContain("EISDIR");
    expect(await auto()).toEqual([{ desk: "work2", status: "skipped", message: expect.stringMatching(/^知识未收集完：EISDIR/) }]);
    expect(await commands(" knowledge stage ")).toEqual([]);
  });

  it("N-05 无法访问的来源算读取失败，不当作没有经验", async () => {
    await seed("work2", "知识");
    await seed("work3", "知识三");
    await chmod(at("work2"), 0o000);
    try {
      const { status, steps } = await manual();
      expect(status).toBe("failed");
      const denied = expect.stringMatching(/ failed 已收集 0 条；.*EACCES/);
      expect(steps).toEqual([denied, denied, denied, "work3 done 已收集 1 条", "work1 done 已收集 0 条"]);
    } finally {
      await chmod(at("work2"), 0o700);
    }
  });

  it("N-05 轮到之前 .workflow 已被移走而书桌目录还在时算读取失败，之后能从隔离区收到", async () => {
    await seed("work2", "先收的");
    await seed("work3", "被移走的");
    // 读 work2 时拆除了 work3：.workflow 移进隔离区，书桌目录还在
    await mkdir(at(".polydesk-quarantine", "work3-1"), { recursive: true });
    intercept("work2 knowledge review", () => rename(at("work3", ".workflow"), at(".polydesk-quarantine", "work3-1", ".workflow")));
    const { status, steps, summary } = await manual();
    expect(status).toBe("failed");
    expect(steps[1]).toBe("work3 failed 已收集 0 条；它的 .workflow/ 已被移走（可能在待清理目录），未能读取，可再次收集");
    expect(summary).toContain("有 1 个来源未收集完");
    expect(await titles()).toEqual(["先收的"]);
    deps.maestro = createMaestroRunner({ maestroPath: fake.path });
    expect((await manual()).summary).toBe("work1 done 已收集 1 条知识，待审 2 条，自动暂存 0 条");
  });

  it.each([["review 即将执行时", "work2 knowledge review s1"], ["列出之后", "work2 session list"]])("N-05 经验记录在%s消失时不报告收完", async (_title, moment) => {
    await seed("work2", "消失的");
    intercept(moment, () => rm(at("work2", ".workflow", "sessions", "s1", "knowledge-delta.json")));
    expect(await auto()).toEqual([{
      desk: "work2", status: "skipped", message: expect.stringMatching(/^知识未收集完：工作区根目录：Session s1 有一份 knowledge-delta\.json 在读取途中消失.*已收集 0 条知识/),
    }]);
  });

  it("N-05 证据文件被改动或删除后再次收集，内容恢复为正文，条数不变", async () => {
    await seed("work2", "改动");
    await seed("work2", "删除");
    await auto();
    const evidence = (await readdir(inInbox())).filter((name) => name.endsWith(".md")).sort();
    const contents = (): Promise<string[]> => Promise.all(evidence.map((name) => readFile(inInbox(name), "utf8")));
    const before = await contents();
    expect([...before].sort()).toEqual(["删除 的正文", "改动 的正文"]);
    await writeFile(inInbox(evidence[0]), "被改动");
    await rm(inInbox(evidence[1]));
    expect((await auto())[0]).toEqual({ desk: "work2", status: "done", message: "已收集 0 条知识，待审 2 条，自动暂存 0 条" });
    expect(await contents()).toEqual(before);
  });

  it("N-05 来源目录在读取途中消失时只有它算失败，不影响其他来源", async () => {
    for (const dir of ["work2", "work2/frontend", "work3"]) await seed(dir, dir);
    await seed("work2", "第二个 Session", {}, "s2");
    // 读完 s1 之后整张书桌消失
    intercept("work2 knowledge review s2", () => rm(at("work2"), { recursive: true }));
    const { status, steps, summary } = await manual();
    expect(status).toBe("failed");
    expect(steps).toEqual([
      expect.stringMatching(/^work2 failed 已收集 1 条；Session s2 读取失败：/), expect.stringMatching(/^work2\/frontend failed 已收集 0 条；/),
      "work3 done 已收集 1 条", "work1 done 已收集 0 条",
    ]);
    expect(summary).toContain("已收集 2 条知识，待审 2 条");
    expect(existsSync(at("work2"))).toBe(false);
  });
});

describe("限时", () => {
  it("N-05 排队超时的收集立即结束，放行后不执行任何命令", async () => {
    await seed("work2", "知识");
    let release = (): void => undefined;
    const holding = deps.poolQueue.run(`inbox:${pool.id}`, () => new Promise<void>((resolve) => {
      release = resolve;
    }));
    // 先确认 maestro 可用，之后不应再启动任何进程
    await deps.maestro.available();
    const [main, calls] = [await snapshot(at("work1")), await fake.calls()];
    expect(await auto(2, { limitMs: 300 })).toEqual([{ desk: "work2", status: "skipped", message: "知识未收集完：排队超时。之后可用「收集知识」补充收集" }]);
    expect(await manual({ limitMs: 300 })).toEqual({
      status: "succeeded", steps: ["work2", "work1"].map((name) => `${name} skipped 已超时，请再次点「收集知识」`), summary: "work1 skipped 未收集：排队超时",
    });
    release();
    await holding;
    await deps.poolQueue.run(`inbox:${pool.id}`, async () => undefined);
    expect(await fake.calls()).toEqual(calls);
    expect(await snapshot(at("work1"))).toEqual(main);
  });

  it("N-05 到时停止后，手动收集能从已拆除书桌的隔离区补齐", async () => {
    await seed("work2", "已读到", {}, "s1");
    await seed("work2", "没轮到", {}, "s2");
    await fake.fail("knowledge review s2", "hang");
    expect(await auto(2, { limitMs: 3_000 })).toEqual([{
      desk: "work2", status: "skipped", message: "知识未收集完：时间已到。之后可用「收集知识」补充收集；已收集 1 条知识，待审 1 条，自动暂存 0 条",
    }]);
    await recover();
    await mkdir(at(".polydesk-quarantine"));
    await rename(at("work2"), at(".polydesk-quarantine", "work2-20261225"));
    pool.desks = [desk(1), desk(3)];
    expect(await manual()).toEqual({
      status: "succeeded", steps: ["work1 done 已收集 0 条", "待清理目录 work2-20261225 done 已收集 1 条"], summary: "work1 done 已收集 1 条知识，待审 2 条，自动暂存 0 条",
    });
  });

  it("N-05 手动收集到时停止时，没有轮到的来源写明再点一次", async () => {
    await seed("work2", "知识");
    await seed("work3", "没轮到");
    await fake.fail("knowledge review s1", "hang");
    const { status, steps, summary } = await manual({ limitMs: 2_000 });
    expect(status).toBe("succeeded");
    expect(steps).toEqual([
      "work2 skipped 已收集 0 条；已超时，请再次点「收集知识」", "work3 skipped 已超时，请再次点「收集知识」", "work1 skipped 已超时，请再次点「收集知识」",
    ]);
    expect(summary).toBe("work1 skipped 已收集 0 条知识，待审 0 条，自动暂存 0 条；有 3 个来源未收集完，原因见各来源，处理后请再次点「收集知识」");
  });
});

describe("主书桌没有仓库标识", () => {
  it("N-05 先建立标识再暂存：类型不变，正文相同、标题不同的两条都在；整次只执行一次，没有新候选时不执行", async () => {
    await seed("work2", "没有来源时不执行", { status: "rejected" });
    await manual();
    expect(await commands(" identity init")).toEqual([]);
    for (const title of ["甲", "乙"]) await seed("work2", title, { content: "同样的正文", type: "recipe" });
    await seed("work2", "丙", automatic);
    expect((await manual()).summary).toBe("work1 done 已收集 3 条知识，待审 2 条，自动暂存 1 条");
    expect((await stored()).map(({ title, payload }) => [title, payload?.type])).toEqual([["甲", "recipe"], ["乙", "recipe"]]);
    const writes = (await commands("work1 ")).filter((command) => /identity init|session open/.test(command));
    expect(writes).toEqual(["work1 workspace identity init", expect.stringContaining("--id polydesk-inbox "), expect.stringContaining("--id polydesk-inbox-auto ")]);
    await manual();
    expect(await commands(" identity init")).toHaveLength(1);
  });

  it("N-05 建立标识失败时不暂存任何内容并写明原因，恢复后再次收集能补上", async () => {
    await seed("work2", "知识", { type: "recipe" });
    await seed("work2", "另一条");
    await fake.fail("identity init", "exit1");
    const { status, steps } = await manual();
    expect([status, steps[0]]).toEqual(["failed", expect.stringMatching(/^work2 failed 已收集 0 条；.*主工作区的仓库标识创建失败：.*模拟失败/)]);
    expect(await commands(" identity init")).toHaveLength(1);
    expect([...await commands(" session open "), ...await commands(" knowledge stage ")]).toEqual([]);
    await recover();
    expect((await manual()).summary).toBe("work1 done 已收集 2 条知识，待审 2 条，自动暂存 0 条");
    expect((await stored()).map(({ payload }) => payload?.type)).toEqual(["recipe", "tip"]);
  });
});
