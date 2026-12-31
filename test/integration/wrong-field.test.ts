// 界面按原因的开头判断是哪个输入框填错了。用插件后端真实抛出的原因对照：那边改了说法，这里就会失败。
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isBranchRefused } from "../../client/logic/branch-name";
import { errorText } from "../../client/logic/messages";
import { type PoolForm, wrongField } from "../../client/logic/register-form";
import { registerPoolRpc, startTaskRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../support/harness";

let harness: Harness;
beforeAll(async () => {
  harness = await createHarness();
  await harness.registerPool();
  await mkdir(path.join(harness.fixture.root, "empty", "work1"), { recursive: true });
});
afterAll(() => harness.cleanup());

const reasonOf = (request: Promise<unknown>): Promise<string> => request.then(() => "没有拒绝", errorText);
const register = (input: Partial<RpcInput<typeof registerPoolRpc>>): Promise<string> =>
  reasonOf(harness.call(registerPoolRpc, { name: "测试系统", rootDir: harness.fixture.rootDir, ...input }));
const source = (name: string, target: string) => ({ knowledgeEngine: "maestro" as const, knowledgeSources: [{ name, path: target }] });

describe("插件返回的原因属于哪个输入框", () => {
  it.each<[string, () => Partial<RpcInput<typeof registerPoolRpc>>, keyof PoolForm]>([
    ["项目名称为空", () => ({ name: " " }), "name"],
    ["根目录不是绝对路径", () => ({ rootDir: "pool" }), "rootDir"],
    ["根目录不存在", () => ({ rootDir: path.join(harness.fixture.root, "没有这个目录") }), "rootDir"],
    ["主工作区目录名不能用", () => ({ mainDeskName: "a/b" }), "mainDeskName"],
    ["前缀不能用", () => ({ deskPrefix: "-w" }), "deskPrefix"],
    ["根目录文件不能用", () => ({ syncFiles: ["/etc/hosts"] }), "syncFiles"],
    ["本地配置文件不能用", () => ({ copyIgnoredFiles: ["../a"] }), "copyIgnoredFiles"],
    ["缓存目录名不能用", () => ({ cacheDirNames: [".git"] }), "cacheDirNames"],
    ["知识来源的名称不能用", () => source("main", "/data"), "knowledgeSources"],
    ["知识来源的目录不存在", () => source("old", path.join(harness.fixture.root, "没有这个目录")), "knowledgeSources"],
  ])("%s", async (_title, input, field) => {
    const reason = await register(input());
    expect([reason, wrongField(reason)]).toEqual([expect.not.stringContaining("没有拒绝"), field]);
  });

  it("不能确定是哪一项的不指出：主工作区不存在，可能是根目录填错，也可能是目录名填错", async () => {
    const reasons = [await register({ mainDeskName: "work9", rootDir: path.join(harness.fixture.root, "empty") }), await register({ rootDir: path.join(harness.fixture.root, "empty") })];
    expect(reasons).toEqual([expect.stringContaining("主工作区不存在"), expect.stringContaining("未找到 Git 仓库")]);
    expect(reasons.map(wrongField)).toEqual([null, null]);
  });

  it("分支名不合法与已有同名分支才算分支名的问题", async () => {
    const start = (branchName: string) => harness.call(startTaskRpc, { workspaceDir: harness.fixture.mainDesk, mode: "new", branchName, repos: ["frontend"] });
    expect(isBranchRefused(await reasonOf(start("a..b")))).toBe(true);
    expect((await start("main")).blockedReason).toBe("branch_exists");
  });
});
