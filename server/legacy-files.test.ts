import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOARD_FILE, cleanDeskLegacyFiles, cleanLegacyFiles, isIntact, listKeptLegacyFiles, seal, SLOT_FILE } from "./legacy-files";
import type { PoolConfig } from "./types";

// 只用来在指定的文件上注入失败或变化；没有设置时执行真实的函数
const faults = vi.hoisted(() => ({ readFile: undefined as ((file: string) => Promise<void>) | undefined, unlink: undefined as ((file: string) => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (file: string, encoding: "utf8") => {
      await faults.readFile?.(file);
      return actual.readFile(file, encoding);
    },
    unlink: async (file: string) => {
      await faults.unlink?.(file);
      await actual.unlink(file);
    },
  };
});

const HASH = /polydesk-sha256:[0-9a-f]{64}/;
const EMPTY = `polydesk-sha256:${"0".repeat(64)}`;
/** 1.7.0 实际生成的内容。 */
const SLOT_170 = `{
  "contentHash": "polydesk-sha256:c4819fc5b6e4247bbec7aac6624e8279c2e54c44152600175e0e2cf028c9d2a6",
  "poolId": "pool-1",
  "deskName": "work2",
  "isMain": false,
  "boardPath": "POLYDESK_BOARD.md",
  "currentTaskId": "T-01",
  "currentTaskTitle": "登录",
  "activeBranch": "feat/a",
  "activeRepos": [
    "frontend"
  ]
}
`;
/** 同上，含一个进行中的任务。 */
const BOARD_170 = `<!-- polydesk-sha256:04c6eeed604c2f87956b34d82d05da782e10b9976fee0144390468003783357a -->
<!-- poolId: pool-1 -->
# 任务清单：测试系统

由 PolyDesk 生成，手动修改会被覆盖；请在 PolyDesk 的「任务」中修改。

用户在任意工作区提问「还有什么要推进的」「下一步做什么」时，先读当前目录的 \`.polydesk-slot.json\` 和 \`POLYDESK_BOARD.md\`，必须严格按以下 3 栏回答，绝不混为一谈：

1. 当前工作区的任务：列出 \`currentTaskId\` 对应任务的标题、分支与涉及仓库，不列子项；若当前工作区未关联任务（\`currentTaskId\` 为 null），明确提示「当前工作区未关联任务，可从下方选择新任务」。
2. 待办任务（Todo，可在当前工作区开始）：仅列出未被任何工作区占用的任务，以及已完成任务的后续事项。
3. 其他工作区进行中的任务（仅供参考，严禁在当前工作区重复修改）：逐项写明任务所在的工作区，避免重复开发。

## In Progress（进行中 — 禁止在其他工作区重复开发）

| Task ID | 标题 | 所在工作区 | 分支 | 涉及仓库 |
| --- | --- | --- | --- | --- |
| T-01 | 登录 | work2 | feat/a | frontend |

## Todo（待办 — 可在任意空闲工作区开始）

（无）

## Done（已完成）

（无）
`;
const boardOf = (poolId: string): string => seal(`<!-- ${EMPTY} -->\n<!-- poolId: ${poolId} -->\n# 任务清单\n`);
const TEMPS = [BOARD_FILE, SLOT_FILE].map((name) => `${name}.polydesk.tmp`);
const COPIES = [".polydesk-slot.edited-20260301T020304005Z.json", "POLYDESK_BOARD.edited-20260301T020304005Z.md"];

let root: string;
let pool: PoolConfig;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-legacy-")));
  pool = {
    id: "pool-1", name: "测试系统", rootDir: root, mainDeskName: "work1", deskPrefix: "work", repos: [], syncFiles: [], copyIgnoredFiles: [], cacheDirNames: [],
    desks: [1, 2, 3].map((index) => ({ index, name: `work${index}`, state: "ready" as const })), createdAt: "", updatedAt: "",
  };
  for (const { name } of pool.desks) await mkdir(path.join(root, name));
});
afterEach(async () => {
  Object.assign(faults, { readFile: undefined, unlink: undefined });
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const at = (desk: string, name: string): string => path.join(root, desk, name);
/** 1.7.0 在工作区中留下的两个文件，内容没有改动过。 */
async function writeBoth(...desks: string[]): Promise<void> {
  for (const desk of desks) await Promise.all([writeFile(at(desk, BOARD_FILE), BOARD_170), writeFile(at(desk, SLOT_FILE), SLOT_170)]);
}
const namesIn = async (desk: string): Promise<string[]> => (await readdir(path.join(root, desk))).sort();
const BOTH = [SLOT_FILE, BOARD_FILE];

describe("seal 与 isIntact", () => {
  it("认得 1.7.0 写的内容", () => {
    for (const text of [SLOT_170, BOARD_170]) {
      expect(isIntact(text)).toBe(true);
      expect(seal(text)).toBe(text);
    }
  });

  it("改动任何一处都能发现，标记缺失或不完整也算改动", () => {
    const sealed = seal(`<!-- ${EMPTY} -->\n正文\n`);
    expect(isIntact(sealed)).toBe(true);
    expect(sealed).not.toContain("0".repeat(64));
    for (const edited of [sealed.replace("正文", "正文。"), `${sealed}\n`, sealed.replace(HASH, "polydesk-sha256:"), "用户自己的文件\n", ""]) {
      expect(isIntact(edited)).toBe(false);
    }
  });

  it("正文中有相同格式的文字时，仍以第一个标记为准", () => {
    const text = seal(`<!-- ${EMPTY} -->\n| T-01 | ${EMPTY} |\n`);
    expect(isIntact(text)).toBe(true);
    expect(text).toContain(`| T-01 | ${EMPTY} |`);
    expect(isIntact(text.replace("T-01", "T-02"))).toBe(false);
  });
});

describe("清理", () => {
  it("没有改动过且属于本项目的两种文件都删除，其他内容不动", async () => {
    await writeBoth("work1", "work2");
    await writeFile(at("work2", "AGENTS.md"), "说明");
    expect(await cleanLegacyFiles(pool)).toEqual([]);
    expect([await namesIn("work1"), await namesIn("work2")]).toEqual([[], ["AGENTS.md"]]);
  });

  it("手改过的、属于其他项目的、symlink 与目录都不动，并且列出", async () => {
    await writeFile(at("work1", BOARD_FILE), `${boardOf("pool-1")}手写的一行\n`);
    await writeFile(at("work1", SLOT_FILE), SLOT_170.replace("登录", "登录页"));
    await writeFile(at("work2", BOARD_FILE), boardOf("pool-other")); // 移除后重新添加的项目，可能是任务记录的最后一份
    await mkdir(at("work2", SLOT_FILE));
    const outside = path.join(root, "outside.md");
    await writeFile(outside, boardOf("pool-1"));
    await symlink(outside, at("work3", BOARD_FILE));
    expect(await cleanLegacyFiles(pool)).toEqual([]);
    expect([await namesIn("work1"), await namesIn("work2"), await namesIn("work3")]).toEqual([BOTH, BOTH, [BOARD_FILE]]);
    expect(await readFile(at("work1", BOARD_FILE), "utf8")).toContain("手写的一行");
    expect(await readFile(outside, "utf8")).toBe(boardOf("pool-1"));
    expect(await listKeptLegacyFiles(pool)).toEqual([...BOTH.map((name) => at("work1", name)), ...BOTH.map((name) => at("work2", name)), at("work3", BOARD_FILE)]);
  });

  it("旧版另存的手改副本不删除，即使内容完整，并且列出", async () => {
    await writeBoth("work2");
    for (const name of COPIES) await writeFile(at("work2", name), boardOf("pool-1"));
    expect(await cleanLegacyFiles(pool)).toEqual([]);
    expect(await namesIn("work2")).toEqual(COPIES);
    expect(await listKeptLegacyFiles(pool)).toEqual(COPIES.map((name) => at("work2", name)));
  });

  it("写到一半留下的 .polydesk.tmp 是普通文件时删除，是目录时不动", async () => {
    await writeFile(at("work1", TEMPS[0]), "写了一半");
    await writeFile(at("work1", TEMPS[1]), "");
    await mkdir(at("work2", TEMPS[0]));
    expect(await cleanLegacyFiles(pool)).toEqual([]);
    expect([await namesIn("work1"), await namesIn("work2")]).toEqual([[], [TEMPS[0]]]);
  });

  it("用户自己的 POLYDESK_BOARD.md.tmp 不动", async () => {
    await writeBoth("work1");
    await writeFile(at("work1", `${BOARD_FILE}.tmp`), "用户的草稿");
    expect(await cleanLegacyFiles(pool)).toEqual([]);
    expect(await readFile(at("work1", `${BOARD_FILE}.tmp`), "utf8")).toBe("用户的草稿");
    expect(await namesIn("work1")).toEqual([`${BOARD_FILE}.tmp`]);
  });

  it("主工作区是 symlink 时照常清理，分身工作区是 symlink 时不处理，指向处的文件不变", async () => {
    await writeBoth("work1", "work2");
    for (const desk of ["work1", "work2"]) {
      await rename(path.join(root, desk), path.join(root, `away-${desk}`));
      await symlink(path.join(root, `away-${desk}`), path.join(root, desk));
    }
    expect(await cleanDeskLegacyFiles(pool, "work1")).toEqual([]);
    expect(await cleanDeskLegacyFiles(pool, "work2")).toEqual([]);
    expect([await namesIn("away-work1"), await namesIn("away-work2")]).toEqual([[], BOTH]);
    expect(await readFile(at("away-work2", SLOT_FILE), "utf8")).toBe(SLOT_170);
  });

  it("正在删除的工作区跳过", async () => {
    await writeBoth("work1", "work2");
    pool.desks[1].state = "removing";
    expect(await cleanLegacyFiles(pool)).toEqual([]);
    expect([await namesIn("work1"), await namesIn("work2")]).toEqual([[], BOTH]);
  });

  it("一处失败时其他文件与工作区照常清理，返回说明", async () => {
    await writeBoth("work1", "work2");
    faults.unlink = async (file) => {
      if (file === at("work1", BOARD_FILE)) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    };
    expect(await cleanLegacyFiles(pool)).toEqual(["work1：POLYDESK_BOARD.md 未删除：EACCES"]);
    expect([await namesIn("work1"), await namesIn("work2")]).toEqual([[BOARD_FILE], []]);
  });

  it("清理途中文件已不在时不算失败", async () => {
    await writeBoth("work1", "work2");
    faults.readFile = async (file) => {
      if (file === at("work1", BOARD_FILE)) await rm(file);
    };
    faults.unlink = async (file) => {
      if (file === at("work2", SLOT_FILE)) await rm(file);
    };
    expect(await cleanLegacyFiles(pool)).toEqual([]);
    expect([await namesIn("work1"), await namesIn("work2")]).toEqual([[], []]);
  });

  it("工作区目录不存在，或其中没有旧文件时不抛错", async () => {
    await rm(path.join(root, "work2"), { recursive: true });
    expect(await cleanLegacyFiles(pool)).toEqual([]);
    expect(await cleanDeskLegacyFiles(pool, "work9")).toEqual([]);
  });
});

describe("listKeptLegacyFiles", () => {
  it("没有改动过而还没有清理的不列", async () => {
    await writeBoth("work1", "work2");
    expect(await listKeptLegacyFiles(pool)).toEqual([]);
  });

  it("工作区目录读不到时写日志并当作没有，其他工作区照常列出；目录不存在时不写", async () => {
    await writeFile(at("work1", BOARD_FILE), "手写的内容\n");
    await rm(path.join(root, "work2"), { recursive: true });
    await writeFile(path.join(root, "work2"), "不是目录");
    await rm(path.join(root, "work3"), { recursive: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await listKeptLegacyFiles(pool)).toEqual([at("work1", BOARD_FILE)]);
    expect(warn.mock.calls).toEqual([[`无法查找旧版的任务文件，${path.join(root, "work2")}：ENOTDIR`]]);
  });
});
