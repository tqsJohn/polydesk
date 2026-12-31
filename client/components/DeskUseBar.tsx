import { View } from "react-native";
import type { PoolSummary } from "../../shared/rpc";
import { deskBarView, type DeskStatus } from "../logic/desk-bar";
import type { UiTheme } from "../theme";
import { cardStyle, UiText } from "./controls";

interface DeskUseBarProps { status: DeskStatus; pool: PoolSummary; ui: UiTheme }

/** 书桌的使用情况与 Wiki 状态。没有启用 Evolve、也不是只看不改时不显示。 */
export function DeskUseBar({ status, pool, ui }: DeskUseBarProps) {
  const view = deskBarView(status, pool);
  if (view === null) return null;
  const { useText, wikiText, wikiTone } = view;
  return (
    <View
      testID="polydesk-panel-use"
      style={{ gap: 8, paddingHorizontal: 14, paddingVertical: 12, ...cardStyle(ui) }}
    >
      <UiText ui={ui} level={2}>{useText}</UiText>
      {wikiText === null ? null : <UiText ui={ui} size={13} tone={wikiTone === "text" ? "textMuted" : wikiTone} testID="polydesk-panel-wiki">{wikiText}</UiText>}
    </View>
  );
}
