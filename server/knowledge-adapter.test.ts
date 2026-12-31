import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeMaestro, type FakeMaestro, seedCandidate } from "../test/support/fake-maestro";
import { createMaestroRunner } from "./git/run";
import { adapterFor, type KnowledgeAdapter, stopSearchDaemon } from "./knowledge-adapter";
import {
  initIdentity, type KnowledgeCandidate, listSessions, openSession, reviewSession, sessionsOnDisk, sessionsWithLedger, stageCandidate,
} from "./knowledge-adapter";
import type { MaestroRunner, PoolConfig } from "./types";

let root: string;
let fake: FakeMaestro;
let maestro: MaestroRunner;
const at = (...parts: string[]): string => path.join(root, ...parts);
const inDesk = (...parts: string[]): string => at("work2", ".workflow", ...parts);

const poolWith = (fields: Partial<PoolConfig>): PoolConfig => ({
  id: "pool-00000001", name: "测试系统", rootDir: root, mainDeskName: "work1", deskPrefix: "work", repos: [], syncFiles: [], copyIgnoredFiles: [],
  cacheDirNames: [], desks: [], createdAt: "", updatedAt: "", ...fields,
});
const sources = () => [{ name: "old1", path: at("old1") }, { name: "old2", path: at("old2") }];

function adapter(runner = maestro): KnowledgeAdapter {
  const found = adapterFor({ maestro: runner }, poolWith({ knowledgeEngine: "maestro", knowledgeSources: sources() }));
  if (!found) throw new Error("没有适配器");
  return found;
}
const setup = (runner?: MaestroRunner) => adapter(runner).setupDesk({ mainDeskPath: at("work1"), deskPath: at("work2"), sources: sources() });
const status = (runner?: MaestroRunner, options?: { deadline?: number }) =>
  adapter(runner).getDeskKnowledgeStatus({ mainDeskPath: at("work1"), deskPath: at("work2") }, options);
/** 从 since 起启动过的命令，写成「目录 参数」。 */
const commands = async (since = 0): Promise<string[]> =>
  (await fake.calls()).slice(since).map(({ cwd, args }) => `${path.basename(cwd)} ${args.join(" ")}`);
const links = async (since = 0): Promise<string[]> => (await commands(since)).filter((command) => command.includes(" workspace link "));

const linked = async (): Promise<unknown[]> => JSON.parse(await readFile(inDesk("config.json"), "utf8")).workspaces.linked;
/** 把书桌的链接整个换成这些，相当于用户手工执行 link 与 unlink。 */
async function linkByHand(...workspaces: Array<{ name: string; path: string; share: string[]; write: string[] }>): Promise<void> {
  await mkdir(inDesk(), { recursive: true });
  await writeFile(inDesk("config.json"), JSON.stringify({ workspaces: { linked: workspaces } }));
}
/** 几个目录的仓库标识相同，相当于整目录复制。 */
async function giveIdentity(id: string, ...dirs: string[]): Promise<void> {
  for (const dir of dirs) await writeFile(at(dir, ".workflow", "repository.json"), JSON.stringify({ repo_id: id, repo_name: dir }));
}

const MISSING = "请对该编号执行一次「新建工作区」；仍未链接的，结果中会说明原因";
const relink = (name: string): string => `请在该工作区执行 maestro workspace unlink ${name}，再对该编号执行一次「新建工作区」`;

