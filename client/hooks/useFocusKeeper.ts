import { useEffect, useRef } from "react";
import { Platform } from "react-native";
import { type FocusPath, focusPath, type WebNode, watchLostFocus } from "../web";

interface FocusTarget { currentTarget: unknown; target: unknown }

/** 其中获得焦点的元素被移除后，把焦点放到 landing 给出的元素上。返回的属性展开到容器上，几个容器可以共用。只用于 Web 端。 */
export function useFocusKeeper(landing: (path: FocusPath) => WebNode | null): { onFocus?(event: FocusTarget): void } {
  const last = useRef<FocusPath>([]);
  useEffect(() => (Platform.OS === "web" ? watchLostFocus(() => last.current, landing) : undefined), []);
  if (Platform.OS !== "web") return {};
  return {
    onFocus({ currentTarget, target }) {
      last.current = focusPath(currentTarget as WebNode, target as WebNode) ?? last.current;
    },
  };
}
