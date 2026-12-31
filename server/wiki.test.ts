import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeWiki } from "../test/support/fake-evolve";
import { findIntactWiki, readWikiStatus, syncWiki } from "./wiki";

// 只用来在指定的一步出错或插入改动；没有设置时执行真实的函数
const faults = vi.hoisted(() => ({
  rename: undefined as ((source: string, target: string) => Promise<void> | void) | undefined,
  copyFile: undefined as ((source: string) => Promise<void> | void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (source: string, target: string) => {
      await faults.rename?.(source, target);
      await actual.rename(source, target);
    },
    copyFile: async (source: string, target: string) => {
      await faults.copyFile?.(source);
      await actual.copyFile(source, target);
    },
  };
});

let root: string;
let mainDesk: string;
let deskPath: string;
let quarantinePath: string;
const wiki = (...names: string[]): string => path.join(deskPath, "wiki", ...names);
const mainWiki = (...names: string[]): string => path.join(mainDesk, "wiki", ...names);
const sync = () => syncWiki({ mainDesk, deskPath, quarantinePath });
const status = () => readWikiStatus({ mainDesk, deskPath });

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-wiki-")));
  [mainDesk, deskPath] = [path.join(root, "work1"), path.join(root, "work2")];
  quarantinePath = path.join(root, ".polydesk-quarantine", "work2-wiki");
  await mkdir(deskPath, { recursive: true });
  await writeWiki(mainDesk, { "a.md": "规则", "b.md": "参考" });
});
afterEach(async () => {
  faults.rename = undefined;
  faults.copyFile = undefined;
  await rm(root, { recursive: true, force: true });
});

async function readTree(dir: string): Promise<Record<string, string>> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort();
  return Object.fromEntries(await Promise.all(files.map(async (file) => [path.relative(dir, file), await readFile(file, "utf8")])));
}
/** 除了同步记录，不能留下任何临时内容。 */
const expectNoLeftover = async (): Promise<void> => expect(await readdir(path.join(deskPath, ".evolve"))).toEqual(["polydesk-wiki.sha256"]);

