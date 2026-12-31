import { describe, expect, it } from "vitest";
import type { RepoGitStatus } from "../../shared/rpc";
import { deskBarView, panelNextStep } from "./desk-bar";

const repos = [{ name: "frontend", defaultRef: "refs/remotes/origin/main" }, { name: "backend", defaultRef: "refs/remotes/origin/main" }];
const clean: RepoGitStatus = { repo: "frontend", check: "ok", dirtyFiles: 0, unpushedCommits: 0 };
const idle = { health: "ok" as const, repos: [clean] };

describe("deskBarView", () => {
  it.each([undefined, "none", "maestro"] as const)("没有查看别人的分支，引擎为 %s 时不显示", (knowledgeEngine) => {
    expect(deskBarView(idle, { knowledgeEngine, repos })).toBeNull();
  });

  it("启用 Evolve 时显示；没有读到 Wiki 状态时没有这一行", () => {
    expect(deskBarView(idle, { knowledgeEngine: "evolve", repos })).toEqual({ useText: "空闲", wikiText: null, wikiTone: "text" });
  });

  it("只有书桌正常且没有本机改动才写空闲；检查失败或书桌不正常时不下结论", () => {
    const textOf = (health: "ok" | "incomplete" | "busy", fields: Partial<RepoGitStatus>) =>
      deskBarView({ health, repos: [{ ...clean, ...fields }] }, { knowledgeEngine: "evolve", repos })?.useText;
    expect([textOf("ok", {}), textOf("ok", { dirtyFiles: 1 }), textOf("ok", { branch: "feat/a" })]).toEqual(["空闲", "使用中", "使用中"]);
    expect([textOf("ok", { check: "failed" }), textOf("incomplete", {}), textOf("busy", { dirtyFiles: 1 })]).toEqual(Array(3).fill("暂时无法确认"));
  });

  it("只看不改时写明正在查看哪个分支，没有启用 Evolve 也显示", () => {
    const viewing = { ...idle, viewing: "feat/b" };
    expect(deskBarView(viewing, { repos })).toEqual({ useText: "正在查看 feat/b", wikiText: null, wikiTone: "text" });
    expect(deskBarView({ ...viewing, health: "busy" }, { knowledgeEngine: "evolve", repos })?.useText).toBe("正在查看 feat/b");
  });

  it("写明 Wiki 是否与主工作区一致；不一致时原样显示服务端给出的原因与做法", () => {
    const wikiOf = (wikiStatus: { synced: boolean; detail?: string }) => deskBarView({ ...idle, wikiStatus }, { knowledgeEngine: "evolve", repos });
    expect(wikiOf({ synced: true })).toMatchObject({ wikiText: "Wiki 与主工作区一致", wikiTone: "text" });
    expect(wikiOf({ synced: false, detail: "主工作区的 Wiki 已更新，请点「同步 Wiki」" })).toMatchObject({ wikiText: "主工作区的 Wiki 已更新，请点「同步 Wiki」", wikiTone: "warning" });
    expect(wikiOf({ synced: false })).toMatchObject({ wikiText: "Wiki 与主工作区不一致，原因未知", wikiTone: "warning" });
  });
});

describe("panelNextStep", () => {
  const nextOf = (fields: Partial<RepoGitStatus>, status: { health?: "ok" | "busy"; viewing?: string } = {}) =>
    panelNextStep({ health: "ok", repos: [clean, { ...clean, repo: "backend", ...fields }], ...status }, repos);

  it.each<[string, Partial<RepoGitStatus>, string | null]>([
    ["没有本机改动", {}, "start"],
    ["停在基准分支上", { branch: "main", upstream: "tracking" }, "start"],
    ["有未提交的文件", { dirtyFiles: 1 }, null],
    ["有未推送的提交", { unpushedCommits: 2 }, null],
    ["有进行中的操作", { operations: ["rebase"] }, null],
    ["检查失败，不知道有没有", { check: "failed", dirtyFiles: undefined, unpushedCommits: undefined }, null],
    ["在别的分支上，都已推送", { branch: "feat/a", upstream: "tracking" }, null],
  ])("只在空闲时突出新建分支：%s", (_title, fields, expected) => {
    expect(nextOf(fields)).toBe(expected);
  });

  it("工作区正在执行其他操作、正在查看别人的分支时不突出", () => {
    expect(nextOf({}, { health: "busy" })).toBeNull();
    expect(nextOf({}, { viewing: "feat/b" })).toBeNull();
  });
});