/** 目录下全部文件的内容与修改时间。 */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const names = await readdir(dir, { recursive: true });
  const entries = await Promise.all(names.sort().map(async (name): Promise<[string, string]> => {
    const stats = await stat(path.join(dir, name));
    return [name, `${stats.mtimeMs} ${stats.isFile() ? await readFile(path.join(dir, name), "utf8") : ""}`];
  }));
  return Object.fromEntries(entries);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-knowledge-")));
  fake = await createFakeMaestro(root);
  maestro = createMaestroRunner({ maestroPath: fake.path });
  for (const dir of ["work1", "old1", "old2"]) await mkdir(at(dir, ".workflow", "knowhow"), { recursive: true });
  await mkdir(at("work2"));
  await writeFile(at("work1", ".workflow", "project.md"), "# 项目\n");
  await writeFile(at("work1", ".workflow", "config.json"), JSON.stringify({ specInjection: { mark: "work1" } }));
  await writeFile(at("old1", ".workflow", "knowhow", "TIP-1.md"), "旧知识\n");
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("adapterFor", () => {
  it.each([undefined, "none", "evolve"] as const)("N-02 引擎为 %s 时没有适配器，不启动进程", async (knowledgeEngine) => {
    expect(adapterFor({ maestro }, poolWith({ knowledgeEngine, knowledgeSources: sources() }))).toBeNull();
    expect(await commands()).toEqual([]);
  });
});

