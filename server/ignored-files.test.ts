import { chmod, link, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../test/support/harness";
import { createBackup } from "./backup";
import { type IgnoredInspection, inspectIgnored, sameAsMain, scanIgnoredDir } from "./ignored-files";
import type { Checked } from "./types";

const isLinux = process.platform === "linux";
const raw = (...parts: Array<string | number[]>): Buffer =>
  Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part) : Buffer.from(part))));

async function put(file: string, content: string | Buffer = "x\n"): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

describe("inspectIgnored", () => {
  let harness: Harness;
  let mainRepo: string;
  let deskRepo: string;
  beforeEach(async () => {
    harness = await createHarness({ repos: [{ name: "frontend" }] });
    await harness.registerPool();
    await harness.seedDesk("work2");
    mainRepo = harness.fixture.mainRepo("frontend");
    deskRepo = path.join(harness.deskPath("work2"), "frontend");
  });
  afterEach(() => harness.cleanup());

  const inspect = (deadline?: number): Promise<Checked<IgnoredInspection>> =>
    inspectIgnored(harness.deps, { repoName: "frontend", mainRepo, deskRepo, cacheDirNames: ["node_modules"], deadline });
  const ok = (value: Partial<IgnoredInspection>) => ({ ok: true, value: { files: [], dirs: [], nestedRepos: [], ...value } });

  it("没有忽略内容时三项都为空", async () => {
    await expect(inspect()).resolves.toEqual(ok({}));
  });

  it("T476 P3a 内容相同的跳过，内容不同与主书桌没有的列出", async () => {
    for (const [name, main, desk] of [["same", "A=1\n", "A=1\n"], ["changed", "A=1\n", "A=2\n"], ["中文 名", null, "A=1\n"]] as const) {
      if (main !== null) await put(path.join(mainRepo, name, ".env.local"), main);
      await put(path.join(deskRepo, name, ".env.local"), desk);
    }
    await expect(inspect()).resolves.toEqual(ok({ files: ["frontend/changed/.env.local", "frontend/中文 名/.env.local"] }));
    await expect(readFile(path.join(deskRepo, "changed/.env.local"), "utf8")).resolves.toBe("A=2\n");
  });

  it("T476 symlink 类忽略文件按链接目标比较，备份保存链接本身", async () => {
    // 目标的内容相同，只有链接目标不同
    for (const name of ["one", "two"]) await put(path.join(harness.fixture.root, name), "same\n");
    const target = (name: string): string => path.join(harness.fixture.root, name);
    for (const [name, main, desk] of [["same", "one", "one"], ["changed", "one", "two"]]) {
      for (const [repo, linked] of [[mainRepo, main], [deskRepo, desk]]) {
        await mkdir(path.join(repo, name));
        await symlink(target(linked), path.join(repo, name, ".env.local"));
      }
    }
    await put(path.join(mainRepo, "kind/.env.local"), "same\n");
    await mkdir(path.join(deskRepo, "kind"));
    await symlink(target("one"), path.join(deskRepo, "kind/.env.local"));
    await expect(inspect()).resolves.toEqual(ok({ files: ["frontend/changed/.env.local", "frontend/kind/.env.local"] }));

    const relativePath = "frontend/changed/.env.local";
    const files = [{ source: path.join(deskRepo, "changed/.env.local"), relativePath }];
    await expect(createBackup({ dataDir: harness.dataDir, poolId: "pool", desk: "work2", stamp: "s", files })).resolves.toEqual({ ok: true });
    await expect(readlink(path.join(harness.dataDir, "backups/pool/work2/s", relativePath))).resolves.toBe(target("two"));
  });

  it("T476 缓存目录 sizeBytes 为 null，名单外目录给出字节数", async () => {
    await put(path.join(deskRepo, "pkg/node_modules/a/index.js"), "12345");
    await put(path.join(deskRepo, "data/a.bin"), "123");
    await put(path.join(deskRepo, "data/deep/b.bin"), "4567");
    await put(path.join(mainRepo, "data/a.bin"), "123"); // 目录不与主书桌比较
    await expect(inspect()).resolves.toEqual(ok({
      dirs: [
        { path: "frontend/data", sizeBytes: 7, isCache: false, entries: ["a.bin", "deep/b.bin"] },
        { path: "frontend/pkg/node_modules", sizeBytes: null, isCache: true, entries: null },
      ],
    }));
  });

  it("T476 P3c 嵌套仓的 .git 为文件或目录都能发现", async () => {
    await mkdir(path.join(deskRepo, "node_modules/dep/.git"), { recursive: true });
    await put(path.join(deskRepo, "data/a/b/.git"), "gitdir: /somewhere\n");
    await mkdir(path.join(deskRepo, "pkg/data/.git"), { recursive: true }); // 被忽略的目录自身就是仓
    const result = await inspect();
    expect(result).toMatchObject({
      ok: true,
      value: { files: [], nestedRepos: ["frontend/data/a/b", "frontend/node_modules/dep", "frontend/pkg/data"] },
    });
  });

  it("L259 含受跟踪文件的目录中执行过 git init：也算嵌套仓，子仓自己的 .git 不算", async () => {
    await put(path.join(mainRepo, "pkg/deep/a.txt"), "a\n");
    await harness.fixture.git(mainRepo, "add", "pkg");
    await harness.fixture.git(mainRepo, "commit", "--quiet", "-m", "add pkg");
    await harness.fixture.git(deskRepo, "switch", "--quiet", "--detach", await harness.fixture.git(mainRepo, "rev-parse", "HEAD"));
    await expect(inspect()).resolves.toEqual(ok({}));
    for (const dir of ["pkg", "pkg/deep"]) await harness.fixture.git(path.join(deskRepo, dir), "init", "--quiet");
    await expect(harness.fixture.git(deskRepo, "status", "--porcelain", "--ignored")).resolves.toBe("");
    await expect(inspect()).resolves.toEqual(ok({ nestedRepos: ["frontend/pkg", "frontend/pkg/deep"] }));
  });

  it("T476 指向外部 Git 仓的 symlink 不进入、不报嵌套仓", async () => {
    await put(path.join(deskRepo, "data/a.bin"), "123");
    await symlink(mainRepo, path.join(deskRepo, "data/linked"));
    await symlink("..", path.join(deskRepo, "data/loop"));
    await expect(inspect()).resolves.toEqual(ok({ dirs: [{ path: "frontend/data", sizeBytes: 3, isCache: false, entries: ["a.bin", "linked", "loop"] }] }));
  });

  it("T476 主书桌的上级目录是指向本书桌的 symlink 时照常列出：两边是同一个文件", async () => {
    await put(path.join(deskRepo, "config/.env.local"), "A=1\n");
    await symlink(path.join(deskRepo, "config"), path.join(mainRepo, "config"));
    await expect(inspect()).resolves.toEqual(ok({ files: ["frontend/config/.env.local"] }));
  });

  it("T476 列不出忽略文件、比较失败与到达 deadline 都返回 ok:false", async () => {
    await put(path.join(deskRepo, "data/a.bin"));
    await expect(inspect(Date.now())).resolves.toMatchObject({ ok: false });
    harness.onGit((args) => args[0] === "status", async () => "fail");
    await expect(inspect()).resolves.toEqual({ ok: false, message: "模拟失败" });
  });

  it("T476 散文件与忽略目录中有一项检查失败即整体失败", async () => {
    const listIgnored = (listed: { files: string[]; dirs: string[] }): void => {
      harness.deps.repo = { ...harness.deps.repo, listIgnored: async () => ({ ok: true, value: listed }) };
    };
    // 名称超过文件系统的上限，lstat 报 ENAMETOOLONG
    listIgnored({ files: ["a", "b".repeat(300)], dirs: [] });
    await expect(inspect()).resolves.toMatchObject({ ok: false, message: expect.stringContaining("ENAMETOOLONG") });
    listIgnored({ files: [], dirs: ["data", "不存在"] });
    await put(path.join(deskRepo, "data/a.bin"));
    await expect(inspect()).resolves.toMatchObject({ ok: false, message: expect.stringMatching(/不存在.*ENOENT/) });
  });
});

