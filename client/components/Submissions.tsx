import type { ReactNode } from "react";
import { View } from "react-native";
import { HiddenContext, useAnnouncement } from "../hooks/announce";
import { SubmissionContext, type SubmissionList } from "../hooks/submissions";
import { notices, type UnfinishedNotice, unfinishedSpeech, unfinishedTitle } from "../logic/submissions";
import type { UiTheme } from "../theme";
import { Button, Notice, UiText } from "./controls";

interface DialogLayerProps<D> {
  submissions: SubmissionList<D>;
  render(dialog: D, shell: { open: boolean; onClose(): void }): ReactNode;
}

/** 全部对话框。已经关闭、请求还没有返回或没有完成的也渲染，只是不显示：其中填写的内容都在各自的 state 里。 */
export const DialogLayer = <D,>({ submissions: { list, close, placeOf }, render }: DialogLayerProps<D>): ReactNode =>
  list.map(({ id, dialog, open }) => (dialog === null ? null : (
    <SubmissionContext.Provider key={id} value={placeOf(id)}>
      <HiddenContext.Provider value={!open}>{render(dialog, { open, onClose: () => close(id) })}</HiddenContext.Provider>
    </SubmissionContext.Provider>
  )));

interface UnfinishedNoticesProps<D> { ui: UiTheme; submissions: SubmissionList<D>; /** 要写明的项目，见 unfinishedTitle。 */ projectOf?(dialog: D): string | undefined }

/** 关闭对话框或离开那块画面之后才知道没有完成的操作，每次一条，不自动消失。 */
export function UnfinishedNotices<D>({ ui, submissions: { list, reopen, dismiss }, projectOf }: UnfinishedNoticesProps<D>) {
  const shown = notices(list);
  if (shown.length === 0) return null;
  return (
    <View style={{ gap: 12 }}>
      {shown.map(({ id, dialog, ...notice }) => (
        <UnfinishedItem
          key={id} ui={ui} {...notice} project={dialog === null ? undefined : projectOf?.(dialog)} onReopen={() => reopen(id)} onDismiss={() => dismiss(id)}
        />
      ))}
    </View>
  );
}

/** 与按钮排在一行时文字至少这么宽，手机上按钮在文字下面。 */
const TEXT_WIDTH = 320;

type UnfinishedItemProps = Omit<UnfinishedNotice<unknown>, "id" | "dialog"> & { project: string | undefined; ui: UiTheme; onReopen(): void; onDismiss(): void };

function UnfinishedItem({ ui, project, unfinished, reopenLabel, onReopen, onDismiss }: UnfinishedItemProps) {
  // 不用 alert：正打开着另一个对话框时，读屏读不到页面上的，要念在那个对话框里
  useAnnouncement(unfinishedSpeech(unfinished, project));
  return (
    <Notice ui={ui} tone="danger" testID="polydesk-unfinished" spoken={null}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: TEXT_WIDTH, minWidth: 0, gap: 4 }}>
          <UiText ui={ui} tone="danger">{unfinishedTitle(unfinished, project)}</UiText>
          {unfinished.lines?.map((line, index) => <UiText key={index} ui={ui} size={13} tone="danger">{line}</UiText>)}
        </View>
        {/* 只有一行文字时，按钮不撑高这一行，文字才与图标对齐 */}
        <View style={{ flexDirection: "row", gap: 4, marginVertical: ui.compact ? 0 : -5 }}>
          {reopenLabel === null ? null : <Button ui={ui} kind="next" label={reopenLabel} testID="polydesk-unfinished-reopen" onPress={onReopen} />}
          <Button ui={ui} quiet label="关闭" testID="polydesk-unfinished-dismiss" onPress={onDismiss} />
        </View>
      </View>
    </Notice>
  );
}
