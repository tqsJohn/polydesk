import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOARD_FILE, SLOT_FILE } from "./legacy-files";
import { assertCacheDirName, assertCopyIgnoredPath, assertDeskNamePart, assertRelativePath, assertSyncFileLocations, InputError } from "./validate";
import { assertKnowledgeSourceName, assertSyncFile, RESERVED_ROOT_FILES } from "./validate";

const REPOS = ["frontend", "backend"];

function rejection(run: () => unknown): InputError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(InputError);
    return error as InputError;
  }
  throw new Error("没有拒绝");
}

type Assert = (value: string, field: string) => unknown;
const cacheDirName: Assert = (value) => assertCacheDirName(value);
const copyIgnored: Assert = (value) => assertCopyIgnoredPath(value, REPOS);

describe("名称与路径白名单", () => {
  it.each<[string, string, string, Assert]>([
    ["根目录文件", "../x", "不能含空的路径段、. 或 ..", assertRelativePath],
    ["根目录文件", "/etc/x", "必须是相对路径", assertRelativePath],
    ["本地配置文件", "a/../../b", "不能含空的路径段、. 或 ..", copyIgnored],
    ["根目录文件", "C:\\x", "不能含反斜杠", assertRelativePath],
    ["工作区名称前缀", "a/b", "不能含路径分隔符", assertDeskNamePart],
    ["主工作区目录名", "a\\b", "不能含反斜杠", assertDeskNamePart],
    ["缓存目录名", "a/b", "不能含路径分隔符", cacheDirName],
    ["工作区名称前缀", "-x", "不能以 - 开头", assertDeskNamePart],
    // 以上 8 个来自任务定义，以下是其余规则
    ["根目录文件", "--force", "不能以 - 开头", assertRelativePath],
    ["本地配置文件", "-x/y", "不能以 - 开头", copyIgnored],
    ["缓存目录名", "-rf", "不能以 - 开头", cacheDirName],
    ["根目录文件", "C:/x", "必须是相对路径", assertRelativePath],
    ["根目录文件", "a//b", "不能含空的路径段、. 或 ..", assertRelativePath],
    ["根目录文件", "a/", "不能含空的路径段、. 或 ..", assertRelativePath],
    ["根目录文件", "./a", "不能含空的路径段、. 或 ..", assertRelativePath],
    ["根目录文件", "", "不能为空", assertRelativePath],
    ["根目录文件", "a\nb", "不能含控制字符", assertRelativePath],
    ["根目录文件", "a/.GIT/config", "不能进入 .git", assertRelativePath],
    ["工作区名称前缀", "", "不能为空", assertDeskNamePart],
    ["工作区名称前缀", " x", "首尾不能有空白", assertDeskNamePart],
    ["工作区名称前缀", "x ", "首尾不能有空白", assertDeskNamePart],
    ["工作区名称前缀", "a\0b", "不能含控制字符", assertDeskNamePart],
    ["主工作区目录名", ".", "不能是 . 或 ..", assertDeskNamePart],
    ["主工作区目录名", "..", "不能是 . 或 ..", assertDeskNamePart],
    ["缓存目录名", "..", "不能是 . 或 ..", cacheDirName],
    ["缓存目录名", ".git", "不能是 .git", cacheDirName],
    ["缓存目录名", ".Git", "不能是 .git", cacheDirName],
  ])("T458 %s 拒绝 %j：%s", (field, value, reason, assert) => {
    expect(rejection(() => assert(value, field)).message).toBe(`${field}的值「${value}」无效：${reason}`);
  });

  it("合法的名称与路径通过", () => {
    for (const name of ["work", "work1", "desk-", "工作区", "a b", "..x", ".hidden"]) assertDeskNamePart(name, "deskPrefix");
    for (const name of ["node_modules", ".gradle", "__pycache__", ".gitcache"]) assertCacheDirName(name);
    for (const file of ["AGENTS.md", "docs/AGENTS.md", "a/-x", ".github/a.yml", "..x/y", "文档/说明.md"]) assertRelativePath(file, "syncFiles");
  });

  it("assertCopyIgnoredPath 拆出子仓名与仓内路径", () => {
    expect(assertCopyIgnoredPath("backend/src/main/application-local.yml", REPOS)).toEqual({
      repo: "backend",
      path: "src/main/application-local.yml",
    });
  });

  it.each(["frontend", "Frontend/.env", "other/.env", ".env"])("assertCopyIgnoredPath 拒绝不在子仓之内的 %s", (value) => {
    expect(rejection(() => assertCopyIgnoredPath(value, REPOS)).message).toBe(
      `本地配置文件的值「${value}」无效：必须写成 <仓库名>/<相对路径>，仓库名为 frontend、backend`,
    );
  });
});

