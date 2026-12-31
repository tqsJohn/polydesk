import { chmod, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissJobsRpc, listPoolsRpc, type PoolSummary, registerPoolRpc, unregisterPoolRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../../test/support/harness";
import { createBackup } from "../backup";

let harness: Harness;
beforeEach(async () => {
  harness = await createHarness();
});
afterEach(() => harness.cleanup());

const registryPath = (): string => path.join(harness.dataDir, "registry.json");

describe("listPools", () => {
  it("没有 registry.json 时视为空数据，不返回 registryError", async () => {
    await expect(harness.call(listPoolsRpc, {})).resolves.toEqual({ pools: [], backups: [] });
  });

  it("返回当前设置与每张书桌的健康状态，按编号排序，不执行 fetch", async () => {
    const pool = await harness.registerPool({ copyIgnoredFiles: ["frontend/.env.local"], deskPrefix: "desk-" });
    await harness.seedDesk("work3", "creating");
    await harness.seedDesk("work2");
    const holder = harness.deps.deskLocks.tryAcquire(`${pool.id}/work2`, { operation: "fetch-all", signature: "fetch-all" });
    holder?.setJobId("job-1");

    const { pools } = await harness.call(listPoolsRpc, {});
    expect(pools).toHaveLength(1);
    expect(pools[0]).toMatchObject({ id: pool.id, name: "测试系统", deskPrefix: "desk-", copyIgnoredFiles: ["frontend/.env.local"], quarantine: [] });
    expect(pools[0].desks).toEqual([
      { index: 1, name: "work1", path: harness.deskPath("work1"), isMain: true, state: "ready", health: "ok" },
      { index: 2, name: "work2", path: harness.deskPath("work2"), isMain: false, state: "ready", health: "busy", healthDetail: "正在执行：获取远端更新", activeJobId: "job-1" },
      { index: 3, name: "work3", path: harness.deskPath("work3"), isMain: false, state: "creating", health: "incomplete", healthDetail: "创建尚未完成", repoStates: pool.repos.map(({ name }) => ({ repo: name, state: "ready" })) },
    ]);
    expect(harness.gitCalls().filter(({ args }) => args[0] === "fetch")).toEqual([]);
  });

  it("列出还没有结束的操作，页面刷新后可以接着显示进度", async () => {
    const pool = await harness.registerPool();
    let release = (): void => undefined;
    const run = (): Promise<void> => new Promise((resolve) => {
      release = resolve;
    });
    const jobId = harness.deps.jobs.start({ poolId: pool.id, kind: "fetch-all", steps: [], leases: [], run });
    const running = async () => (await harness.call(listPoolsRpc, {})).pools[0].runningJobIds;
    expect(await running()).toEqual([jobId]);
    release();
    await harness.waitJob(jobId);
    expect(await running()).toBeUndefined();
  });

  it("建立代码索引没有全部成功时一直列出那一次，之后成功的就不再列出", async () => {
    const { id } = await harness.registerPool();
    await harness.seedDesk("work2");
    await harness.deps.registry.mutate((draft) => void (draft.pools[0].knowledgeEngine = "evolve"));
    const failed = async () => (await harness.call(listPoolsRpc, {})).pools[0].failedIndexJobId;
    const sync = async (): Promise<void> => {
      await harness.deps.codeIndex.request(harness.deps.registry.read().pools[0].id, ["work2"]);
      await harness.waitIndex();
    };
    expect(await failed()).toBeUndefined();
    await sync(); // 找不到 evolve
    const first = await failed();
    expect(harness.deps.jobs.get(first ?? "")).toMatchObject({ kind: "index", status: "failed" });
    await sync();
    expect(await failed()).not.toBe(first);
    harness.deps.evolve = { run: async () => ({ ok: true, code: 0, stdout: "", stderr: "", timedOut: false, message: "" }) };
    await sync();
    expect((await harness.call(listPoolsRpc, {})).pools.find((pool) => pool.id === id)).not.toHaveProperty("failedIndexJobId");
  });

  it("关闭失败的进度卡之后，重新读取时不再列出；registry 不受影响", async () => {
    await harness.registerPool();
    await harness.seedDesk("work2");
    await harness.deps.registry.mutate((draft) => void (draft.pools[0].knowledgeEngine = "evolve"));
    await harness.deps.codeIndex.request(harness.deps.registry.read().pools[0].id, ["work2"]); // 找不到 evolve
    await harness.waitIndex();
    const failed = async () => (await harness.call(listPoolsRpc, {})).pools[0].failedIndexJobId;
    const jobId = await failed();
    const before = harness.deps.registry.read();
    expect(await harness.call(dismissJobsRpc, { jobIds: ["其他 job"] })).toEqual({});
    expect(await failed()).toBe(jobId);
    await harness.call(dismissJobsRpc, { jobIds: [jobId] });
    expect(await failed()).toBeUndefined();
    expect(harness.deps.registry.read()).toEqual(before);
  });

  it("不完整或目录缺失时逐仓给出状态，正常、正在执行与删除未完成时不给出", async () => {
    const pool = await harness.registerPool();
    for (const name of ["work2", "work3", "work4", "work5"]) await harness.seedDesk(name);
    await rm(path.join(harness.deskPath("work3"), "backend"), { recursive: true });
    await rm(path.join(harness.deskPath("work4"), "backend"), { recursive: true });
    await rm(path.join(harness.deskPath("work5"), "backend"), { recursive: true });
    await harness.deps.registry.mutate((draft) => void (draft.pools[0].desks[4].state = "removing"));
    harness.deps.deskLocks.tryAcquire(`${pool.id}/work4`, { operation: "expand", signature: "expand" });
    const { desks } = (await harness.call(listPoolsRpc, {})).pools[0];
    expect(desks.map(({ name, health, repoStates }) => [name, health, repoStates?.filter(({ state }) => state !== "ready")])).toEqual([
      ["work1", "ok", undefined],
      ["work2", "ok", undefined],
      ["work3", "dir_missing", [{ repo: "backend", state: "lost" }]],
      ["work4", "busy", undefined],
      ["work5", "remove_unfinished", undefined],
    ]);
  });

  describe("知识设置与旧版的任务", () => {
    /** 传输时 undefined 的字段不出现。 */
    const listed = async () => JSON.parse(JSON.stringify((await harness.call(listPoolsRpc, {})).pools[0])) as PoolSummary;

    it("返回知识设置", async () => {
      await harness.registerPool();
      await harness.deps.registry.mutate((draft) => void (draft.pools[0].knowledgeEngine = "evolve"));
      expect(await listed()).toMatchObject({ knowledgeEngine: "evolve" });
    });

    it("旧版的 maestro 设置照常返回，页面据此提示重新选择；它的知识来源不返回，registry 中仍保留", async () => {
      await harness.registerPool();
      const settings = { knowledgeEngine: "maestro", knowledgeSources: [{ name: "old", path: "/srv/old" }] };
      await harness.deps.registry.mutate((draft) => void Object.assign(draft.pools[0], settings));
      const summary = await listed();
      expect(summary.knowledgeEngine).toBe("maestro");
      expect(summary).not.toHaveProperty("knowledgeSources");
      expect(JSON.parse(await readFile(registryPath(), "utf8")).pools[0]).toMatchObject(settings);
    });

    it("没有知识设置、没有旧版的任务文件时不出现这些字段", async () => {
      await harness.registerPool();
      const summary = await listed();
      for (const key of ["knowledgeEngine", "knowledgeSources", "tasks", "keptTaskFiles"]) expect(summary).not.toHaveProperty(key);
      expect(summary.desks[0]).not.toHaveProperty("currentTaskId");
    });

    it("列出各书桌中手改过的旧任务文件与另存的副本，不含名称相近的其他文件；书桌目录不在或读不到时照常返回", async () => {
      await harness.registerPool();
      await harness.seedDesk("work2");
      await harness.seedDesk("work3");
      const stamp = "20260301T020304005Z";
      const names = [`.polydesk-slot.edited-${stamp}.json`, `POLYDESK_BOARD.edited-${stamp}.md`, "POLYDESK_BOARD.md"];
      const others = ["POLYDESK_BOARD.edited-我的.md", `POLYDESK_BOARD.edited-${stamp}.md.bak`, `notes.edited-${stamp}.md`];
      for (const name of [...names, ...others]) await writeFile(path.join(harness.deskPath("work2"), name), "");
      const main = path.join(harness.deskPath("work1"), names[1]);
      await writeFile(main, "");
      await rm(harness.deskPath("work3"), { recursive: true });
      const copies = [main, ...names.map((name) => path.join(harness.deskPath("work2"), name))];
      expect((await listed()).keptTaskFiles).toEqual(copies);

      await writeFile(harness.deskPath("work3"), "不是目录");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      expect((await listed()).keptTaskFiles).toEqual(copies);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/旧版的任务文件，.*work3：ENOTDIR/));
      warn.mockRestore();
    });

    it.each<[string, unknown]>([
      ["占用者已不在书桌清单中", [{ id: "T-01", title: "登录", status: "in_progress", assignedDesk: "work9", branch: "feat/a", repos: ["frontend"], updatedAt: "2026-01-01T00:00:00.000Z" }]],
      ["只有 id", [{ id: "t1" }]],
    ])("旧版的任务%s：不影响读取书桌池，也不返回，registry.json 逐字节不变", async (_title, tasks) => {
      await harness.registerPool();
      const registry = JSON.parse(await readFile(registryPath(), "utf8")) as { pools: object[] };
      await writeFile(registryPath(), JSON.stringify({ ...registry, pools: [{ ...registry.pools[0], tasks }] }));
      await harness.restart();
      const before = await readFile(registryPath());
      const summary = await listed();
      expect(summary.desks).toMatchObject([{ name: "work1", health: "ok" }]);
      expect(summary).not.toHaveProperty("tasks");
      expect((await readFile(registryPath())).equals(before)).toBe(true);
    });
  });

  describe("T491 registry.json 不可读", () => {
    const assertUnreadable = async (reason: RegExp): Promise<void> => {
      await harness.restart();
      const output = await harness.call(listPoolsRpc, {});
      expect(output).toEqual({ pools: [], backups: [], registryError: { path: registryPath(), message: expect.stringMatching(reason) } });
    };

    it.each<[string, (text: string) => string, RegExp]>([
      ["不是合法 JSON", () => "{ broken", /不是合法 JSON/],
      ["不符合 schema", (text) => JSON.stringify({ ...JSON.parse(text), pools: "x" }), /不符合 schema/],
      ["schemaVersion 高于当前版本", (text) => JSON.stringify({ ...JSON.parse(text), schemaVersion: 2 }), /请升级插件/],
    ])("T491 %s：返回 registryError 与路径，文件不变", async (_title, change, reason) => {
      await harness.registerPool();
      const text = change(await readFile(registryPath(), "utf8"));
      await writeFile(registryPath(), text);
      await assertUnreadable(reason);
      await expect(harness.call(registerPoolRpc, { name: "x", rootDir: harness.fixture.rootDir })).resolves.toEqual({
        ok: false, discoveredRepos: [], needsDefaultRef: [], blockedReason: "registry_error", warnings: [],
      });
      await expect(readFile(registryPath(), "utf8")).resolves.toBe(text);
    });

    it("T491 没有读取权限：返回 registryError 与路径", async () => {
      await harness.registerPool();
      if (process.getuid?.() === 0) {
        // 权限对 root 无效，换成同样读不出来的同名目录
        await rm(registryPath());
        await mkdir(registryPath());
        await assertUnreadable(/EISDIR/);
        return;
      }
      await chmod(registryPath(), 0o000);
      await assertUnreadable(/EACCES/);
    });
  });

  it("T492 列出隔离区的残留目录，时间取自名称，取不出时用修改时间", async () => {
    await harness.registerPool();
    const quarantine = path.join(harness.fixture.rootDir, ".polydesk-quarantine");
    const stamped = path.join(quarantine, "work2-frontend-20260102T030405678Z");
    const other = path.join(quarantine, "手动放入");
    await mkdir(stamped, { recursive: true });
    await mkdir(other);
    const mtime = new Date("2026-03-04T05:06:07.000Z");
    await utimes(other, mtime, mtime);
    const { pools } = await harness.call(listPoolsRpc, {});
    expect(pools[0].quarantine).toEqual([
      { path: stamped, createdAt: "2026-01-02T03:04:05.678Z" },
      { path: other, createdAt: mtime.toISOString() },
    ]);
  });

  it("T492 列出备份与到期日（备份时间加 30 天），注销书桌池后仍返回", async () => {
    const pool = await harness.registerPool();
    const source = path.join(harness.fixture.mainRepo("frontend"), ".env.local");
    await writeFile(source, "A=1\n");
    const stamp = "20260101T000000000Z";
    await expect(
      createBackup({ dataDir: harness.dataDir, poolId: pool.id, desk: "work2", stamp, files: [{ source, relativePath: "frontend/.env.local" }] }),
    ).resolves.toEqual({ ok: true });
    const backups = [{
      poolId: pool.id, desk: "work2", path: path.join(harness.dataDir, "backups", pool.id, "work2", stamp), expiresAt: "2026-01-31T00:00:00.000Z",
    }];
    await expect(harness.call(listPoolsRpc, {})).resolves.toMatchObject({ pools: [{ id: pool.id }], backups });
    await expect(harness.call(unregisterPoolRpc, { poolId: pool.id })).resolves.toEqual({ ok: true });
    await expect(harness.call(listPoolsRpc, {})).resolves.toEqual({ pools: [], backups });
  });
});