describe("setupDesk", () => {
  it("N-02 先初始化两边的标识，再只读链接主书桌与各来源；来源不共享 spec，来源目录不变", async () => {
    const before = [await snapshot(at("old1")), await snapshot(at("old2"))];
    expect(await setup()).toEqual({ warnings: [], added: ["main", "old1", "old2"] });
    expect(await commands()).toEqual([
      `${path.basename(os.tmpdir())} --version`,
      "work1 workspace identity init",
      "work2 workspace identity init",
      "work2 workspace list --json",
      `work2 workspace link ${at("work1")} --name main --share spec,knowhow,domain`,
      `work2 workspace link ${at("old1")} --name old1 --share knowhow,domain`,
      `work2 workspace link ${at("old2")} --name old2 --share knowhow,domain`,
    ]);
    expect((await commands()).join("\n")).not.toContain("--write");
    expect([await snapshot(at("old1")), await snapshot(at("old2"))]).toEqual(before);
  });

  it("N-02 project.md 复制自主书桌，state.json 为固定内容，不复制 repository.json 与 config.json", async () => {
    await setup();
    expect(await readFile(inDesk("project.md"), "utf8")).toBe("# 项目\n");
    expect(await readFile(inDesk("state.json"), "utf8")).toBe('{"version":"3.0","status":"idle","sessions":[]}');
    const idOf = async (dir: string): Promise<string> => JSON.parse(await readFile(at(dir, ".workflow", "repository.json"), "utf8")).repo_id;
    expect(await idOf("work2")).not.toBe(await idOf("work1"));
    expect(await readFile(inDesk("config.json"), "utf8")).not.toContain("specInjection");
  });

  it("N-02 第二次执行没有 link，书桌与主书桌的 .workflow 都不变", async () => {
    await setup();
    await writeFile(inDesk("project.md"), "工作区自己的说明\n");
    const before = [await snapshot(inDesk()), await snapshot(at("work1", ".workflow"))];
    const since = (await commands()).length;
    expect(await setup()).toEqual({ warnings: [], added: [] });
    expect(await commands(since)).toEqual(["work1 workspace identity init", "work2 workspace identity init", "work2 workspace list --json"]);
    expect([await snapshot(inDesk()), await snapshot(at("work1", ".workflow"))]).toEqual(before);
  });

  it("N-02 新增链接后停止搜索进程并删除 wiki-index.json，没有新增时两者都不动", async () => {
    await setup();
    const run = async (): Promise<boolean[]> => {
      for (const name of ["wiki-index.json", "search-daemon.json", "search-cache.json"]) await writeFile(inDesk(name), "{}");
      await setup();
      return ["wiki-index.json", "search-daemon.json", "search-cache.json"].map((name) => existsSync(inDesk(name)));
    };
    expect(await run()).toEqual([true, true, true]);
    // 去掉一个链接，相当于后来才加的来源
    const config = JSON.parse(await readFile(inDesk("config.json"), "utf8"));
    config.workspaces.linked.pop();
    await writeFile(inDesk("config.json"), JSON.stringify(config));
    expect(await run()).toEqual([false, false, true]);
    expect((await commands()).at(-1)).toBe("work2 search-daemon stop");
  });

  it("停止搜索进程失败时不删除索引，说明何时才能搜到", async () => {
    await mkdir(inDesk());
    for (const name of ["wiki-index.json", "search-daemon.json"]) await writeFile(inDesk(name), "{}");
    await fake.fail("search-daemon stop", "exit1");
    const { warnings, added } = await setup();
    expect(added).toEqual(["main", "old1", "old2"]);
    expect(warnings).toEqual([expect.stringMatching(/^新的知识来源要等搜索进程退出后才能搜到：.*模拟失败/)]);
    expect(existsSync(inDesk("wiki-index.json"))).toBe(true);
  });

  it("书桌的 .workflow 是指向主书桌的 symlink 或文件时跳过：没有初始化与链接，主书桌逐字节不变", async () => {
    await symlink(at("work1", ".workflow"), inDesk());
    const before = await snapshot(at("work1", ".workflow"));
    const expected = { warnings: ["未链接知识：工作区的 .workflow 是 symlink 或不是目录，未改动"], added: [] };
    expect(await setup()).toEqual(expected);
    expect(await snapshot(at("work1", ".workflow"))).toEqual(before);
    await rm(inDesk());
    await writeFile(inDesk(), "");
    expect(await setup()).toEqual(expected);
    expect((await commands()).slice(1)).toEqual([]);
  });

  it("主书桌没有 .workflow 时不替用户初始化", async () => {
    await rm(at("work1", ".workflow"), { recursive: true });
    expect(await setup()).toEqual({ warnings: ["主工作区没有 .workflow/，未链接知识；请先在主工作区初始化 Maestro"], added: [] });
    expect(existsSync(at("work1", ".workflow"))).toBe(false);
    expect(existsSync(inDesk())).toBe(false);
  });

  it("主书桌没有 project.md 时略过", async () => {
    await rm(at("work1", ".workflow", "project.md"));
    expect((await setup()).warnings).toEqual([]);
    expect(existsSync(inDesk("project.md"))).toBe(false);
  });

  it("单个来源链接失败时继续下一个", async () => {
    await rm(at("old1", ".workflow"), { recursive: true });
    const { warnings, added } = await setup();
    expect(added).toEqual(["main", "old2"]);
    expect(warnings).toEqual([expect.stringMatching(/^未链接 old1：.*no \.workflow\/ directory found/)]);
  });

  it("链接超时后不再执行后面的链接，已新增的照常生效", async () => {
    await fake.fail("--name old1", "hang");
    const { warnings, added } = await setup(createMaestroRunner({ maestroPath: fake.path, timeoutMs: 2_000 }));
    expect(added).toEqual(["main"]);
    expect(warnings).toEqual(["未链接 old1：maestro workspace link 超时"]);
    expect(await links()).toHaveLength(2);
  });

  it.each(["identity init", "workspace list"])("%s 失败时结束，没有链接", async (command) => {
    await fake.fail(command, "exit1");
    expect(await setup()).toEqual({ warnings: [expect.stringMatching(/^未链接知识：.*模拟失败/)], added: [] });
    expect(await links()).toEqual([]);
  });

  it("workspace list 的输出无法识别时不当作没有链接", async () => {
    const broken: MaestroRunner = {
      ...maestro,
      run: async (args, options) => (args[1] === "list" ? { ok: true, code: 0, stdout: "[{}]", stderr: "", timedOut: false, message: "" } : maestro.run(args, options)),
    };
    expect(await setup(broken)).toEqual({ warnings: ["未链接知识：maestro workspace list 的输出无法识别"], added: [] });
    expect(await links()).toEqual([]);
  });

  it("同名链接指向别处时只警告，不改动", async () => {
    await mkdir(at("old3", ".workflow"), { recursive: true });
    const link = { name: "old1", path: at("old3"), share: ["knowhow"], write: [] };
    await linkByHand(link);
    const { warnings, added } = await setup();
    expect(warnings).toEqual([`old1 已链接到 ${at("old3")}，未改动`]);
    expect(added).toEqual(["main", "old2"]);
    expect((await linked())[0]).toEqual(link);
  });

  it("已有的链接带写权限时给出收回的命令，不自动改", async () => {
    const link = { name: "main", path: at("work1"), share: ["spec"], write: ["spec", "knowhow"] };
    await linkByHand(link);
    const { warnings, added } = await setup();
    expect(warnings).toEqual([expect.stringMatching(/^main 的链接带有写权限（spec、knowhow）.*请在该工作区执行 maestro workspace revoke main --write spec,knowhow$/)]);
    expect(added).toEqual(["old1", "old2"]);
    expect((await linked())[0]).toEqual(link);
  });

  it("N-02 已用别的名称链接了同一个仓库时不再链接，搜索进程仍能停止；按提示去掉后重跑即可链接", async () => {
    await giveIdentity("same-as-main", "work1");
    // archive 指向的 old1 还没有标识，以后补上时才会重复，所以目录相同也不能链接
    await linkByHand({ name: "work1", path: at("work1"), share: ["spec"], write: [] }, { name: "archive", path: at("old1"), share: ["knowhow"], write: [] });
    await writeFile(inDesk("search-daemon.json"), "{}");
    const advice = (name: string): string => `已用名称 ${name} 链接了同一个仓库；请在该工作区执行 maestro workspace unlink ${name}，再对该编号执行一次「新建工作区」`;
    expect(await setup()).toEqual({ warnings: [`main 未链接：${advice("work1")}`, `old1 未链接：${advice("archive")}`], added: ["old2"] });
    expect(existsSync(inDesk("search-daemon.json"))).toBe(false);
    expect(await status()).toEqual({ linked: false, detail: `未链接 main；未链接 old1。${MISSING}` });
    await linkByHand();
    expect(await setup()).toEqual({ warnings: [], added: ["main", "old1", "old2"] });
    expect(await status()).toEqual({ linked: true });
  });

  it("N-02 来源是主书桌或另一来源的副本时只链接第一个，写明两者的仓库标识相同", async () => {
    await giveIdentity("copied", "work1", "old1");
    expect(await setup()).toEqual({ warnings: [expect.stringMatching(/^old1 未链接：old1 与 main 的仓库标识相同.*再对该编号执行一次「新建工作区」$/)], added: ["main", "old2"] });
    await linkByHand();
    await giveIdentity("other", "old1", "old2");
    expect(await setup()).toEqual({ warnings: [expect.stringMatching(/^old2 未链接：old2 与 old1 的仓库标识相同/)], added: ["main", "old1"] });
  });

  it("N-02 书桌的仓库标识与主书桌相同时不链接，提示换成新的标识", async () => {
    await mkdir(inDesk());
    await giveIdentity("copied", "work1", "work2");
    const { warnings, added } = await setup();
    expect(added).toEqual(["old1", "old2"]);
    expect(warnings).toEqual([
      expect.stringMatching(/^main 未链接：它的仓库标识与本工作区相同.*请在该工作区执行 maestro workspace identity reseed --force，再对该编号执行一次「新建工作区」$/),
    ]);
  });

  it("N-02 已有的链接互相重复时说明去掉哪一个", async () => {
    await giveIdentity("same-as-main", "work1");
    await linkByHand(...["work1", "main"].map((name) => ({ name, path: at("work1"), share: ["spec"], write: [] })));
    const { warnings } = await setup();
    expect(warnings[0]).toBe("work1 与 main 重复，该工作区中的 maestro 搜索会失败：已用名称 work1 链接了同一个仓库；请在该工作区执行 maestro workspace unlink work1");
    expect(await status()).toEqual({ linked: false, detail: "work1 与 main 重复，该工作区中的 maestro 搜索会失败。已用名称 work1 链接了同一个仓库；请在该工作区执行 maestro workspace unlink work1" });
  });

  it.each(['{\n  // 说明\n  "specInjection": {}\n}\n', '{ "specInjection": {}, }', '["x"]', "null"])(
    "N-02 书桌的 config.json 为 %j 时不执行 link，文件逐字节不变", async (config) => {
      await mkdir(inDesk());
      await writeFile(inDesk("config.json"), config);
      const before = await snapshot(inDesk());
      expect(await setup()).toEqual({ warnings: [expect.stringMatching(/^未链接知识：工作区的 \.workflow\/config\.json 不是合法的 JSON 对象/)], added: [] });
      expect(await snapshot(inDesk())).toEqual(before);
      expect((await commands()).slice(1)).toEqual([]);
    },
  );

  it("文件操作失败时返回警告，不抛错，不重建已不存在的书桌", async () => {
    await rm(at("work2"), { recursive: true });
    const { warnings, added } = await setup();
    expect(added).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining("链接知识时出错")]);
    expect(existsSync(at("work2"))).toBe(false);
  });
});