describe("assertSyncFileLocations", () => {
  let root: string;
  let desk: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-validate-")));
    desk = path.join(root, "work1");
    for (const dir of ["work1/frontend/config", "work1/backend", "work1/docs", "outside", "work1-other"]) {
      await mkdir(path.join(root, dir), { recursive: true });
    }
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const expectRejected = async (value: string, reason: string): Promise<void> => {
    const attempt = assertSyncFileLocations(desk, REPOS, ["AGENTS.md", value]);
    await expect(attempt).rejects.toBeInstanceOf(InputError);
    await expect(attempt).rejects.toThrow(`根目录文件的值「${value}」无效：${reason}`);
  };

  it.each(["backend/config/app.yml", "Backend/app.yml", "backend"])("T459 拒绝子仓内的路径 %s", async (value) => {
    await expectRejected(value, "位于仓库 backend 之内");
  });

  it("T459 拒绝父目录是指向子仓的 symlink，指向子仓的子目录也一样", async () => {
    await symlink(path.join(desk, "frontend"), path.join(desk, "repo-link"));
    await symlink("frontend/config", path.join(desk, "config-link"));
    await expectRejected("repo-link/AGENTS.md", "父目录经 symlink 指向仓库 frontend");
    await expectRejected("config-link/new/AGENTS.md", "父目录经 symlink 指向仓库 frontend");
  });

  it("T459 拒绝父目录是指向书桌外的 symlink，名称前缀与书桌相同的目录也算书桌外", async () => {
    await symlink(path.join(root, "outside"), path.join(desk, "out"));
    await symlink(path.join(root, "work1-other"), path.join(desk, "sibling"));
    await expectRejected("out/AGENTS.md", "父目录经 symlink 指向工作区之外");
    await expectRejected("sibling/AGENTS.md", "父目录经 symlink 指向工作区之外");
  });

  it("T459 父目录无法解析时拒绝", async () => {
    await symlink(path.join(root, "gone"), path.join(desk, "dangling"));
    await expectRejected("dangling/AGENTS.md", "悬空的 symlink");
  });

  it("T459 逐项检查相对路径", async () => {
    await expectRejected("../outside/AGENTS.md", "不能含空的路径段、. 或 ..");
  });

  it("T459 docs/AGENTS.md 通过，经 symlink 访问书桌、目录尚不存在时也通过", async () => {
    await symlink(desk, path.join(root, "desk-link"));
    await symlink("docs", path.join(desk, "docs-link"));
    const files = ["AGENTS.md", "docs/AGENTS.md", "docs-link/AGENTS.md", "new/dir/AGENTS.md", "backend-notes/a.md"];
    await assertSyncFileLocations(desk, REPOS, files);
    await assertSyncFileLocations(path.join(root, "desk-link"), REPOS, files);
    await assertSyncFileLocations(path.join(root, "work2"), REPOS, ["docs/AGENTS.md"]);
  });
});

describe("旧版的任务文件与知识来源的名称", () => {
  it("RESERVED_ROOT_FILES 与启动时清理的两个文件一致", () => {
    expect(RESERVED_ROOT_FILES).toEqual([BOARD_FILE, SLOT_FILE]);
  });

  it.each(["POLYDESK_BOARD.md", "polydesk_board.MD", ".polydesk-slot.json", ".POLYDESK-slot.json"])("assertSyncFile 拒绝 %s", (value) => {
    expect(rejection(() => assertSyncFile(value)).message).toBe(`根目录文件的值「${value}」无效：该文件名属于旧版 PolyDesk 的任务文件，不能填写在此处`);
  });

  it("assertSyncFile 照常检查相对路径，其他文件通过", () => {
    expect(rejection(() => assertSyncFile("../x")).message).toContain("不能含空的路径段");
    for (const file of ["AGENTS.md", "docs/POLYDESK_BOARD.md", "POLYDESK_BOARD.txt"]) assertSyncFile(file);
  });

  it.each([
    ["", "名称只能含"], ["-old", "名称只能含"], ["a b", "名称只能含"], ["旧工作区", "名称只能含"], ["a.b", "名称只能含"], ["old\n", "名称只能含"],
    ["main", "不能是 main 或 current"], ["Main", "不能是 main 或 current"], ["CURRENT", "不能是 main 或 current"],
  ])("assertKnowledgeSourceName 拒绝 %j：%s", (value, reason) => {
    expect(rejection(() => assertKnowledgeSourceName(value)).message).toContain(reason);
  });

  it("assertKnowledgeSourceName 合法的名称通过", () => {
    for (const name of ["old1", "_x", "tzj-1", "Main2", "0"]) assertKnowledgeSourceName(name);
  });
});
