import type { RepoGitStatus } from "../../shared/rpc";

export interface RepoDescription {
  branch: string;
  uncommitted: number;
  unpushed: number;
  /** 落后主干的提交数，null 为不知道。 */
  behindBase: number | null;
  /** 与远端分支的关系，以及其他要留意的情况。 */
  remote: string;
  operations: string | null;
  /** 非 null 时其余字段都为空，不能当作没有改动。 */
  failed: string | null;
}

/** 检查失败的说明，成功时为 null。 */
export const repoProblem = ({ check, checkMessage }: RepoGitStatus): string | null =>
  check === "failed" ? `检查失败：${checkMessage ?? "原因未知"}` : null;

const branchText = ({ branch, headSha = "" }: RepoGitStatus): string => branch ?? `无分支 @ ${headSha.slice(0, 8)}`;

function remoteText({ upstream, ahead = 0, behind = 0, detachedCommits = 0, unpushedCommits = 0 }: RepoGitStatus): string {
  const parts = [
    // 提交可能已推送到别的分支，此时与未推送数不同才需要另写
    ...(ahead > 0 && ahead !== unpushedCommits ? [`领先 ${ahead}`] : []),
    // 没有 upstream 时它相对主干，写在落后主干一列
    ...(upstream === "tracking" && behind > 0 ? [`落后 ${behind}`] : []),
    ...(upstream === "none" ? ["无上游分支"] : []),
    ...(upstream === "gone" ? ["上游分支已删除"] : []),
    ...(detachedCommits > 0 ? [`${detachedCommits} 个提交不属于任何分支`] : []),
  ];
  if (parts.length > 0) return parts.join(" · ");
  return upstream === "tracking" ? "未落后" : "无";
}

export function describeRepo(status: RepoGitStatus): RepoDescription {
  const { dirtyFiles = 0, unpushedCommits = 0, operations = [] } = status;
  const failed = repoProblem(status);
  if (failed !== null) return { branch: "", uncommitted: 0, unpushed: 0, behindBase: null, remote: "", operations: null, failed };
  return {
    branch: branchText(status),
    uncommitted: dirtyFiles,
    unpushed: unpushedCommits,
    behindBase: status.behindBase ?? null,
    remote: remoteText(status),
    operations: operations.length === 0 ? null : `正在进行 ${operations.join("、")}`,
    failed: null,
  };
}
