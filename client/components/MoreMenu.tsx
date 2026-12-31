import { type ElementRef, useEffect, useRef, useState } from "react";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Modal, Platform, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import type { UiTheme } from "../theme";
import { isFocusVisible, type WebNode } from "../web";
import { cardStyle, IconButton, Label, onKeys, type PressState, useArrows } from "./controls";

export interface MenuItem { key: string; label: string; icon: string; testID: string; danger?: boolean; onPress(): void }

/** 菜单贴着按钮的右边线，下方放不下时向上展开。数值是到窗口边缘的距离。 */
type Placement = { right: number } & ({ top: number } | { bottom: number });

const GAP = 4;
const PADDING = 4;

interface MoreMenuProps {
  ui: UiTheme;
  /** 无障碍名称，要写明是谁的操作。 */
  label: string;
  testID: string;
  items: readonly MenuItem[];
}

/** 收着次要操作的「⋯」按钮。用独立的 Modal 显示，不会被滚动区域或后面的卡片遮住；Esc 由它处理，打开与关闭时的焦点也是。 */
export function MoreMenu({ ui, label, testID, items }: MoreMenuProps) {
  const anchor = useRef<ElementRef<typeof View>>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const screen = useWindowDimensions();
  const itemHeight = Math.max(ui.controlHeight, 34);
  const itemAt = useArrows(items, "y");
  const [ringed, setRinged] = useState<string | null>(null); // 要标出焦点的一项：宿主的焦点环不包括 menuitem 角色
  const chosen = useRef<(() => void) | null>(null);
  // 菜单关闭、焦点回到「⋯」之后再执行：对话框关闭时会把焦点还给打开它时所在的元素，而菜单项那时已经不在
  useEffect(() => {
    if (placement !== null) return;
    const action = chosen.current;
    chosen.current = null;
    action?.();
  }, [placement]);

  function open(): void {
    anchor.current?.measureInWindow((x, y, width, height) => {
      const right = Math.max(GAP, screen.width - x - width);
      const below = y + height + GAP;
      const fits = below + items.length * itemHeight + PADDING * 4 <= screen.height;
      setPlacement(fits ? { right, top: below } : { right, bottom: screen.height - y + GAP });
    });
  }
  const close = (): void => setPlacement(null);

  if (items.length === 0) return null;
  return (
    <View ref={anchor} collapsable={false}>
      <IconButton ui={ui} icon="Ellipsis" label={label} testID={testID} onPress={open} menuOpen={placement !== null} />
      {placement === null ? null : (
        <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={close}>
          {/* 不用 Pressable：它能获得焦点，打开时会抢在第一项之前 */}
          <View testID={`${testID}-backdrop`} onStartShouldSetResponder={() => true} onResponderRelease={close} style={StyleSheet.absoluteFill} />
          <View
            testID={`${testID}-menu`}
            accessibilityRole="menu"
            accessibilityLabel={label}
            style={{ ...cardStyle(ui), boxShadow: ui.menuShadow, position: "absolute", ...placement, minWidth: 148, padding: PADDING }}
          >
            {items.map(({ key, label: text, icon, testID: itemTestID, danger = false, onPress }, index) => {
              const { ref, keys } = itemAt(index);
              const choose = (): void => {
                chosen.current = onPress;
                close();
              };
              return (
                <Pressable
                  key={key}
                  ref={ref}
                  testID={itemTestID}
                  accessibilityRole="menuitem"
                  onPress={choose}
                  onFocus={({ target }) => setRinged(Platform.OS === "web" && isFocusVisible(target as unknown as WebNode) ? key : null)}
                  {...onKeys({ ...keys, " ": choose, Tab: close })}
                  style={({ pressed, hovered = false }: PressState) => ({
                    flexDirection: "row", alignItems: "center", gap: 8, minHeight: itemHeight, paddingHorizontal: 10, borderRadius: 5,
                    backgroundColor: hovered || pressed ? ui.chip : "transparent",
                    boxShadow: ringed === key ? `inset 0 0 0 2px ${ui.link}` : undefined,
                  })}
                >
                  <Icon name={icon} size={16} color={danger ? ui.tones.danger.mark : ui.textMuted} />
                  <Label ui={ui}>{text}</Label>
                </Pressable>
              );
            })}
          </View>
        </Modal>
      )}
    </View>
  );
}
