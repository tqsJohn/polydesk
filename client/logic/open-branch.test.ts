import { describe, expect, it } from "vitest";
import type { BranchRepo, OpenBranchRepo } from "../../shared/rpc";
import {
  branchRows, filterRows, listText, localOnlyRepos, openBranchProblem, repoResultText, reposWithBranch, retryText, toOpenBranchRequest,
} from "./open-branch";

const NOW = new Date("2026-12-28T12:00:00.000Z");
const branch = (name: string, committedAt: string, fields: object = {}): BranchRepo["branches"][number] => ({ name, committedAt, ...fields });
const REPOS: BranchRepo[] = [
  { repo: "backend", remote: "origin", branches: [branch("feat/a", "2026-12-28T10:00:00.000Z"), branch("fix/b", "2026-12-20T10:00:00.000Z", { occupiedByDesk: "work6", occupiedPath: "/x/work6/backend" })] },
  { repo: "frontend", remote: "origin", branches: [branch("feat/a", "2026-12-26T12:00:00.000Z"), branch("fix/b", "2026-12-28T11:59:40.000Z")] },
  { repo: "docs", branches: [branch("fix/b", "2026-12-01T10:00:00.000Z"), branch("ext", "2026-12-01T10:00:00.000Z", { occupiedPath: "/elsewhere" })] },
];

describe("branchRows", () => {
  it("同名分支合为一行，取最近的提交时间，写明在哪些仓库；已在别处打开的不能继续开发", () => {
    expect(branchRows(REPOS, "develop", NOW)).toEqual([
      { name: "fix/b", detail: "已在 work6 打开，不能在两个工作区同时开发", disabled: true },
      { name: "feat/a", detail: "backend、frontend · 2 小时前", disabled: false },
      { name: "ext", detail: "已在 /elsewhere 打开，不能在两个工作区同时开发", disabled: true },
    ]);
  });

  it("只看不改时都可以选", () => {
    expect(branchRows(REPOS, "view", NOW).map(({ detail, disabled }) => [detail, disabled])).toEqual([
      ["全部 3 个仓库 · 刚刚", false], ["backend、frontend · 2 小时前", false], ["docs · 27 天前", false],
    ]);
    expect(branchRows(REPOS.slice(1, 2), "view", NOW)[0].detail).toBe("frontend · 刚刚");
  });
});

describe("filterRows 与 listText", () => {
  const rows = Array.from({ length: 11 }, (_, index) => ({ name: `feat/${index}`, detail: "", disabled: false }));
  const text = (filter: string, selected: string | null = null, total = rows): string => listText(filterRows(total, filter, selected), total.length, "2026-12-28T11:57:00.000Z", NOW);

  it("最多列 8 行，写出还有几个；不区分大小写", () => {
    expect(filterRows(rows, "", null)).toMatchObject({ matched: 11, hidden: 3 });
    expect(filterRows(rows, "", null).shown).toHaveLength(8);
    expect(filterRows(rows, " FEAT/1", null).shown.map(({ name }) => name)).toEqual(["feat/1", "feat/10"]);
    expect(text("")).toBe("还有 3 个，输入名称筛选。上次获取远端更新：3 分钟前");
    expect(text("feat/1")).toBe("上次获取远端更新：3 分钟前");
  });

  it("已选的总是列出，不重复计数", () => {
    expect(filterRows(rows, "", "feat/9")).toMatchObject({ hidden: 2 });
    expect(filterRows(rows, "", "feat/9").shown[0].name).toBe("feat/9");
    expect(filterRows(rows, "feat/1", "feat/9").shown.map(({ name }) => name)).toEqual(["feat/9", "feat/1", "feat/10"]);
    expect(filterRows(rows, "", "feat/2")).toMatchObject({ hidden: 3 });
    expect(filterRows(rows, "", "gone").shown).toHaveLength(8);
  });

  it("没有分支、筛选后没有结果、从未获取过", () => {
    // 已选的仍然列出，说明只按名称相符的行来写
    expect(filterRows(rows, "nope", "feat/9")).toMatchObject({ shown: [{ name: "feat/9" }], matched: 0, hidden: 0 });
    expect(text("nope", "feat/9")).toMatch(/^没有名称相符的分支。/);
    expect(text("nope")).toMatch(/^没有名称相符的分支。刚推送的分支要先获取远端更新/);
    expect(text("", null, [])).toMatch(/^没有可以打开的分支。/);
    expect(listText(filterRows(rows, "9", null), 11, undefined, NOW)).toBe("上次获取远端更新：未知");
  });

  it("只列出本地分支的仓库；读取失败的不算", () => {
    expect(localOnlyRepos([...REPOS, { repo: "bad", checkMessage: "超时", branches: [] }])).toEqual(["docs"]);
  });
});

