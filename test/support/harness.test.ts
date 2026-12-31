import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listPoolsRpc, registerPoolRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "./harness";

let harness: Harness;

beforeEach(async () => {
  harness = await createHarness();
});
afterEach(() => harness.cleanup());

const isBranch = (args: readonly string[]): boolean => args[0] === "branch";
const branchCalls = () => harness.gitCalls().filter(({ args }) => isBranch(args));
const branches = (name: string): Promise<string> => harness.fixture.git(harness.fixture.mainRepo(name), "for-each-ref", "--format=%(refname:short)", "refs/heads/");

describe("createHarness", () => {
  it("call 按契约校验入参", async () => {
    await expect(harness.call(registerPoolRpc, { name: "x" })).rejects.toThrow(/rootDir/);
  });

  it("seedDesk 建出的书桌全部子仓已挂载，状态为正常", async () => {
    await harness.registerPool();
    await expect(harness.seedDesk("work2")).resolves.toEqual({ index: 2, name: "work2", state: "ready" });
    const { pools } = await harness.call(listPoolsRpc, {});
    expect(pools[0].desks.map(({ name, health }) => [name, health])).toEqual([["work1", "ok"], ["work2", "ok"]]);
  });

  it("onGit 在命令执行之前调用 hook，返回 fail 时命令不执行", async () => {
    const mainRepo = harness.fixture.mainRepo("frontend");
    const seen: string[] = [];
    harness.onGit(isBranch, async ({ cwd }) => {
      seen.push(cwd, await branches("frontend"));
      return "fail";
    });
    harness.onGit((args) => args[0] === "remote", async () => "fail");
    await expect(harness.deps.repo.createBranch(mainRepo, "feat", "HEAD")).resolves.toEqual({ ok: false, message: "模拟失败" });
    expect(seen).toEqual([mainRepo, "main"]);
    await expect(branches("frontend")).resolves.toBe("main");
    await expect(harness.deps.runner.run(["remote"], { cwd: mainRepo, class: "query" })).resolves.toMatchObject({ ok: false, code: 1 });
  });

  it("failRegistryWrite 只让第 n 次写入失败，文件不变", async () => {
    await harness.registerPool();
    const file = path.join(harness.dataDir, "registry.json");
    const rename = (name: string) => harness.deps.registry.mutate((draft) => {
      draft.pools[0].name = name;
    });
    harness.failRegistryWrite(2);
    await rename("第一次");
    const before = await readFile(file, "utf8");
    await expect(rename("第二次")).rejects.toThrow("模拟 registry 写入失败");
    await expect(readFile(file, "utf8")).resolves.toBe(before);
    await rename("第三次");
    expect(harness.deps.registry.read().pools[0].name).toBe("第三次");
  });

  it("restart 清空 job、书桌锁与 fetch 记录，保留 registry，deps 仍是同一个对象", async () => {
    const pool = await harness.registerPool();
    const { deps } = harness;
    const target = { mainRepo: harness.fixture.mainRepo("frontend"), defaultRef: "refs/remotes/origin/main" };
    await deps.fetcher.fetch(target);
    await expect(deps.fetcher.isFresh([target])).resolves.toBe(true);
    const jobId = deps.jobs.start({ poolId: "pool", kind: "fetch-all", steps: [], leases: [], run: async () => undefined });
    await expect(harness.waitJob(jobId)).resolves.toMatchObject({ status: "succeeded" });
    deps.deskLocks.tryAcquire(`${pool.id}/work1`, { operation: "fetch-all", signature: "fetch-all" });

    await harness.restart();
    expect(harness.deps).toBe(deps);
    await expect(harness.waitJob(jobId)).resolves.toMatchObject({ status: "lost" });
    expect(deps.deskLocks.holder(`${pool.id}/work1`)).toBeNull();
    await expect(deps.fetcher.isFresh([target])).resolves.toBe(false);
    const { pools } = await harness.call(listPoolsRpc, {});
    expect(pools.map(({ id }) => id)).toEqual([pool.id]);
  });

  it("K-26 没有通过 beforeStart 的命令不进入 gitCalls()，hook 在通过之后才执行", async () => {
    const cwd = harness.fixture.mainRepo("frontend");
    const order: string[] = [];
    harness.onGit(isBranch, async () => void order.push("hook"));
    const run = (name: string, ok: boolean) => harness.deps.runner.run(["branch", name, "HEAD"], {
      cwd,
      class: "mutate",
      beforeStart: async () => {
        order.push(`check ${name}`);
        return ok ? { ok: true } : { ok: false, message: "未通过" };
      },
    });
    await expect(run("rejected", false)).resolves.toMatchObject({ ok: false, message: "未通过" });
    expect(branchCalls()).toEqual([]);
    await expect(run("accepted", true)).resolves.toMatchObject({ ok: true });
    expect(order).toEqual(["check rejected", "check accepted", "hook"]);
    expect(branchCalls()).toEqual([{ args: ["branch", "accepted", "HEAD"], cwd }]);
    await expect(branches("frontend")).resolves.toBe("accepted\nmain");
  });

  it("waitGitIdle 等已启动的命令结束，机器慢时不把执行中的查询当作空闲", async () => {
    const slowGit = path.join(harness.fixture.root, "slow-git");
    await writeFile(slowGit, '#!/bin/sh\nsleep 0.6\nexec git "$@"\n', { mode: 0o755 });
    const slow = await createHarness({ repos: [{ name: "frontend" }], gitPath: slowGit });
    try {
      let finished = false;
      const query = slow.deps.repo.commonDir(slow.fixture.mainRepo("frontend")).then(() => { finished = true; });
      await slow.waitGitIdle();
      expect(finished).toBe(true);
      await query;
    } finally {
      await slow.cleanup();
    }
  });

  it("K-26 holdGit 占住主仓锁与名额，放行后没有留下 hold 分支", async () => {
    const mainRepo = harness.fixture.mainRepo("frontend");
    for (const target of [{ mainRepo }, { slots: 3 }]) {
      const release = await harness.holdGit(target);
      const name = "slots" in target ? "after-slots" : "after-lock";
      let finished = false;
      const created = harness.deps.repo.createBranch(mainRepo, name, "HEAD").finally(() => {
        finished = true;
      });
      await harness.waitGitIdle();
      expect(finished).toBe(false);
      expect(branchCalls().map(({ args }) => args[1])).not.toContain(name);
      await release();
      await expect(created).resolves.toEqual({ ok: true });
    }
    expect(harness.gitCalls().filter(({ args }) => args.includes("hold"))).toEqual([]);
    await expect(branches("frontend")).resolves.toBe("after-lock\nafter-slots\nmain");
  });
});
