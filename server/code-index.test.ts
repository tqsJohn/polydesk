import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobSnapshot } from "../shared/rpc";
import { createCodeIndex, DEFAULT_MAESTROIGNORE } from "./code-index";
import { createMaestroRunner } from "./git/run";
import { createJobs } from "./jobs";
import type { CodeIndex, Jobs, MaestroResult, MaestroRunner, PoolConfig, Registry } from "./types";

const OK: MaestroResult = { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, message: "" };
const REMOVING = "工作区正在删除，已停止";
const FAILED: MaestroResult = { ...OK, ok: false, code: 1, message: "maestro kg sync 失败（退出码 1）：磁盘已满" };

let rootDir: string;
let pool: PoolConfig;
/** registry 中当时的项目。 */
let saved: PoolConfig[];
let jobs: Jobs;
let index: CodeIndex;
let jobIds: string[];
/** 正在执行的命令，按开始的顺序；测试决定何时结束。 */
let calls: Array<{ desk: string; finish(result?: MaestroResult): void }>;
let maestro: MaestroRunner;

const at = (...names: string[]): string => path.join(rootDir, ...names);
const key = (desk: string): string => `${pool.id}/${desk}`;
const deskNames = (): string[] => calls.map(({ desk }) => desk);

function use(runner: MaestroRunner): void {
  maestro = runner;
  const registry = { read: () => ({ schemaVersion: 1, registryId: "", pools: saved }) } as unknown as Registry;
  index = createCodeIndex({ get maestro() { return maestro; }, jobs, registry });
}

/** 不启动进程，被取消时像真的那样以失败结束。 */
const manual: MaestroRunner = {
  available: async () => ({ ok: true }),
  run: (_args, { cwd, signal }) => new Promise((resolve) => {
    calls.push({ desk: path.basename(cwd), finish: (result = OK) => resolve(result) });
    signal?.addEventListener("abort", () => resolve({ ...FAILED, code: null }));
  }),
};

const settled = (jobId: string): Promise<JobSnapshot> => vi.waitFor(() => {
  const snapshot = jobs.get(jobId);
  if (snapshot === null || snapshot.status === "running") throw new Error("还没有结束");
  return snapshot;
}, 20_000);
const started = (count: number): Promise<void> => vi.waitFor(() => expect(calls).toHaveLength(count), 5_000);

beforeEach(async () => {
  rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-index-")));
  for (const desk of ["work2", "work3", "work4"]) await mkdir(at(desk, ".workflow"), { recursive: true });
  pool = {
    id: "pool-1", name: "测试系统", rootDir, mainDeskName: "work1", deskPrefix: "work", repos: [], syncFiles: [], copyIgnoredFiles: [], cacheDirNames: [],
    desks: [2, 3, 4].map((number) => ({ index: number, name: `work${number}`, state: "ready" })), knowledgeEngine: "maestro", createdAt: "", updatedAt: "",
  };
  saved = [pool, { ...pool, id: "pool-2" }];
  calls = [];
  jobIds = [];
  const created = createJobs();
  jobs = {
    ...created,
    start(spec) {
      const jobId = created.start(spec);
      jobIds.push(jobId);
      return jobId;
    },
  };
  use(manual);
});
afterEach(async () => {
  await index.stop();
  await rm(rootDir, { recursive: true, force: true });
});

