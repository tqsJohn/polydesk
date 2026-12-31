import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeEvolve, type FakeEvolve, seedProposals } from "../test/support/fake-evolve";
import { createEvolveRunner } from "./git/run";
import { countPending, readStrays } from "./proposals";
import type { EvolveRunner, PoolConfig } from "./types";

let rootDir: string;
let fake: FakeEvolve;
let deps: { evolve: EvolveRunner };
const at = (...names: string[]): string => path.join(rootDir, ...names);
const soon = (): number => Date.now() + 10_000;

beforeEach(async () => {
  rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-proposals-")));
  fake = await createFakeEvolve(rootDir);
  deps = { evolve: createEvolveRunner({ evolvePath: fake.path }) };
  await mkdir(at("work1"));
});
afterEach(() => rm(rootDir, { recursive: true, force: true }));

describe("countPending", () => {
  it("只计没有写入的；写入到一半的也算", async () => {
    await seedProposals(at("work1"), "pending", "applied", "applying", "pending");
    expect(await countPending(deps, at("work1"), soon())).toEqual({ ok: true, value: 3 });
    expect(await fake.calls()).toMatchObject([{ cwd: at("work1"), args: ["kb", "changes", "--root", at("work1")] }]);
  });

  it("没有提案库时为 0，不启动 evolve，也不建立 .evolve", async () => {
    expect(await countPending(deps, at("work1"), soon())).toEqual({ ok: true, value: 0 });
    expect(await fake.calls()).toEqual([]);
    expect(existsSync(at("work1", ".evolve"))).toBe(false);
  });

  it("目录不在或不是目录时是失败，不当作 0 条：evolve 自己不会报错", async () => {
    await writeFile(at("file"), "");
    expect(await countPending(deps, at("gone"), soon())).toEqual({ ok: false, message: expect.stringContaining("ENOENT") });
    expect(await countPending(deps, at("file"), soon())).toEqual({ ok: false, message: `不是目录：${at("file")}` });
  });

  it("主书桌经 symlink 打开时照常读取", async () => {
    await seedProposals(at("work1"), "pending");
    await symlink(at("work1"), at("link"));
    expect(await countPending(deps, at("link"), soon())).toEqual({ ok: true, value: 1 });
  });

  it.each([["exit1", "模拟失败"], ["garbage", "输出无法识别"]] as const)("evolve 的结果为 %s 时给出原因", async (behavior, reason) => {
    await seedProposals(at("work1"), "pending");
    await fake.fail("kb changes", behavior);
    expect(await countPending(deps, at("work1"), soon())).toEqual({ ok: false, message: expect.stringContaining(reason) });
  });

  it("出现没有见过的状态时按不能识别处理，不猜", async () => {
    await mkdir(at("work1", ".evolve"));
    await writeFile(at("work1", ".evolve", "closeout.db"), JSON.stringify([{ state: "rejected" }]));
    expect(await countPending(deps, at("work1"), soon())).toEqual({ ok: false, message: expect.stringContaining("输出无法识别") });
  });
});

describe("readStrays", () => {
  const pool = (): PoolConfig => ({
    id: "pool-1", name: "测试系统", rootDir, mainDeskName: "work1", deskPrefix: "work", repos: [{ name: "frontend", defaultRef: "refs/heads/main" }],
    syncFiles: [], copyIgnoredFiles: [], cacheDirNames: [], desks: [1, 2, 3].map((index) => ({ index, name: `work${index}`, state: "ready" })), createdAt: "", updatedAt: "",
  });
  const read = () => readStrays(deps, pool(), pool().desks, soon());

  it("列出其他书桌与全部子仓中的，主书桌根目录的不算；都已写入的与目录不在的略过", async () => {
    await seedProposals(at("work1"), "pending");
    await seedProposals(at("work1", "frontend"), "pending");
    await seedProposals(at("work2"), "pending", "pending");
    await seedProposals(at("work2", "frontend"), "applied");
    expect(await read()).toEqual({ strays: [{ place: "work1/frontend", pending: 1 }, { place: "work2", pending: 2 }], failures: [] });
    expect(await fake.calls()).toHaveLength(3);
  });

  it("一处读取失败不影响其他的", async () => {
    await seedProposals(at("work2"), "pending");
    await seedProposals(at("work3"), "pending");
    await fake.fail(at("work2"), "exit1");
    expect(await read()).toEqual({ strays: [{ place: "work3", pending: 1 }], failures: [{ place: "work2", message: expect.stringContaining("模拟失败") }] });
  });
});
