import { describe, expect, it } from "vitest";
import type { RepoGitStatus } from "../../shared/rpc";
import { describeRepo } from "./status";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const ok = (fields: Partial<RepoGitStatus> = {}): RepoGitStatus => ({
  repo: "frontend", check: "ok", headSha: HEAD, branch: "main", dirtyFiles: 0, upstream: "tracking", ahead: 0, behind: 0, detachedCommits: 0, unpushedCommits: 0, operations: [], ...fields,
});
const detached = { branch: undefined, upstream: undefined, ahead: undefined };

describe("describeRepo", () => {
  it("没有改动且与远端一致", () => {
    expect(describeRepo(ok())).toEqual({ branch: "main", uncommitted: 0, unpushed: 0, behindBase: null, remote: "未落后", operations: null, failed: null });
  });

  it("不在分支上时写明提交的前 8 位", () => {
    expect(describeRepo(ok(detached)).branch).toBe("无分支 @ 01234567");
  });

  it("给出未提交文件数、未推送提交数与进行中操作", () => {
    expect(describeRepo(ok({ dirtyFiles: 1, ahead: 2, unpushedCommits: 2, operations: ["rebase", "merge"] }))).toMatchObject({
      uncommitted: 1, unpushed: 2, remote: "未落后", operations: "正在进行 rebase、merge",
    });
  });

  it.each<[string, Partial<RepoGitStatus>, string]>([
    ["只落后", { behind: 1 }, "落后 1"],
    ["领先的提交都没有推送时，只在未推送一列中写", { ahead: 2, behind: 3, unpushedCommits: 2 }, "落后 3"],
    ["领先的提交已推送到别的分支", { ahead: 2, unpushedCommits: 0 }, "领先 2"],
    ["没有 upstream，behind 相对基准分支，不写在这里", { upstream: "none", ahead: undefined, behind: 4 }, "无上游分支"],
    ["upstream 已被删除", { upstream: "gone", ahead: undefined }, "上游分支已删除"],
    ["不在分支上，没有可比的远端分支", { ...detached, behind: 1 }, "无"],
    ["detached 提交", { ...detached, behind: 1, detachedCommits: 2, unpushedCommits: 2 }, "2 个提交不属于任何分支"],
  ])("与远端相比：%s", (_title, fields, expected) => {
    expect(describeRepo(ok(fields)).remote).toBe(expected);
  });

  it("落后基准分支与远端分别给出，不知道时为 null", () => {
    expect(describeRepo(ok({ behindBase: 409 }))).toMatchObject({ behindBase: 409, remote: "未落后" });
    expect(describeRepo(ok({ ...detached, behind: 0, behindBase: 0 }))).toMatchObject({ behindBase: 0, remote: "无" });
    expect(describeRepo(ok({ ...detached, behind: 0 }))).toMatchObject({ behindBase: null, remote: "无" });
  });

  it("检查失败时只有原因，其余为空", () => {
    const failed = { branch: "", uncommitted: 0, unpushed: 0, behindBase: null, remote: "", operations: null };
    expect(describeRepo({ repo: "frontend", check: "failed", checkMessage: "git status 超时" })).toEqual({ ...failed, failed: "检查失败：git status 超时" });
    expect(describeRepo({ repo: "frontend", check: "failed" })).toEqual({ ...failed, failed: "检查失败：原因未知" });
  });
});
