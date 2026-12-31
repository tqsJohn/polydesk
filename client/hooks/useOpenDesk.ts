import { useRpc, useWorkspaces } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { type DeskSummary, registerWorkspacesRpc } from "../../shared/rpc";
import { blockedText, errorText } from "../logic/messages";
import { useHostNavigation } from "./host";

/** 跳转到书桌的 Workspace；还没有注册或已被归档时先注册。不得在 Modal 的内容中调用，见 useHostNavigation。 */
export function useOpenDesk(): (desk: DeskSummary, poolId: string) => Promise<void> {
  const navigation = useHostNavigation();
  const workspaces = useWorkspaces();
  const registerWorkspaces = useRpc(registerWorkspacesRpc);
  const toast = useToast();

  return async (desk, poolId) => {
    if (!navigation) {
      toast.error("当前 App 版本不支持自动跳转，请从侧栏打开该工作区");
      return;
    }
    const known = workspaces.find(({ id }) => id === desk.paseoWorkspaceId);
    if (known) {
      navigation.openWorkspace({ workspaceId: known.id });
      return;
    }
    try {
      const { blockedReason, results } = await registerWorkspaces({ poolId });
      const result = results.find((item) => item.desk === desk.name);
      if (result?.workspaceId) navigation.openWorkspace({ workspaceId: result.workspaceId });
      else toast.error(result?.message ?? (blockedReason ? blockedText(blockedReason) : `Paseo 中没有工作区 ${desk.name}`));
    } catch (error) {
      toast.error(errorText(error));
    }
  };
}
