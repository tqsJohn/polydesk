import { describe, expect, it } from "vitest";
import { agentRules, importCommand, type InboxOutput, inboxLines, syncResult } from "./knowledge";

const textsOf = (output: InboxOutput | null, error: string | null = null): string[] => inboxLines({ output, error }).map(({ text }) => text);
const read = (pending: number, fields: Partial<InboxOutput> = {}): InboxOutput => ({ pending, strays: [], outdated: [], warnings: [], ...fields });

describe("inboxLines", () => {
  it("N-05 待审条数为 0 时也显示", () => {
    expect(inboxLines({ output: read(0), error: null })).toEqual([{ text: "待审核知识 0 条", tone: "text" }]);
  });

  it("N-05 写明哪里有没有提到主工作区的提案、哪些工作区的 Wiki 不是最新，以及没有读到的", () => {
    const output = read(2, { strays: [{ place: "work2", pending: 1 }, { place: "work3/frontend", pending: 3 }], outdated: ["work2", "work4"], warnings: ["work5 的待审提案读取失败：超时"] });
    expect(inboxLines({ output, error: null })).toEqual([
      { text: "待审核知识 2 条", tone: "text" },
      { text: "没有提到主工作区的提案：work2 1 条、work3/frontend 3 条", tone: "warning" },
      { text: "Wiki 不是最新：work2、work4", tone: "warning" },
      { text: "work5 的待审提案读取失败：超时", tone: "warning" },
    ]);
  });

  it("N-05 没有读到条数时只有原因，不当作 0 条", () => {
    expect(inboxLines({ output: { detail: "超时", warnings: [] }, error: null })).toEqual([{ text: "待审核知识读取失败：超时", tone: "warning" }]);
    for (const output of [{ blockedReason: "registry_error", warnings: [] }, { warnings: [] }] satisfies InboxOutput[]) {
      const texts = textsOf(output);
      expect(texts).toEqual([expect.stringMatching(/^待审核知识读取失败：\S/)]);
    }
  });

  it("N-05 刷新失败时只有原因，不显示上一次的条数；还没有结果时没有内容", () => {
    expect(inboxLines({ output: read(2), error: "连接已断开" })).toEqual([{ text: "待审核知识读取失败：连接已断开", tone: "warning" }]);
    expect(textsOf(null)).toEqual([]);
  });
});

describe("syncResult", () => {
  it("全部同步或都是最新时没有问题；有没有同步的逐条列出", () => {
    expect(syncResult({ synced: ["work2", "work3"], warnings: [] })).toEqual({ text: "已同步 work2、work3", problem: null });
    expect(syncResult({ synced: [], warnings: [] })).toEqual({ text: "各工作区的 Wiki 都已是最新", problem: null });
    const lines = ["work3 未同步：正在重置"];
    expect(syncResult({ synced: ["work2"], warnings: lines })).toEqual({ text: "已同步 work2", problem: { kind: "decide", text: "已同步 work2", lines } });
    expect(syncResult({ synced: [], warnings: lines }).problem).toEqual({ kind: "decide", text: "有工作区没有同步", lines });
  });

  it("没有执行时给出原因，不说都是最新", () => {
    expect(syncResult({ synced: [], warnings: [], detail: "主工作区还没有 wiki/" })).toEqual({ text: "主工作区还没有 wiki/", problem: { kind: "failed", text: "主工作区还没有 wiki/" } });
    expect(syncResult({ synced: [], warnings: [], blockedReason: "not_owner" }).problem).toMatchObject({ kind: "failed", text: expect.stringMatching(/\S/) });
  });
});

describe("给用户复制的内容", () => {
  it("主工作区写绝对路径，有空格时加引号", () => {
    expect(importCommand("/srv/pool/work1")).toBe("evolve kb import --root /srv/pool/work1");
    expect(importCommand("/srv/my pool/work1")).toBe("evolve kb import --root '/srv/my pool/work1'");
  });

  it("日常经验写 episodic，用户确认之后才提 constraint 与 reference；写到主工作区的都带 --root，提案都带依据", () => {
    const rules = agentRules("/srv/my pool/work1");
    const commands = [...rules.matchAll(/`(evolve kb [^`]+)`/g)].map(([, command]) => command);
    const episodic = commands.filter((command) => command.includes("--kind episodic"));
    expect(episodic).toHaveLength(1);
    expect(episodic[0]).not.toContain("--root"); // 只留在当前工作区
    const proposals = commands.filter((command) => command.includes("--kind constraint"));
    expect(proposals).toHaveLength(1);
    for (const command of proposals) {
      expect(command).toContain("--root '/srv/my pool/work1'");
      expect(command).toContain("--evidence");
      expect(command).not.toContain("--apply");
    }
    expect(rules).toContain("用户确认");
    expect(rules).toMatch(/不要加 `--apply`，也不要执行 `evolve kb apply`/);
  });
});
