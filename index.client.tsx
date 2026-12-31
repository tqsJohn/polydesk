import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { startHeaderButtons } from "./client/header-buttons";
import { withHost } from "./client/hooks/host";
import { PolyGitPanel } from "./client/panels/PolyGitPanel";
import { PolyDeskScreen } from "./client/screens/PolyDeskScreen";

const SCREEN_ID = "polydesk";

function PolyDeskSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="LayoutGrid"
      label="PolyDesk"
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}

/** 必须同步返回清理函数，否则宿主拒绝加载。 */
export default function contribute(client: PluginClientContext): PluginCleanup {
  const cleanups = [
    client.addScreen({ id: SCREEN_ID, title: "PolyDesk", Component: withHost(PolyDeskScreen) }),
    client.addSidebarHeaderItem({ id: "polydesk", title: "PolyDesk", Component: PolyDeskSidebarItem }),
    client.addWorkspacePanel({
      id: "polydesk-git",
      title: "多仓 Git",
      icon: "GitBranch",
      locations: ["workspace", "explorer"],
      Component: withHost(PolyGitPanel),
    }),
    startHeaderButtons(client),
  ];
  return () => cleanups.forEach((cleanup) => cleanup());
}
