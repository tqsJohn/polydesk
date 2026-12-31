// 关闭对话框之前要不要先确认：有没有填过、而还没有成功提交的内容。只有勾选确认的对话框不算；正在提交与已提交的由对话框自己排除。
import type { PoolSummary } from "../../shared/rpc";
import { type PoolForm, poolForm } from "./register-form";

/** 勾选会改变顺序，所以只比较内容。 */
const sameNames = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((name) => right.includes(name));

export interface StartTaskForm { branchName: string; repos: readonly string[] }

export const startTaskFilled = (form: StartTaskForm, opened: Pick<StartTaskForm, "repos">): boolean =>
  form.branchName.trim() !== "" || !sameNames(form.repos, opened.repos);

/** branch 没有选过时为 null。 */
export interface OpenBranchForm { branch: string | null; purpose: "develop" | "view" }

export const openBranchFilled = ({ branch, purpose }: OpenBranchForm): boolean => branch !== null || purpose === "view";

/** saved 是打开时或上次保存后的设置；chosen 是选择过的主干，选回原来的不算。 */
export function poolFormFilled(form: PoolForm, saved: PoolSummary | null, chosen: Readonly<Record<string, string>>): boolean {
  const opened = poolForm(saved);
  return (Object.keys(opened) as Array<keyof PoolForm>).some((key) => form[key] !== opened[key])
    || Object.entries(chosen).some(([name, ref]) => saved?.repos.find((repo) => repo.name === name)?.defaultRef !== ref);
}
