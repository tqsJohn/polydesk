import { useContext, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { type PoolSummary, unregisterPoolRpc } from "../../shared/rpc";
import { AnnouncerContext } from "../hooks/announce";
import { useSubmit } from "../hooks/submissions";
import { blockedText, thrownProblem, UNREGISTER_ROWS, unregisterLosses } from "../logic/messages";
import type { UiTheme } from "../theme";
import { Checklist, Dialog, Notice, NoticeGroup, Outcome, UiText } from "./controls";

interface UnregisterDialogProps { open: boolean; onClose(): void; pool: PoolSummary; ui: UiTheme; onChanged(): void }

export function UnregisterDialog({ open, onClose, pool, ui, onChanged }: UnregisterDialogProps) {
  const unregisterPool = useRpc(unregisterPoolRpc);
  // 用户确认的是这里显示的清单，不随页面重新读取而变化
  const [deskNames, setDeskNames] = useState(() => pool.desks.filter(({ isMain }) => !isMain).map(({ name }) => name));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { say } = useContext(AnnouncerContext);
  const submit = useSubmit();

  async function confirm(): Promise<void> {
    setBusy(true);
    setError(null);
    await submit(`移除项目（${pool.name}）`, async () => {
      try {
        const { ok, blockedReason, activeJobId, desks } = await unregisterPool({ poolId: pool.id, confirmedDeskNames: deskNames });
        if (ok) {
          onChanged();
          say("项目已移除");
          onClose();
          return null;
        }
        if (!blockedReason) setDeskNames(desks ?? []);
        const text = blockedReason ? blockedText(blockedReason, activeJobId) : "工作区列表已变化，请核对后重新确认";
        setError(text);
        return { kind: blockedReason ? "failed" : "decide", text };
      } catch (failure) {
        const problem = thrownProblem(failure);
        setError(problem.text);
        return problem;
      } finally {
        setBusy(false);
      }
    });
  }

  return (
    <Dialog
      ui={ui}
      title={`移除项目：${pool.name}`}
      open={open}
      onClose={onClose}
      closeTestID="polydesk-unregister-close"
      closeLabel="取消"
      actions={[{ kind: "danger", label: "确认移除", testID: "polydesk-unregister-confirm", onPress: () => void confirm(), busy }]}
    >
      <NoticeGroup ui={ui} tone="danger" title="移除后无法找回" testID="polydesk-unregister-losses">
        {unregisterLosses(deskNames).map(({ text, detail }) => (
          <View key={text}>
            <UiText ui={ui}>{text}</UiText>
            {detail === undefined ? null : <UiText ui={ui} size={13} tone="textMuted">{detail}</UiText>}
          </View>
        ))}
      </NoticeGroup>
      <View style={{ gap: 8 }}>
        <UiText ui={ui} size={13} bold>其他内容</UiText>
        <Checklist ui={ui} rows={UNREGISTER_ROWS} testID="polydesk-unregister" />
      </View>
      <Outcome>{error === null ? null : <Notice ui={ui} tone="danger">{error}</Notice>}</Outcome>
    </Dialog>
  );
}