describe("getDeskKnowledgeStatus", () => {
  it("全部链接正确时 linked 为 true，只执行 workspace list", async () => {
    await setup();
    const since = (await commands()).length;
    expect(await status()).toEqual({ linked: true });
    expect(await commands(since)).toEqual(["work2 workspace list --json"]);
  });

  it("缺少、指向别处或已失效时 linked 为 false，detail 逐行写明是哪一个与各自的做法", async () => {
    expect(await status()).toEqual({ linked: false, detail: `未链接 main；未链接 old1；未链接 old2。${MISSING}` });
    await setup();
    await rm(at("old1", ".workflow"), { recursive: true });
    await mkdir(at("old3", ".workflow"), { recursive: true });
    const config = JSON.parse(await readFile(inDesk("config.json"), "utf8"));
    config.workspaces.linked[2].path = at("old3");
    await writeFile(inDesk("config.json"), JSON.stringify(config));
    expect((await status()).detail?.split("\n")).toEqual([
      `old1 的链接已失效（No .workflow directory found at ${at("old1")}）。请恢复 ${at("old1", ".workflow")}，恢复后链接自动生效，无需其他操作`
        + "；目录已移走或不再使用的，请在设置的「知识来源」中修改或删除",
      `old2 已链接到 ${at("old3")}。应为 ${at("old2")}；${relink("old2")}`,
    ]);
    // 重跑扩容不改动已有的链接，照提示做才能修好
    const before = await status();
    expect((await setup()).added).toEqual([]);
    expect(await status()).toEqual(before);
    await mkdir(at("old1", ".workflow"));
    const restored = JSON.parse(await readFile(inDesk("config.json"), "utf8"));
    restored.workspaces.linked.splice(2, 1); // 相当于 workspace unlink old2
    await writeFile(inDesk("config.json"), JSON.stringify(restored));
    expect((await setup()).added).toEqual(["old2"]);
    expect(await status()).toEqual({ linked: true });
  });

  it("主书桌的 .workflow 不在时只说明恢复，它不在「知识来源」中", async () => {
    await setup();
    await rename(at("work1", ".workflow"), at("work1", "moved"));
    expect((await status()).detail).toMatch(/^main 的链接已失效（.*）。请恢复 .*work1\/\.workflow，恢复后链接自动生效，无需其他操作$/);
    await rename(at("work1", "moved"), at("work1", ".workflow"));
    expect(await status()).toEqual({ linked: true });
  });

  it("目录都在而仍然失效的（仓库标识变了），要先解除再重跑扩容", async () => {
    await setup();
    const listed = [["main", "work1"], ["old1", "old1"], ["old2", "old2"]].map(([name, dir]) => ({
      name, resolvedPath: at(dir), valid: name !== "old1", ...(name === "old1" ? { error: "Linked repository identity mismatch" } : {}),
    }));
    const stale: MaestroRunner = {
      ...maestro, run: async () => ({ ok: true, code: 0, stdout: JSON.stringify(listed), stderr: "", timedOut: false, message: "" }),
    };
    expect(await status(stale)).toEqual({ linked: false, detail: `old1 的链接已失效（Linked repository identity mismatch）。${relink("old1")}` });
  });

  it("退出码非 0、超时或找不到 maestro 时抛错，不当作没有链接", async () => {
    await expect(status(createMaestroRunner({ maestroPath: at("gone") }))).rejects.toThrow("找不到 maestro");
    await fake.fail("workspace list", "exit1");
    await expect(status()).rejects.toThrow("模拟失败");
    await fake.fail("workspace list", "hang");
    await expect(status(undefined, { deadline: Date.now() + 500 })).rejects.toThrow("超时");
  });

  it("命令挂起时到 deadline 就结束，不等 maestro 自己的 15 秒", async () => {
    await fake.fail("workspace list", "hang");
    const started = Date.now();
    await expect(status(undefined, { deadline: started + 500 })).rejects.toThrow("超时");
    expect(Date.now() - started).toBeLessThan(8_000);
  });
});

