import { type ComponentType, createContext, useContext } from "react";
import { type PluginHostNavigationActions, type PluginHostProps, useHosts } from "@getpaseo/plugin/client";
import { AnnouncerProvider } from "./announce";

const NavigationContext = createContext<PluginHostNavigationActions | undefined>(undefined);
/** 界面所属的 host。Modal 的内容取不到，由 Dialog 带进去。 */
export const HostIdContext = createContext<string | undefined>(undefined);

/** 旧版 App 不提供 navigation，此时为 undefined。Modal 的内容不在这个 context 中，须在 Modal 之外读取再传入。 */
export const useHostNavigation = (): PluginHostNavigationActions | undefined => useContext(NavigationContext);

/** 与 daemon 的连接是否正常；不知道属于哪个 host 时视为正常。断线期间订阅的状态不变，只能从这里得知。 */
export function useHostOnline(): boolean {
  const hostId = useContext(HostIdContext);
  const host = useHosts().find(({ serverId }) => serverId === hostId);
  return host === undefined || host.status === "online";
}

type HostComponentProps = Pick<PluginHostProps, "host"> & { readonly navigation?: PluginHostNavigationActions };

export function withHost<P extends HostComponentProps>(Component: ComponentType<P>): ComponentType<P> {
  return function HostComponent(props: P) {
    return (
      <HostIdContext.Provider value={props.host.id}>
        <NavigationContext.Provider value={props.navigation}>
          <AnnouncerProvider>
            <Component {...props} />
          </AnnouncerProvider>
        </NavigationContext.Provider>
      </HostIdContext.Provider>
    );
  };
}
