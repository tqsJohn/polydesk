import { rename } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGitFixture, type GitFixture } from "../../test/support/git-fixture";
import { createKeyedQueue } from "../locks";
import type { Checked, GitRepo, MountState, WorktreeEntry } from "../types";
import { createGitRepo } from "./repo";
import { createGitRunner } from "./run";

/** 每次读完文件之后调用，用来在扫描途中制造变化。 */
const hook = vi.hoisted(() => ({ afterRead: async (_file: string, _content: string): Promise<void> => undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async readFile(...args: Parameters<typeof actual.readFile>) {
      const content = await actual.readFile(...args);
      await hook.afterRead(String(args[0]), String(content));
      return content;
    },
  };
});

let fixture: GitFixture;
let repo: GitRepo;
let entries: WorktreeEntry[];
let target: string;

beforeEach(async () => {
  fixture = await createGitFixture({ repos: [{ name: "frontend" }] });
  repo = createGitRepo({ runner: createGitRunner({ env: fixture.env }), repoLocks: createKeyedQueue() });
  target = path.join(fixture.rootDir, "work2/frontend");
  const listed = await repo.listWorktrees(fixture.mainRepo("frontend"));
  if (!listed.ok) throw new Error(listed.message);
  entries = listed.value;
});
afterEach(async () => {
  hook.afterRead = async () => undefined;
  await fixture.cleanup();
});

const classify = (desk = "work2"): Promise<Checked<MountState>> => repo.classifyMount(path.join(fixture.rootDir, desk, "frontend"), entries);
const NOT_MOUNTED = { ok: true, value: { kind: "missing", registeredHead: null, registered: false } };

describe.runIf(process.platform === "linux")("仍在执行的 git worktree 进程", () => {
  it("L260 扫描读到之后才结束的不算：建桌期间查询总览，不会让刚完成的挂载被判为仍在执行", async () => {
    const letFail = await fixture.startStuckAdd("frontend", target);
    let ended = false;
    hook.afterRead = async (_file, content) => {
      if (ended || !content.includes(target)) return;
      ended = true;
      await letFail();
    };
    await expect(classify()).resolves.toEqual(NOT_MOUNTED);
    expect(ended).toBe(true);
  });

  it("L260 读取进程信息出错时返回 ok: false，不当作没有进程", async () => {
    hook.afterRead = async (file) => {
      if (file.startsWith("/proc/")) throw Object.assign(new Error("模拟"), { code: "EMFILE" });
    };
    await expect(classify()).resolves.toEqual({ ok: false, message: "无法读取 /proc：EMFILE" });
  });

  it("L260 同时进行的判定共用一次扫描，结束后重新扫描", async () => {
    let scans = 0;
    hook.afterRead = async (file) => {
      if (file === `/proc/${process.pid}/cmdline`) scans += 1;
    };
    const desks = Array.from({ length: 20 }, (_, index) => `work${index + 2}`);
    for (const result of await Promise.all(desks.map(classify))) expect(result).toEqual(NOT_MOUNTED);
    expect(scans).toBe(1);

    const letFail = await fixture.startStuckAdd("frontend", target);
    try {
      await rename(target, path.join(fixture.root, "moved"));
      await expect(classify()).resolves.toMatchObject({ ok: false, message: expect.stringContaining("仍在执行") });
    } finally {
      await letFail();
    }
    expect(scans).toBe(2);
  });
});
