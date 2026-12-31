import { View } from "react-native";
import type { PoolSummary } from "../../shared/rpc";
import { deskBarView, type DeskStatus } from "../logic/desk-bar";
import type { UiTheme } from "../theme";
import { cardStyle, UiText } from "./controls";

interface DeskUseBarProps { status: DeskStatus; pool: PoolSummary; ui: UiTheme }

/** 书桌的使用情况与知识链接状态。没有开启 Maestro、也不是只看不改时不显示。 */
export function DeskUseBar({ status, pool, ui }: DeskUseBarProps) {
  const view = deskBarView(status, pool);
  if (view === null) return null;
  const { useText, knowledgeText, knowledgeTone } = view;
  return (
    <View
      testID="polydesk-panel-use"
      style={{ gap: 8, paddingHorizontal: 14, paddingVertical: 12, ...cardStyle(ui) }}
    >
      <UiText ui={ui} level={2}>{useText}</UiText>
      {knowledgeText === null ? null : <UiText ui={ui} size={13} tone={knowledgeTone === "text" ? "textMuted" : knowledgeTone} testID="polydesk-panel-knowledge">{knowledgeText}</UiText>}
    </View>
  );
}
