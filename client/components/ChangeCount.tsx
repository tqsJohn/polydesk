import { View } from "react-native";
import type { UiTheme } from "../theme";
import { UiText } from "./controls";

export const FILES = "个文件";
export const COMMITS = "个提交";

interface ChangeCountProps {
  ui: UiTheme;
  count: number | undefined;
  unit: string;
  /** 数量为 0 或不知道时显示的文字。 */
  none?: string;
  size?: number;
}

/** 数量加粗，没有时用灰字：一列之中要一眼看出哪几行有内容。 */
export function ChangeCount({ ui, count = 0, unit, none = "无", size = 13 }: ChangeCountProps) {
  if (count === 0) return <UiText ui={ui} size={size} tone="textMuted">{none}</UiText>;
  return <UiText ui={ui} size={size}><UiText ui={ui} size={size} bold>{count}</UiText>{` ${unit}`}</UiText>;
}

interface ChangePairsProps { ui: UiTheme; uncommitted: number | undefined; unpushed: number | undefined; none?: string; /** 在表格的一行中，每一对是一格。 */ inTable?: boolean }

/** 放不下两列时写在同一行中。 */
export function ChangePairs({ ui, uncommitted, unpushed, none, inTable = false }: ChangePairsProps) {
  const pairs = [
    { label: "未提交", count: uncommitted, unit: FILES },
    { label: "未推送", count: unpushed, unit: COMMITS },
  ];
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 20, rowGap: 2 }}>
      {pairs.map(({ label, count, unit }) => (
        <View key={label} role={inTable ? "cell" : undefined} style={{ flexDirection: "row", gap: 6 }}>
          <UiText ui={ui} size={13} tone="textMuted">{label}</UiText>
          <ChangeCount ui={ui} count={count} unit={unit} none={none} />
        </View>
      ))}
    </View>
  );
}