describe("stopSearchDaemon", () => {
  beforeEach(() => mkdir(inDesk()));

  it("没有登记时直接返回，不启动进程", async () => {
    expect(await stopSearchDaemon(maestro, at("work2"))).toEqual({ ok: true });
    expect(await commands()).toEqual([]);
  });

  it("正在启动时先等它登记再停止", async () => {
    await writeFile(inDesk("search-daemon-spawning"), "");
    const registered = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      await writeFile(inDesk("search-daemon.json"), "{}");
      await rm(inDesk("search-daemon-spawning"));
    })();
    expect(await stopSearchDaemon(maestro, at("work2"))).toEqual({ ok: true });
    await registered;
    expect(await commands()).toEqual(["work2 search-daemon stop"]);
    expect(existsSync(inDesk("search-daemon.json"))).toBe(false);
  });

  it("启动标记一直存在而没有登记时，约 2 秒后返回", async () => {
    await writeFile(inDesk("search-daemon-spawning"), "");
    const started = Date.now();
    expect(await stopSearchDaemon(maestro, at("work2"))).toEqual({ ok: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_000);
    expect(await commands()).toEqual([]);
  });

  it("命令失败，或执行后 5 秒仍有登记时返回失败", async () => {
    await writeFile(inDesk("search-daemon.json"), "{}");
    const stuck: MaestroRunner = { ...maestro, run: async () => ({ ok: true, code: 0, stdout: "", stderr: "", timedOut: false, message: "" }) };
    expect(await stopSearchDaemon(stuck, at("work2"))).toEqual({ ok: false, message: "搜索进程在 5 秒内没有退出" });
    await fake.fail("search-daemon stop", "exit1");
    expect(await stopSearchDaemon(maestro, at("work2"))).toEqual({ ok: false, message: expect.stringContaining("模拟失败") });
  });
});