describe("syncWiki", () => {
  it("第一次复制出真实的目录与文件，含空目录；再执行时已是最新，不重新写入", async () => {
    await mkdir(mainWiki("drafts"));
    expect(await sync()).toEqual({ result: "synced", message: "已同步主工作区的 Wiki" });
    expect((await lstat(wiki())).isDirectory()).toBe(true);
    expect(await readTree(wiki())).toEqual({ "entries/a.md": "规则", "entries/b.md": "参考" });
    expect(await readdir(wiki("drafts"))).toEqual([]);
    const { mtimeMs, ino } = await lstat(wiki("entries", "a.md"));
    expect((await sync()).result).toBe("same");
    expect(await lstat(wiki("entries", "a.md"))).toMatchObject({ mtimeMs, ino });
    await expectNoLeftover();
  });

  it("主书桌新增、改动与删除的都照样更新；没有自己的改动时，旧的不留副本", async () => {
    await sync();
    await writeWiki(mainDesk, { "a.md": "新规则", "c.md": "新增" });
    await rm(mainWiki("entries", "b.md"));
    expect(await sync()).toEqual({ result: "synced", message: "已同步主工作区的 Wiki" });
    expect(await readTree(wiki())).toEqual({ "entries/a.md": "新规则", "entries/c.md": "新增" });
    expect(existsSync(quarantinePath)).toBe(false);
    await expectNoLeftover();
  });

  it.each<[string, () => Promise<unknown>]>([
    ["改动过", () => writeFile(wiki("entries", "a.md"), "自己改的")],
    ["加了文件", () => writeFile(wiki("entries", "mine.md"), "自己加的")],
    ["加了 symlink", () => symlink("a.md", wiki("entries", "link.md"))],
    ["没有同步记录", () => rm(path.join(deskPath, ".evolve", "polydesk-wiki.sha256"))],
  ])("书桌中的%s：原来的整个移到隔离区并写明位置，再换成主书桌的", async (_title, change) => {
    await sync();
    await change();
    const before = await readTree(wiki());
    await writeWiki(mainDesk, { "a.md": "新规则" });
    const synced = await sync();
    expect(synced).toMatchObject({ result: "synced", isNotice: true, message: expect.stringContaining(`已移到待清理目录：${quarantinePath}`) });
    expect(await readTree(quarantinePath)).toEqual(before);
    expect(await readTree(wiki())).toEqual({ "entries/a.md": "新规则", "entries/b.md": "参考" });
    await expectNoLeftover();
  });

  it("书桌改动过而主书桌没有更新时，也换回主书桌的", async () => {
    await sync();
    await writeFile(wiki("entries", "a.md"), "自己改的");
    expect(await sync()).toMatchObject({ result: "synced", isNotice: true });
    expect(await readTree(wiki())).toEqual(await readTree(mainWiki()));
    expect((await readTree(quarantinePath))["entries/a.md"]).toBe("自己改的");
  });

  it("换上新的之前最后一刻写入的内容也不会丢：移到隔离区", async () => {
    await sync();
    await writeWiki(mainDesk, { "a.md": "新规则" });
    faults.rename = async (source) => {
      if (source === wiki()) await writeFile(wiki("entries", "late.md"), "最后一刻写的");
    };
    expect(await sync()).toMatchObject({ result: "synced", isNotice: true });
    expect((await readTree(quarantinePath))["entries/late.md"]).toBe("最后一刻写的");
  });

  it("隔离区中已有同名内容时不覆盖，原来的保留在书桌中并写明位置", async () => {
    await sync();
    await writeFile(wiki("entries", "a.md"), "自己改的");
    await mkdir(quarantinePath, { recursive: true });
    await writeFile(path.join(quarantinePath, "以前的"), "以前的");
    faults.rename = (_source, target) => {
      if (target === quarantinePath) throw Object.assign(new Error("ENOTEMPTY"), { code: "ENOTEMPTY" });
    };
    const { message, isNotice } = await sync();
    expect(isNotice).toBe(true);
    const kept = /保留在 (\S+)$/.exec(message)?.[1] ?? "";
    expect((await readTree(kept))["entries/a.md"]).toBe("自己改的");
    expect(await readTree(quarantinePath)).toEqual({ 以前的: "以前的" });
  });

  it("写同步记录失败时，改动过的已在隔离区，不留在临时位置；下次照常同步", async () => {
    await sync();
    await writeFile(wiki("entries", "a.md"), "自己改的");
    const record = path.join(deskPath, ".evolve", "polydesk-wiki.sha256");
    await chmod(record, 0o444);
    await expect(sync()).rejects.toThrow("EACCES");
    expect((await readTree(quarantinePath))["entries/a.md"]).toBe("自己改的");
    await expectNoLeftover();
    await chmod(record, 0o644);
    expect((await sync()).result).toBe("same");
  });

  it("书桌目录不在时不建出来", async () => {
    await rm(deskPath, { recursive: true });
    expect(await sync()).toEqual({ result: "skipped", message: "工作区目录不在，未同步" });
    expect(existsSync(deskPath)).toBe(false);
  });

  it.each<[string, () => void]>([
    ["复制第 2 个文件", () => {
      faults.copyFile = (source) => {
        if (source.endsWith("b.md")) throw new Error("模拟磁盘已满");
      };
    }],
    ["换上新的", () => {
      faults.rename = (source, target) => {
        if (target === wiki() && source.includes("-new-")) throw new Error("模拟磁盘已满");
      };
    }],
  ])("%s时出错：原来的 wiki/ 逐字不变，没有留下临时内容，下次照常同步", async (_title, breakSync) => {
    await sync();
    const before = await readTree(wiki());
    await writeWiki(mainDesk, { "a.md": "新规则" });
    breakSync();
    await expect(sync()).rejects.toThrow("模拟磁盘已满");
    expect(await readTree(wiki())).toEqual(before);
    await expectNoLeftover();
    faults.copyFile = undefined;
    faults.rename = undefined;
    expect(await sync()).toEqual({ result: "synced", message: "已同步主工作区的 Wiki" });
  });

  it("复制期间主书桌又有改动：记下的是实际复制到的，之后仍能认出是副本", async () => {
    faults.copyFile = async (source) => {
      if (source.endsWith("a.md")) await writeFile(mainWiki("entries", "b.md"), "复制期间改的");
    };
    expect((await sync()).result).toBe("synced");
    expect(await readFile(wiki("entries", "b.md"), "utf8")).toBe("复制期间改的");
    faults.copyFile = undefined;
    await writeWiki(mainDesk, { "a.md": "新规则" });
    expect(await sync()).toEqual({ result: "synced", message: "已同步主工作区的 Wiki" }); // 不当作用户的改动
  });

  it.each<[string, string, () => Promise<unknown>, string]>([
    ["还没有 wiki/", "missing", () => rm(mainWiki(), { recursive: true }), "主工作区还没有 wiki/"],
    ["的 wiki/ 是 symlink", "skipped", async () => {
      await rename(mainWiki(), path.join(root, "elsewhere"));
      await symlink(path.join(root, "elsewhere"), mainWiki());
    }, "是 symlink 或不是目录"],
    ["的 wiki/ 是 Git 仓库", "skipped", () => mkdir(mainWiki(".git")), "本身是 Git 仓库"],
    ["的 wiki/ 中有 symlink", "skipped", () => symlink("a.md", mainWiki("entries", "link.md")), "entries/link.md"],
  ])("主书桌%s时不同步，已有的副本不变，状态中写明同样的原因", async (_title, result, change, reason) => {
    await sync();
    const before = await readTree(wiki());
    await change();
    expect(await sync()).toEqual({ result, message: expect.stringContaining(reason) });
    expect(await status()).toEqual({ synced: false, detail: expect.stringContaining(reason) });
    expect(await readTree(wiki())).toEqual(before);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["是 symlink", () => symlink(mainWiki(), wiki())],
    ["是文件", () => writeFile(wiki(), "")],
    ["是 Git 仓库", () => mkdir(wiki(".git"), { recursive: true })],
  ])("书桌的 wiki/ %s时不改动", async (_title, create) => {
    await create();
    const before = [await readTree(mainWiki()), (await lstat(wiki())).ino];
    expect(await sync()).toMatchObject({ result: "skipped", message: expect.stringContaining("未改动，也未同步") });
    expect([await readTree(mainWiki()), (await lstat(wiki())).ino]).toEqual(before);
  });
});

