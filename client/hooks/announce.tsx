import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { Text, View, type ViewStyle } from "react-native";
import { createAnnouncer, spokenText } from "../logic/announcer";

/** Modal 的内容取不到，由 Dialog 带进去。 */
export const AnnouncerContext = createContext(createAnnouncer());

/** 只给读屏的内容。用绝对定位，不占位置，也不增加相邻内容之间的距离；不能用透明度，手机上全透明的读不到。 */
export const HIDDEN: ViewStyle = { position: "absolute", width: 1, height: 1, overflow: "hidden" };

/** 念完之后移除，否则浏览页面时会读到过时的内容。 */
const SHOWN_MS = 10_000;

/** 播报区。必须一直存在，所以放在页面、面板与对话框的最外层。逐条加入，只念新加的。 */
export function LiveRegion() {
  const { attach } = useContext(AnnouncerContext);
  const [lines, setLines] = useState<ReadonlyArray<{ id: number; text: string }>>([]);
  const lastId = useRef(0);
  useEffect(() => attach((text) => {
    const id = (lastId.current += 1);
    setLines((current) => [...current, { id, text }]);
    setTimeout(() => setLines((current) => current.filter((line) => line.id !== id)), SHOWN_MS);
  }), []);
  // 不能加 role="status"：它会把还没有移除的几条整段重念
  return <View aria-live="polite" testID="polydesk-live" style={HIDDEN}>{lines.map(({ id, text }) => <Text key={id} numberOfLines={1}>{text}</Text>)}</View>;
}

/** 页面与工作区面板各用一个。 */
export function AnnouncerProvider({ children }: { children: ReactNode }) {
  const [announcer] = useState(createAnnouncer);
  return (
    <AnnouncerContext.Provider value={announcer}>
      <LiveRegion />
      {children}
    </AnnouncerContext.Provider>
  );
}

/** 其中的内容已经隐藏，useAnnouncement 不念；提交成功的结果用 say，照常念出。 */
export const HiddenContext = createContext(false);

/** 出现与变化时念出，null 为没有要念的。文字要与看得见的一致。 */
export function useAnnouncement(text: string | null): void {
  const { say } = useContext(AnnouncerContext);
  const isHidden = useContext(HiddenContext);
  const cancel = useRef<(() => void) | null>(null);
  const spoken = text === null || isHidden ? null : spokenText(text);
  useEffect(() => {
    cancel.current?.(); // 卸载时不取消：提交成功后对话框会立即关闭，结果仍要念出
    cancel.current = spoken === null ? null : say(spoken);
  }, [spoken]);
}