describe("经验", () => {
  const candidate: KnowledgeCandidate = {
    id: "KDC-0", target: "knowhow", title: "-标题", content: "正文", category: null, type: "recipe", keywords: ["k1", "k2"],
    sourceKind: "manual", action: "propose", status: "pending", evidenceRefs: [],
  };
  const session = (id: string, ...parts: string[]): string => at("work1", ".workflow", "sessions", id, ...parts);
  const evidence = `.workflow/polydesk-inbox/${"0".repeat(64)}.md`;
  /** 命令成功而输出为 stdout。 */
  const printing = (stdout: string): MaestroRunner => ({ ...maestro, run: async () => ({ ok: true, code: 0, stdout, stderr: "", timedOut: false, message: "" }) });

  it("N-05 暂存后读回的内容与原来相同；Session 可重复建立", async () => {
    await mkdir(at("work1", ".workflow", "polydesk-inbox"));
    await writeFile(at("work1", evidence), "正文");
    expect(await initIdentity(maestro, at("work1"))).toMatchObject({ ok: true });
    for (let count = 0; count < 2; count += 1) expect(await openSession(maestro, at("work1"), "polydesk-inbox")).toMatchObject({ ok: true });
    const spec: KnowledgeCandidate = { ...candidate, target: "spec", title: "规范", type: null, category: "arch", keywords: [] };
    for (const item of [candidate, spec]) expect(await stageCandidate(maestro, at("work1"), { sessionId: "polydesk-inbox", evidence, candidate: item })).toMatchObject({ ok: true });
    const stored = { id: expect.stringMatching(/^KDC-/), evidenceRefs: ["session:polydesk-inbox", `${evidence}:1`] };
    expect(await reviewSession(maestro, at("work1"), "polydesk-inbox")).toEqual({ ok: true, value: [{ ...candidate, ...stored }, { ...spec, ...stored }] });
    expect(await listSessions(maestro, at("work1"))).toEqual({ ok: true, value: [{ id: "polydesk-inbox", status: "open" }] });
  });

  it("N-05 旧格式的候选没有类型与关键词；标题去掉首尾空格", async () => {
    await seedCandidate(at("work1"), "s1", { title: "旧的 " });
    const ledger = JSON.parse(await readFile(session("s1", "knowledge-delta.json"), "utf8"));
    delete ledger.candidates[0].payload;
    await writeFile(session("s1", "knowledge-delta.json"), JSON.stringify(ledger));
    expect(await reviewSession(maestro, at("work1"), "s1")).toMatchObject({ ok: true, value: [{ title: "旧的", type: null, keywords: [] }] });
  });

  it("N-05 磁盘上有经验记录的 Session 都算，包括只有 Run 有记录的与 session.json 损坏的；只建了一半的不算", async () => {
    await seedCandidate(at("work1"), "s1", {});
    await seedCandidate(at("work1"), "s2", {}, { runId: "r1" });
    await mkdir(session("half", "receipts"), { recursive: true });
    await mkdir(session("run-only", "runs", "r1"), { recursive: true });
    await writeFile(session(".session-store.lock"), "");
    await writeFile(session("s1", "session.json"), "{");
    expect(await sessionsOnDisk(at("work1"))).toEqual(["run-only", "s1", "s2"]);
    expect(await sessionsWithLedger(at("work1"))).toEqual([
      { id: "s1", ledgers: ["knowledge-delta.json"] }, { id: "s2", ledgers: [path.join("runs", "r1", "knowledge-delta.json")] },
    ]);
    expect(await sessionsWithLedger(at("work2"))).toEqual([]);
    expect(await listSessions(maestro, at("work1"))).toMatchObject({ ok: true, value: [{ id: "s2" }] });
  });

  it("N-05 列出之后才消失的经验记录写明没有读到，不当作没有经验", async () => {
    await seedCandidate(at("work1"), "s1", {});
    await seedCandidate(at("work1"), "s1", {}, { runId: "r1" });
    const [{ ledgers }] = await sessionsWithLedger(at("work1"));
    for (const file of ledgers) await rm(session("s1", file));
    expect(await reviewSession(maestro, at("work1"), "s1", undefined, ledgers)).toEqual({
      ok: true, value: [], unread: expect.stringMatching(/^有 1 个 Run 的知识未能读取.*；有一份 knowledge-delta\.json 在读取途中消失/),
    });
    expect(await reviewSession(maestro, at("work1"), "s1")).toEqual({ ok: true, value: [] });
  });

  it("N-05 review 略过 run.json 损坏的 Run 时写明还有没读到的", async () => {
    await seedCandidate(at("work1"), "s1", { title: "读到的" });
    await seedCandidate(at("work1"), "s1", {}, { runId: "r1" });
    expect(await reviewSession(maestro, at("work1"), "s1")).not.toHaveProperty("unread");
    await rm(session("s1", "runs", "r1", "run.json"));
    expect(await reviewSession(maestro, at("work1"), "s1")).toMatchObject({ ok: true, value: [{ title: "读到的" }], unread: expect.stringContaining("有 1 个 Run") });
  });

  it.each(["", "[]", "{}", "{\"result\":null}", "{\"ledger_count\":0,\"candidates\":[{}]}"])("N-05 输出为 %j 时算读取失败，不当作没有经验", async (stdout) => {
    expect(await listSessions(printing(stdout), at("work1"))).toEqual({ ok: false, message: "maestro session list 的输出无法识别" });
    expect(await reviewSession(printing(stdout), at("work1"), "s1")).toEqual({ ok: false, message: "maestro knowledge review 的输出无法识别" });
  });
});
