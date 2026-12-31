import type { RpcInput } from "@getpaseo/plugin";
import type { JobSnapshot, JobStep, startTaskRpc } from "../../shared/rpc";
import { branchNameError } from "./branch-name";
import type { Hint } from "./messages";

type StartTaskInput = RpcInput<typeof startTaskRpc>;

// ---- 请求 ----

export interface Submission { branchName: string; repos: readonly string[] }

export const toStartTaskRequest = (workspaceDir: string, { branchName, repos }: Submission, confirmStaleBase?: true): StartTaskInput =>
  ({ workspaceDir, mode: "new", branchName, repos: [...repos], confirmStaleBase });

/** 重试时沿用上一次提交的内容，不取表单中后来的改动。 */
export const retryText = ({ branchName, repos }: Submission): string => `将使用上次填写的分支名 ${branchName} 与仓库 ${repos.join("、")}`;

/** 提交前就能发现的问题。 */
export function startTaskProblem({ branchName, repos }: Submission): Hint | null {
  const name = branchName.trim();
  if (name === "") return { action: "填写", what: "新分支名" };
  const nameError = branchNameError(name);
  if (nameError !== null) return nameError;
  return repos.length === 0 ? { action: "勾选", what: "仓库" } : null;
}

// ---- 结果 ----

/** 汇总一次新建分支的结果；failed 与 done 的每项为「<子仓>：<说明>」，整张书桌的结果只有说明。 */
export function startTaskOutcome({ steps, needsConfirm = [] }: JobSnapshot): { needsStaleConfirm: boolean; failed: string[]; done: string[] } {
  const lines = (status: JobStep["status"]): string[] =>
    steps.filter((step) => step.status === status).map(({ repo, message }) => [repo, message].filter((part) => part !== undefined).join("："));
  return { needsStaleConfirm: needsConfirm.includes("stale_base"), failed: lines("failed"), done: lines("done") };
}

/** 有仓库因为同名分支没有开始：远端的要取得更新之后才知道。 */
export const isNameTaken = ({ steps }: JobSnapshot): boolean => steps.some(({ blockedReason }) => blockedReason === "branch_exists");

/** 没有成功时下一步怎么做。 */
export const failedHint = (snapshot: JobSnapshot): string =>
  isNameTaken(snapshot) ? "请换一个分支名，然后重试" : "可以使用同一分支名重试，已完成的仓库不受影响";