describe("临时目录", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "polydesk-ignored-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  const at = (...parts: string[]): string => path.join(root, ...parts);

  const DEADLINE = 1_000;
  /** 前 checks 次读取时间都在 DEADLINE 之前，之后都已到点。 */
  function expireAfter(checks: number): void {
    const now = vi.spyOn(Date, "now").mockReturnValue(DEADLINE);
    for (let index = 0; index < checks; index += 1) now.mockReturnValueOnce(0);
  }

  describe("scanIgnoredDir", () => {
    it("T476 超过 deadline 返回 ok:false 并写明目录", async () => {
      await put(at("data/a.bin"));
      const message = `忽略目录 ${at("data")} 在 18 秒内没有检查完，请稍后重试；其中文件很多时可先手动清理`;
      await expect(scanIgnoredDir(at("data"), { countBytes: false, deadline: Date.now() })).resolves.toEqual({ ok: false, message });
      await expect(scanIgnoredDir(at("data"), { countBytes: false, deadline: Date.now() + 18_000 })).resolves.toMatchObject({ ok: true });
    });

    it("T476 统计一个大目录的途中到达 deadline 返回 ok:false", async () => {
      for (let index = 0; index < 20; index += 1) await put(at("data", String(index)));
      expireAfter(5);
      await expect(scanIgnoredDir(at("data"), { countBytes: true, deadline: DEADLINE })).resolves.toMatchObject({ ok: false });
    });

    it("T476 目录无读取权限返回 ok:false", async () => {
      await put(at("data/locked/a.bin"));
      // 权限对 root 无效，换成同样读不出来的情形：路径是普通文件
      const target = process.getuid?.() === 0 ? at("data/locked/a.bin") : at("data");
      await chmod(at("data/locked"), 0o000);
      try {
        for (const countBytes of [true, false]) {
          await expect(scanIgnoredDir(target, { countBytes })).resolves.toMatchObject({ ok: false, message: expect.stringMatching(/EACCES|ENOTDIR/) });
        }
      } finally {
        await chmod(at("data/locked"), 0o700);
      }
    });

    it("T476 名称不是 UTF-8 或含 U+FFFD 的条目返回 ok:false，不漏掉其中的 Git 仓", async () => {
      await mkdir(at("data/\uFFFD"), { recursive: true }); // 解码后同名的另一个目录，进入它不会报错
      if (isLinux) await mkdir(raw(`${at("data")}/`, [0xc4], "/.git"), { recursive: true });
      for (const countBytes of [true, false]) {
        await expect(scanIgnoredDir(at("data"), { countBytes })).resolves.toMatchObject({ ok: false, message: expect.stringContaining("名称不是 UTF-8 编码") });
      }
    });
  });

  describe("sameAsMain", () => {
    it("T476 sameAsMain 书桌一侧不存在时返回 false，两侧都不存在时也返回 false", async () => {
      await put(at("main"));
      for (const [main, desk] of [["main", "gone"], ["gone", "gone"], ["gone", "main"], ["main", "main/below"]]) {
        await expect(sameAsMain(at(main), at(desk))).resolves.toEqual({ ok: true, value: false });
      }
    });

    it("T476 sameAsMain 超过 deadline 返回 ok:false", async () => {
      await put(at("main"));
      await put(at("desk"));
      const message = `比较忽略文件 ${at("desk")} 时已超过 18 秒，没有检查完，请稍后重试；文件很大时可先手动清理`;
      await expect(sameAsMain(at("main"), at("desk"), Date.now())).resolves.toEqual({ ok: false, message });
      await expect(sameAsMain(at("main"), at("gone"), Date.now())).resolves.toMatchObject({ ok: false });
      await expect(sameAsMain(at("main"), at("desk"), Date.now() + 18_000)).resolves.toEqual({ ok: true, value: true });
    });

    it("T476 大文件比较途中到达 deadline 返回 ok:false", async () => {
      const content = Buffer.alloc(1024 * 1024, 1);
      await put(at("main"), content);
      await put(at("desk"), content);
      expireAfter(2); // 开始之前与第一块之前各检查一次
      await expect(sameAsMain(at("main"), at("desk"), DEADLINE)).resolves.toMatchObject({ ok: false });
    });

    it.each([0, 1, 256 * 1024, 256 * 1024 + 1, 1024 * 1024 - 1])("T476 分块比较 %i 字节：相同为 true，只差最后一字节为 false", async (size) => {
      const content = Buffer.alloc(size, 7);
      await put(at("main"), content);
      await put(at("desk"), content);
      await expect(sameAsMain(at("main"), at("desk"))).resolves.toEqual({ ok: true, value: true });
      const changed = size === 0 ? Buffer.from("x") : Buffer.from(content);
      changed[changed.length - 1] = 8;
      await put(at("desk"), changed);
      await expect(sameAsMain(at("main"), at("desk"))).resolves.toEqual({ ok: true, value: false });
    });

    it("T476 symlink 目标的字节不同而解码后相同时仍列出", async () => {
      // 其他平台不接受非 UTF-8 的名称，用两个不同的合法目标
      const targets = isLinux ? [raw("/x/", [0xc4]), raw("/x/", [0xc5])] : [raw("/x/a"), raw("/x/b")];
      if (isLinux) expect(targets[0].toString()).toBe(targets[1].toString());
      await symlink(targets[0], at("main"));
      await symlink(targets[1], at("desk"));
      await symlink(targets[0], at("copy"));
      await expect(sameAsMain(at("main"), at("desk"))).resolves.toEqual({ ok: true, value: false });
      await expect(sameAsMain(at("main"), at("copy"))).resolves.toEqual({ ok: true, value: true });
    });

    it("T476 类型不同、硬链接都为 false", async () => {
      await put(at("main"));
      await mkdir(at("dir"));
      await link(at("main"), at("hard"));
      for (const desk of ["dir", "hard"]) await expect(sameAsMain(at("main"), at(desk))).resolves.toEqual({ ok: true, value: false });
    });

    it("T476 任一侧读取失败返回 ok:false", async () => {
      await put(at("main"));
      await put(at("desk"));
      const long = at("n".repeat(300));
      await expect(sameAsMain(at("main"), long)).resolves.toMatchObject({ ok: false });
      await expect(sameAsMain(long, at("desk"))).resolves.toMatchObject({ ok: false });
      if (process.getuid?.() === 0) return; // 权限对 root 无效
      await chmod(at("main"), 0o000);
      await expect(sameAsMain(at("main"), at("desk"))).resolves.toMatchObject({ ok: false, message: expect.stringContaining("EACCES") });
    });
  });
});