describe("排队", () => {
  it("只排队，不等索引完成；一次请求合成一个 job，每个工作区一条", async () => {
    await index.request(pool.id, ["work2", "work3"]);
    expect(jobIds).toHaveLength(1);
    await started(1);
    expect(jobs.get(jobIds[0])).toMatchObject({ kind: "index", status: "running", steps: [{ desk: "work2", status: "running" }, { desk: "work3", status: "pending" }] });
    calls[0].finish();
    await started(2);
    calls[1].finish();
    expect(await settled(jobIds[0])).toMatchObject({ status: "succeeded", steps: [{ desk: "work2", status: "done" }, { desk: "work3", status: "done" }] });
  });

  it("几个项目同时也只运行 1 个，按请求的顺序", async () => {
    await index.request(pool.id, ["work2"]);
    await index.request("pool-2", ["work3"]);
    await index.request(pool.id, ["work4"]);
    for (const [position, desk] of ["work2", "work3", "work4"].entries()) {
      await started(position + 1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(deskNames()).toHaveLength(position + 1);
      expect(deskNames().at(-1)).toBe(desk);
      calls[position].finish();
    }
    for (const jobId of jobIds) await settled(jobId);
  });

  it("同一工作区连续请求 3 次：运行中的不受影响，之后只再执行 1 次", async () => {
    await index.request(pool.id, ["work2"]);
    await started(1);
    await index.request(pool.id, ["work2"]);
    await index.request(pool.id, ["work2"]);
    expect(jobIds).toHaveLength(2);
    calls[0].finish();
    await started(2);
    calls[1].finish();
    for (const jobId of jobIds) await settled(jobId);
    expect(calls).toHaveLength(2);
  });

  it("知识引擎不是 maestro、没有 .workflow 目录时不建 job，不启动进程", async () => {
    await rm(at("work2", ".workflow"), { recursive: true });
    await writeFile(at("work3", ".workflow.md"), "");
    await index.request(pool.id, ["work2", "work9"]);
    for (const knowledgeEngine of [undefined, "none"] as const) {
      saved = [{ ...pool, knowledgeEngine }];
      await index.request(pool.id, ["work4"]);
    }
    expect([jobIds, calls]).toEqual([[], []]);
  });

  it.each<[string, () => PoolConfig[]]>([
    ["改为不使用 Maestro", () => [{ ...pool, knowledgeEngine: "none" }]],
    ["移除项目", () => []],
  ])("检查 .workflow 期间%s时不排队", async (_title, change) => {
    const requested = index.request(pool.id, ["work2"]);
    saved = change();
    await index.cancel(key("work2"), REMOVING); // 此时还没有排队，停不了它
    await requested;
    expect(jobIds).toEqual([]);
  });

  it("排队期间 .workflow 被移走时跳过，不替它新建", async () => {
    await index.request(pool.id, ["work2", "work3"]);
    await started(1);
    await rm(at("work3", ".workflow"), { recursive: true });
    calls[0].finish();
    const { steps } = await settled(jobIds[0]);
    expect(steps[1]).toEqual({ desk: "work3", status: "skipped", message: "没有 .workflow 目录，未建立代码索引" });
    expect(calls).toHaveLength(1);
  });
});

describe("结果", () => {
  it("失败时写明原因与重试的办法，不影响后面的工作区；failedJob 指向最近一次失败的", async () => {
    await index.request(pool.id, ["work2", "work3"]);
    await started(1);
    expect(index.failedJob(pool)).toBeUndefined();
    calls[0].finish(FAILED);
    await started(2);
    calls[1].finish();
    expect(await settled(jobIds[0])).toMatchObject({
      status: "failed",
      steps: [{ status: "failed", message: "maestro kg sync 失败（退出码 1）：磁盘已满。不影响使用，可以在该工作区执行 maestro kg sync 重试" }, { status: "done" }],
    });
    expect(index.failedJob(pool)).toBe(jobIds[0]);
    expect(index.failedJob({ ...pool, id: "pool-2" })).toBeUndefined();

    await index.request(pool.id, ["work2"]);
    await started(3);
    calls[2].finish(FAILED);
    await settled(jobIds[1]);
    expect(index.failedJob(pool)).toBe(jobIds[1]);

    await index.request(pool.id, ["work2"]);
    await started(4);
    calls[3].finish();
    await settled(jobIds[2]);
    expect(index.failedJob(pool)).toBeUndefined();
  });

  it("几个工作区都失败时指向最近失败的，它更新成功后指向另一个；停止使用 Maestro、停止该工作区之后都没有", async () => {
    for (const [position, desk] of ["work2", "work3"].entries()) {
      await index.request(pool.id, [desk]);
      await started(position + 1);
      calls[position].finish(FAILED);
      await settled(jobIds[position]);
    }
    expect(index.failedJob(pool)).toBe(jobIds[1]);
    expect(index.failedJob({ ...pool, knowledgeEngine: "none" })).toBeUndefined();
    await index.request(pool.id, ["work3"]);
    await started(3);
    calls[2].finish();
    await settled(jobIds[2]);
    expect(index.failedJob(pool)).toBe(jobIds[0]);
    await index.cancel(key("work2"), REMOVING);
    expect(index.failedJob(pool)).toBeUndefined();
  });

  it("用户看过的失败不再给出，其他工作区的与之后新的失败仍然给出", async () => {
    for (const [position, desk] of ["work2", "work3", "work3"].entries()) {
      await index.request(pool.id, [desk]);
      await started(position + 1);
      calls[position].finish(FAILED);
      await settled(jobIds[position]);
      if (position === 1) {
        index.forget([jobIds[1], "没有这个 job"]);
        expect(index.failedJob(pool)).toBe(jobIds[0]);
      }
    }
    expect(index.failedJob(pool)).toBe(jobIds[2]);
    index.forget([jobIds[0], jobIds[2]]);
    expect(index.failedJob(pool)).toBeUndefined();
  });

  it("期间有文件被删除时自动重试一次；再次失败才算失败", async () => {
    const gone = { ...FAILED, stderr: "Error: ENOENT: no such file or directory, open 'frontend/a.ts'" };
    await index.request(pool.id, ["work2"]);
    await started(1);
    calls[0].finish(gone);
    await started(2);
    calls[1].finish();
    expect(await settled(jobIds[0])).toMatchObject({ status: "succeeded", steps: [{ status: "done" }] });

    await index.request(pool.id, ["work2"]);
    await started(3);
    calls[2].finish(gone);
    await started(4);
    calls[3].finish(gone);
    expect((await settled(jobIds[1])).steps[0]).toMatchObject({ status: "failed", message: expect.stringMatching(/^期间有文件被删除或改名，重试一次后仍然失败。不影响使用/) });
    expect(calls).toHaveLength(4);
  });

  it("用户自己正在更新时写明稍后再试，不删除它的锁", async () => {
    await mkdir(at("work2", ".workflow", "kg"), { recursive: true });
    await writeFile(at("work2", ".workflow", "kg", "maestro.db.lock"), "别人的");
    await index.request(pool.id, ["work2"]);
    await started(1);
    calls[0].finish({ ...FAILED, stderr: `Error: Timed out acquiring MaestroGraph lock: ${at("work2")}/.workflow/kg/maestro.db.lock` });
    expect((await settled(jobIds[0])).steps[0]).toMatchObject({ status: "failed", message: expect.stringMatching(/^其他程序正在更新.*过 10 分钟后/) });
    expect(await readFile(at("work2", ".workflow", "kg", "maestro.db.lock"), "utf8")).toBe("别人的");
  });
});

describe("取消", () => {
  it("运行中的被终止，返回时已经结束；不算失败，后面的照常执行", async () => {
    await index.request(pool.id, ["work2", "work3"]);
    await started(1);
    await index.cancel(key("work2"), REMOVING);
    await started(2);
    calls[1].finish();
    expect(await settled(jobIds[0])).toMatchObject({ status: "succeeded", steps: [{ status: "done", message: REMOVING }, { status: "done" }] });
    expect(index.failedJob(pool)).toBeUndefined();
  });

  it("只在排队的不启动，也不等别的工作区", async () => {
    await index.request(pool.id, ["work2", "work3"]);
    await started(1);
    await index.cancel(key("work3"), REMOVING);
    expect(jobs.get(jobIds[0])?.steps).toMatchObject([{ status: "running" }, { status: "done", message: REMOVING }]);
    calls[0].finish();
    expect(await settled(jobIds[0])).toMatchObject({ status: "succeeded" });
    expect(deskNames()).toEqual(["work2"]);
  });

  it("运行中又排了 1 个时两个都取消，之后可以重新请求；没有任务时什么都不做", async () => {
    await index.cancel(key("work2"), REMOVING);
    await index.request(pool.id, ["work2"]);
    await started(1);
    await index.request(pool.id, ["work2"]);
    await index.cancel(key("work2"), REMOVING);
    for (const jobId of jobIds) expect((await settled(jobId)).steps).toMatchObject([{ status: "done", message: REMOVING }]);
    expect(calls).toHaveLength(1);
    await index.request(pool.id, ["work2"]);
    await started(2);
    calls[1].finish();
    await settled(jobIds[2]);
  });

  it("排队之后、job 开始之前就取消的，不算失败", async () => {
    const { start } = jobs;
    jobs.start = (spec) => {
      queueMicrotask(() => void index.cancel(key("work2"), REMOVING)); // 先于 job 的 run
      return start(spec);
    };
    await index.request(pool.id, ["work2"]);
    expect(await settled(jobIds[0])).toMatchObject({ status: "succeeded", steps: [{ status: "done", message: REMOVING }] });
    expect(calls).toEqual([]);
  });

  it("插件停用时全部终止，之后不再接受请求", async () => {
    await index.request(pool.id, ["work2", "work3"]);
    await started(1);
    await index.stop();
    expect(await settled(jobIds[0])).toMatchObject({ steps: [{ message: "插件已停用，已停止" }, { message: "插件已停用，已停止" }] });
    await index.request(pool.id, ["work4"]);
    expect(jobIds).toHaveLength(1);
  });
});

describe("留下的文件", () => {
  /** 与真实的 maestro 相同：再启动一个 Node 进程，锁中是它的 pid，不是子进程的。 */
  async function useScript(body: string, options: { kgSyncTimeoutMs?: number } = {}): Promise<void> {
    const inner = path.join(rootDir, "inner.cjs");
    await writeFile(inner, `const fs = require("node:fs");
const lock = (createdAt, pid = process.pid) => { fs.mkdirSync(".workflow/kg", { recursive: true }); fs.writeFileSync(".workflow/kg/maestro.db.lock", JSON.stringify({ token: "t", pid, createdAt })); };
const ignore = (text) => fs.writeFileSync(".maestroignore", text);
const hang = () => { fs.writeFileSync("started", String(process.pid)); setInterval(() => undefined, 1000); };
const DEFAULT = ${JSON.stringify(DEFAULT_MAESTROIGNORE)};
${body}`);
    const maestroPath = path.join(rootDir, "maestro");
    await writeFile(maestroPath, `#!/bin/sh\n'${process.execPath}' '${inner}'\nexit $?\n`, { mode: 0o755 });
    use(createMaestroRunner({ maestroPath, killGraceMs: 500, ...options }));
  }
  const hung = (): Promise<void> => vi.waitFor(() => expect(existsSync(at("work2", "started"))).toBe(true), 10_000);
  const lockFile = (): string => at("work2", ".workflow", "kg", "maestro.db.lock");
  const ignoreFile = (): string => at("work2", ".maestroignore");

  it("取消之后孙进程已经结束，它留下的锁与 .maestroignore 都已清理", async () => {
    await useScript("lock(Date.now()); ignore(DEFAULT); hang();");
    await index.request(pool.id, ["work2"]);
    await hung();
    const pid = Number(await readFile(at("work2", "started"), "utf8"));
    expect(existsSync(lockFile())).toBe(true);
    await index.cancel(key("work2"), REMOVING);
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    expect([existsSync(lockFile()), existsSync(ignoreFile())]).toEqual([false, false]);
  });

  it("超时后同样清理锁，并写明原因", async () => {
    await useScript("lock(Date.now()); hang();", { kgSyncTimeoutMs: 1_500 });
    await index.request(pool.id, ["work2"]);
    expect((await settled(jobIds[0])).steps[0]).toMatchObject({ status: "failed", message: expect.stringMatching(/^maestro kg sync 超时。不影响使用/) });
    expect(existsSync(lockFile())).toBe(false);
  });

  it("被系统终止而没有取消时，同样清理锁", async () => {
    await useScript("lock(Date.now()); process.kill(process.pid, 'SIGKILL');");
    await index.request(pool.id, ["work2"]);
    expect((await settled(jobIds[0])).steps[0]).toMatchObject({ status: "failed" });
    expect(existsSync(lockFile())).toBe(false);
  });

  it.each([
    ["其中的进程仍在运行", `lock(Date.now(), ${process.pid});`],
    ["在开始之前就有", "lock(1);"],
    ["内容不完整", 'lock(1); fs.writeFileSync(".workflow/kg/maestro.db.lock", "{");'],
  ])("锁%s时不删除", async (_title, body) => {
    await useScript(`${body} hang();`);
    await index.request(pool.id, ["work2"]);
    await hung();
    await index.cancel(key("work2"), REMOVING);
    expect(existsSync(lockFile())).toBe(true);
    expect((await settled(jobIds[0])).steps[0]).toMatchObject({ status: "done" });
  });

  it("新生成的 .maestroignore 在成功与失败之后都删除", async () => {
    await useScript("ignore(DEFAULT);");
    await index.request(pool.id, ["work2"]);
    expect((await settled(jobIds[0])).steps[0]).toEqual({ desk: "work2", status: "done" });
    expect(existsSync(ignoreFile())).toBe(false);
    await useScript("ignore(DEFAULT); process.exit(3);");
    await index.request(pool.id, ["work2"]);
    expect((await settled(jobIds[1])).steps[0]).toMatchObject({ status: "failed" });
    expect(existsSync(ignoreFile())).toBe(false);
  });

  it("原来就有的 .maestroignore 不动，即使与默认内容相同", async () => {
    await useScript("");
    await writeFile(ignoreFile(), DEFAULT_MAESTROIGNORE);
    await index.request(pool.id, ["work2"]);
    expect((await settled(jobIds[0])).status).toBe("succeeded");
    expect(await readFile(ignoreFile(), "utf8")).toBe(DEFAULT_MAESTROIGNORE);
  });

  it("期间新出现而内容不同的 .maestroignore 保留，并写明", async () => {
    await useScript('ignore(DEFAULT + "docs/\\n");');
    await index.request(pool.id, ["work2"]);
    expect((await settled(jobIds[0])).steps[0]).toMatchObject({ status: "done", message: expect.stringContaining("保留了 .maestroignore") });
    expect(await readFile(ignoreFile(), "utf8")).toContain("docs/");
  });
});
