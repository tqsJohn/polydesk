import { describe, expect, it } from "vitest";
import type { DeskSummary } from "../../shared/rpc";
import { repairPlan } from "./repair";

type States = NonNullable<DeskSummary["repoStates"]>;

const REPOS = [
  { name: "backend", defaultRef: "refs/remotes/origin/master" },
  { name: "frontend", defaultRef: "refs/remotes/origin/main" },
  { name: "middleware", defaultRef: "refs/heads/dev" },
];
const plan = (repoStates: States | undefined, health: DeskSummary["health"] = "incomplete") => repairPlan({ health, repoStates }, REPOS);
const texts = ({ rows }: ReturnType<typeof repairPlan>): string[] => rows.map(({ items, fate, detail }) => [...items, fate, detail].filter(Boolean).join("｜"));

describe("repairPlan", () => {
  it("补全：缺的仓库写明从哪个基准分支创建，排在已有的之前", () => {
    const result = plan([{ repo: "backend", state: "ready" }, { repo: "frontend", state: "ready" }, { repo: "middleware", state: "missing" }]);
    expect(result).toMatchObject({ verb: "补全", notes: "", blocked: [] });
    expect(texts(result)).toEqual(["middleware｜从 dev 创建", "backend｜已有，不受影响", "frontend｜已有，不受影响"]);
  });

  it("重新创建：说明原来的提交在哪里，不暗示能找回未提交的内容", () => {
    const result = plan([{ repo: "backend", state: "lost" }, { repo: "frontend", state: "ready" }], "dir_missing");
    expect(result).toMatchObject({ verb: "重新创建", blocked: [] });
    expect(texts(result)).toEqual(["backend｜从 origin/master 创建", "frontend｜已有，不受影响"]);
    expect(result.notes).toBe(
      "目录缺失的仓库：原分支及其中的提交仍在本机，原来所在的提交会存入可恢复的提交。没有建分支、之后又切走的提交，以及未提交的内容，无法找回。",
    );
  });

  it("创建中断的写明残留目录的去向", () => {
    expect(texts(plan([{ repo: "frontend", state: "interrupted" }]))).toEqual([
      "frontend｜从 origin/main 创建｜上次创建中断；如有残留目录，会移到待清理目录",
    ]);
  });

  it("不能自动处理与检查失败的排在最前并写明原因，列入 blocked", () => {
    const result = plan([
      { repo: "backend", state: "missing" },
      { repo: "frontend", state: "unsupported", message: "worktree 已被锁定" },
      { repo: "middleware", state: "check_failed", message: "git worktree 超时" },
    ]);
    expect(texts(result)).toEqual(["frontend｜需要手动处理｜worktree 已被锁定", "middleware｜检查失败｜git worktree 超时", "backend｜从 origin/master 创建"]);
    expect(result.blocked).toEqual(["frontend", "middleware"]);
  });

  it("仓库都已创建时说明只剩后面的步骤；没有逐仓状态时不下结论", () => {
    expect(plan([{ repo: "backend", state: "ready" }]).notes).toBe("仓库都已创建，只需完成剩下的步骤。");
    expect(plan(undefined)).toEqual({ verb: "补全", rows: [], notes: "", blocked: [] });
  });
});
