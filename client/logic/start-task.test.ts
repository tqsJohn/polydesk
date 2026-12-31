import { describe, expect, it } from "vitest";
import { type JobSnapshot, startTaskRpc } from "../../shared/rpc";
import { failedHint, isNameTaken, retryText, startTaskOutcome, startTaskProblem, toStartTaskRequest } from "./start-task";

describe("startTaskProblem", () => {
  it.each<[string, string, string[], ReturnType<typeof startTaskProblem>]>([
    ["分支名为空", "", ["frontend"], { action: "填写", what: "新分支名" }],
    ["分支名只有空白", "  ", ["frontend"], { action: "填写", what: "新分支名" }],
    ["分支名不合法", " feat/a b ", ["frontend"], "分支名不能包含空格"],
    ["前后的空格不算不合法", " feat/a ", ["frontend"], null],
    ["几处都有问题时先写分支名", "a..b", [], "分支名不能包含 .."],
    ["没有勾选仓库", "feat/a", [], { action: "勾选", what: "仓库" }],
    ["可以提交", "feat/a", ["frontend"], null],
  ])("%s", (_title, branchName, repos, expected) => {
    expect(startTaskProblem({ branchName, repos })).toEqual(expected);
  });
});

describe("startTaskOutcome", () => {
  const snapshot = (fields: Partial<JobSnapshot>): JobSnapshot => ({ jobId: "job", kind: "start-task", status: "failed", steps: [], ...fields });

  it("分别列出完成与失败的子仓，不含已跳过的", () => {
    expect(startTaskOutcome(snapshot({
      steps: [
        { desk: "work2", repo: "backend", status: "done", message: "已新建分支 feat/a，起点 01234567" },
        { desk: "work2", repo: "frontend", status: "failed", message: "git switch 失败" },
        { desk: "work2", repo: "middleware", status: "skipped" },
      ],
    }))).toEqual({
      needsStaleConfirm: false,
      failed: ["frontend：git switch 失败"],
      done: ["backend：已新建分支 feat/a，起点 01234567"],
    });
  });

  it("只有 stale_base 需要确认；整张书桌的结果没有子仓名", () => {
    expect(startTaskOutcome(snapshot({
      needsConfirm: ["stale_base"],
      steps: [{ desk: "work2", repo: "backend", status: "failed" }, { desk: "work2", status: "done", message: "可能过时" }],
    }))).toEqual({ needsStaleConfirm: true, failed: ["backend"], done: ["可能过时"] });
    expect(startTaskOutcome(snapshot({ needsConfirm: ["unpushed"] })).needsStaleConfirm).toBe(false);
  });
});

describe("failedHint", () => {
  const failed = (...reasons: Array<JobSnapshot["blockedReason"]>): JobSnapshot => ({
    jobId: "job", kind: "start-task", status: "failed", blockedReason: reasons[0], steps: reasons.map((blockedReason, index) => ({ desk: "work2", repo: `repo${index}`, status: "failed", blockedReason })),
  });

  it("有仓库已有同名分支时请用户换名，不论它是不是第一个原因", () => {
    for (const snapshot of [failed("branch_exists"), failed("dirty", "branch_exists")]) {
      expect(isNameTaken(snapshot)).toBe(true);
      expect(failedHint(snapshot)).toBe("请换一个分支名，然后重试");
    }
  });

  it("其他原因可以用同一分支名重试", () => {
    for (const snapshot of [failed("dirty"), failed(undefined)]) {
      expect(isNameTaken(snapshot)).toBe(false);
      expect(failedHint(snapshot)).toContain("可以使用同一分支名重试");
    }
  });
});

describe("请求与重试", () => {
  it("请求只带分支名、仓库与 confirmStaleBase", () => {
    const base = { workspaceDir: "/pool/work2", mode: "new", branchName: "feat/a", repos: ["frontend"] };
    const request = (confirm?: true) => toStartTaskRequest("/pool/work2", { branchName: "feat/a", repos: ["frontend"] }, confirm);
    expect(request()).toStrictEqual({ ...base, confirmStaleBase: undefined });
    expect(request(true)).toStrictEqual({ ...base, confirmStaleBase: true });
    expect(startTaskRpc.input.parse(request(true))).toEqual({ ...base, confirmStaleBase: true });
  });

  it("重试说明写明沿用的分支名与仓库", () => {
    expect(retryText({ branchName: "feat/a", repos: ["backend", "frontend"] })).toBe("将使用上次填写的分支名 feat/a 与仓库 backend、frontend");
  });
});
