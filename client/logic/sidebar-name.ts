import type { JobSnapshot } from "../../shared/rpc";
import { errorText } from "./messages";

/** 重置成功后要改回的侧栏名称，随 job 保存。name 是工作区名称，如 work2。 */
export interface SidebarRename { workspaceId: string; name: string }

/**
 * 与工作区名称不同的侧栏名称。相同，或工作区不在 Paseo 中时为 null。
 * 列表传 Paseo 的 name，即侧栏显示的；重置传 title，只有用户改过才有值，否则 name 是目录名或分支名。
 */
export const changedSidebarName = (sidebarName: string | null, deskName: string): string | null => (sidebarName === deskName ? null : sidebarName);

/**
 * 只在重置成功之后执行。不抛错，返回要给用户看的失败说明：仓库已经重置，不能因此显示为失败。
 * 传工作区名称而不是 null：项目目录在某个 Git 仓库之内时，null 会让侧栏显示分支名。
 */
export async function restoreSidebarName(
  rename: SidebarRename | undefined,
  { status }: JobSnapshot,
  setTitle: (workspaceId: string, title: string) => Promise<unknown>,
): Promise<string | undefined> {
  if (rename === undefined || status !== "succeeded") return undefined;
  try {
    await setTitle(rename.workspaceId, rename.name);
    return undefined;
  } catch (failure) {
    return `侧栏名称没有改回 ${rename.name}：${errorText(failure)}。可以在侧栏右键改名`;
  }
}