describe("readWikiStatus", () => {
  it("逐一写明没有同步、一致、主书桌已更新、书桌有自己的改动；不改动任何内容", async () => {
    expect(await status()).toEqual({ synced: false, detail: expect.stringContaining("还没有同步") });
    expect(await readdir(deskPath)).toEqual([]);
    await sync();
    expect(await status()).toEqual({ synced: true });
    await writeWiki(mainDesk, { "a.md": "新规则" });
    expect(await status()).toEqual({ synced: false, detail: expect.stringContaining("主工作区的 Wiki 已更新") });
    await writeFile(wiki("entries", "b.md"), "自己改的");
    expect(await status()).toEqual({ synced: false, detail: expect.stringContaining("有自己的改动") });
  });

  it("书桌的 wiki/ 是 symlink 时即使内容相同也不算已同步", async () => {
    await symlink(mainWiki(), wiki());
    expect(await status()).toEqual({ synced: false, detail: expect.stringContaining("是 symlink") });
  });
});

describe("findIntactWiki", () => {
  it("只有同步之后没有改动过的才给出删除的办法，删除时之后新出现的文件保留", async () => {
    expect(await findIntactWiki(deskPath)).toEqual({ ok: true, value: null });
    await sync();
    const intact = await findIntactWiki(deskPath);
    if (!intact.ok || intact.value === null) throw new Error("应认为没有改动过");
    await writeFile(wiki("entries", "late.md"), "后来的");
    await expect(intact.value()).rejects.toThrow("ENOTEMPTY");
    expect(await readTree(wiki())).toEqual({ "entries/late.md": "后来的" });
    expect(await findIntactWiki(deskPath)).toEqual({ ok: true, value: null });
  });

  it("有不能读取的内容时给出原因", async () => {
    await sync();
    await chmod(wiki("entries"), 0o000);
    try {
      expect(await findIntactWiki(deskPath)).toEqual({ ok: false, message: expect.stringContaining("EACCES") });
    } finally {
      await chmod(wiki("entries"), 0o755);
    }
  });
});