describe("repoResultText", () => {
  const text = (fields: Partial<OpenBranchRepo>): string => repoResultText({ repo: "backend", action: "switch", hasBranch: true, ref: "feat/a", ...fields }, "feat/a", "dev");
  it.each<[Partial<OpenBranchRepo>, string]>([
    [{ action: "create", behindBase: 12 }, "切到该分支，落后 dev 12"],
    [{ action: "view", ref: "origin/feat/a", behindBase: 0 }, "查看 origin/feat/a 的最新提交，未落后 dev"],
    [{ action: "switch", ahead: 2, behind: 0 }, "切到该分支"],
    [{ action: "switch", ahead: 1, behind: 2, behindBase: 3 }, "本地多 1 个、远端多 2 个提交，不会合并"],
    [{ action: "forward", ahead: 0, behind: 3, behindBase: 0 }, "本地落后，先更新 3 个提交再切换"],
    [{ action: "stay", ahead: 0, behind: 2 }, "已在该分支上，落后远端 2 个提交，请自行合入"],
    [{ action: "stay", ahead: 1, behind: 2 }, "已在该分支上，本地多 1 个、远端多 2 个提交，不会合并"],
    [{ action: "stay" }, "已在该分支上"],
    [{ action: "base", hasBranch: false }, "没有此分支，停在 dev 最新"],
    [{ action: "stay", hasBranch: false }, "没有此分支，停在 dev 最新"],
  ])("%j", (fields, expected) => {
    expect(text(fields)).toBe(expected);
  });

  it("所选的分支就是该仓的基准分支", () => {
    expect(repoResultText({ repo: "backend", action: "base", hasBranch: false, ref: "origin/dev" }, "dev", "dev")).toBe("dev 是基准分支，停在最新");
  });
});

describe("提交", () => {
  it("带上用户确认过的仓库与离线确认", () => {
    const submission = { branchName: "feat/a", expectedRepos: ["backend"] };
    expect(toOpenBranchRequest("/d", { ...submission, purpose: "develop" })).toEqual({ workspaceDir: "/d", branchName: "feat/a", purpose: "develop", expectedRepos: ["backend"] });
    expect(toOpenBranchRequest("/d", { ...submission, purpose: "view" }, true)).toEqual({ workspaceDir: "/d", branchName: "feat/a", purpose: "view", expectedRepos: ["backend"], confirmStaleBase: true });
    const result = { action: "base", ref: "origin/dev" } as const;
    expect(reposWithBranch([{ repo: "a", hasBranch: true, ...result }, { repo: "b", hasBranch: false, ...result }])).toEqual(["a"]);
  });

  it("重试的说明只写上一次提交的内容", () => {
    const submission = { branchName: "feat/a", expectedRepos: [] };
    const end = "，各仓库都以本机的记录为准";
    expect(retryText({ ...submission, purpose: "develop" })).toBe(`将按上次的选择继续开发 feat/a${end}`);
    expect(retryText({ ...submission, purpose: "view" })).toBe(`将按上次的选择查看 feat/a${end}`);
  });

  it("没有选分支、没有检查完、有原因不能打开时不能提交", () => {
    const problem = (fields: object) => openBranchProblem({ branch: "feat/a", check: "ready", ...fields });
    expect(problem({})).toBeNull();
    expect(problem({ branch: null, check: "waiting" })).toEqual({ action: "选择", what: "分支" });
    expect(problem({ check: "waiting" })).toBe("正在检查各仓库");
    expect(problem({ check: "refused" })).toBe("现在不能打开，原因见「各仓库」");
  });
});
