import { useMemo, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { ScrollView, Text } from "react-native"; // 宿主的 ScrollView 会接管底部面板的手势，不能嵌套使用
import { knowledgeInboxRpc, type PoolSummary } from "../../shared/rpc";
import { useAnnouncement } from "../hooks/announce";
import { useResource } from "../hooks/useResource";
import { curateView, startNote } from "../logic/curate";
import { errorText } from "../logic/messages";
import type { UiTheme } from "../theme";
import { Button, Checkbox, Dialog, type DialogAction, Notice, Outcome, Row, UiText, Waiting } from "./controls";

export interface CurateRequest {
  workspaceId: string;
  provider: string;
  instruction: string;
  /** 同样的内容重试时不变，Paseo 据此不会重复新建 Agent。 */
  idempotencyKey: string;
}

interface CurateDialogProps {
  pool: PoolSummary;
  ui: UiTheme;
  onClose(): void;
  /** 最近使用的 `<provider>/<model>`，没有时为 null。 */
  provider: string | null;
  /** 新建成功后由页面关闭对话框并跳转。旧版 App 不能跳转，此时省略。 */
  onCreate?(request: CurateRequest): Promise<void>;
  onOpenMain(): void;
}

/** 把整理指令交给主书桌的 Agent。插件自己不对比，也不入库。宿主能力由外面传入，因为 Modal 的内容取不到。 */
export function CurateDialog({ pool, ui, onClose, provider, onCreate, onOpenMain }: CurateDialogProps) {
  const readInbox = useRpc(knowledgeInboxRpc);
  const [includeAuto, setIncludeAuto] = useState(false);
  const resource = useResource(async () => ({ includeAuto, output: await readInbox({ poolId: pool.id, includeAuto }) }), [pool.id, includeAuto]);
  const { data, error, reload } = resource;
  const output = data?.output ?? null;
  // 勾选改变后，useResource 过一会儿才变为读取中，这之前的指令仍是改变之前的，不能送出
  const loading = resource.loading || (error === null && data?.includeAuto !== includeAuto);
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const { canStart, canCopy, hint } = curateView({ output, loading, error, includeAuto, provider });
  const { pending, autoPending = 0, instruction, mainWorkspaceId } = output ?? {};
  const countText = error !== null || pending === undefined ? null : `${pending + (includeAuto ? autoPending : 0)} 条待审核`;
  // 不能新建时的原因，也是提交按钮为什么不可用
  const reason = hint ?? (onCreate ? null : "当前 App 版本不支持自动跳转，请复制指令，在主工作区新建 Agent 后粘贴");
  useAnnouncement(loading || countText === null ? null : [countText, ...(reason === null ? [] : [reason])].join("。"));
  useAnnouncement(copied);
  const idempotencyKey = useMemo(
    () => `polydesk-curate-${Date.now()}-${Math.random()}`,
    [mainWorkspaceId, provider, instruction],
  );

  function toggleAuto(): void {
    setIncludeAuto((current) => !current);
    setFailure(null);
    setCopied(null);
  }

  async function start(request: CurateRequest, create: (request: CurateRequest) => Promise<void>): Promise<void> {
    setCreating(true);
    setFailure(null);
    try {
      await create(request);
    } catch (reason) {
      setFailure(errorText(reason));
    } finally {
      setCreating(false);
    }
  }

  function copy(text: string): void {
    copyText(text).then(() => setCopied("已复制"), () => setCopied("复制失败，请手动选择上方文字复制"));
  }

  function renderCounts() {
    if (countText === null) return null;
    return (
      <>
        <UiText ui={ui} bold testID="polydesk-curate-count">{countText}</UiText>
        {autoPending === 0 ? null : (
          <Checkbox
            ui={ui}
            label={`包含自动暂存的 ${autoPending} 条`}
            testID="polydesk-curate-auto"
            checked={includeAuto}
            disabled={creating}
            onToggle={toggleAuto}
          />
        )}
      </>
    );
  }

  function renderInstruction() {
    if (loading) return <Waiting ui={ui} label="正在读取" />;
    if (!instruction) return null;
    return (
      <ScrollView
        nestedScrollEnabled
        style={{ maxHeight: 200, borderWidth: 1, borderColor: ui.border, borderRadius: 8, backgroundColor: ui.raised }}
        contentContainerStyle={{ padding: 10 }}
      >
        <Text
          testID="polydesk-curate-instruction"
          selectable
          style={{ color: ui.text, fontFamily: ui.fontFamily, fontSize: 13 + ui.fontOffset, lineHeight: 20 }}
        >
          {instruction}
        </Text>
      </ScrollView>
    );
  }

  const isUnreadable = !loading && (error !== null || pending === undefined || instruction === undefined);
  const request = !onCreate || provider === null || mainWorkspaceId === undefined || !instruction
    ? null
    : { workspaceId: mainWorkspaceId, provider, instruction, idempotencyKey };

  function actions(): DialogAction[] {
    if (isUnreadable) return [{ label: "重试", testID: "polydesk-curate-retry", onPress: reload }];
    return request === null || !onCreate ? [] : [{
      kind: "primary", label: "新建 Agent 并开始", testID: "polydesk-curate-start", onPress: () => void start(request, onCreate), disabled: !canStart, busy: creating,
    }];
  }

  function renderContent() {
    if (isUnreadable) return <Notice ui={ui} tone="danger" testID="polydesk-curate-error">{hint}</Notice>;
    return (
      <>
        {renderCounts()}
        {renderInstruction()}
        {loading || reason === null ? null : <UiText ui={ui} size={13} testID="polydesk-curate-hint">{reason}</UiText>}
        {request === null ? null : <UiText ui={ui} size={13} testID="polydesk-curate-provider">{startNote(request.provider)}</UiText>}
        <Row>
          <Button ui={ui} label="复制指令" testID="polydesk-curate-copy" onPress={() => copy(instruction ?? "")} disabled={!canCopy} />
          <Button ui={ui} label="打开主工作区" testID="polydesk-curate-open-main" onPress={onOpenMain} />
        </Row>
        <Outcome>
          {copied === null ? null : <UiText ui={ui} size={13} testID="polydesk-curate-copied">{copied}</UiText>}
          {failure === null ? null : (
            <Notice ui={ui} tone="danger" testID="polydesk-curate-failure">{`新建 Agent 失败：${failure}`}</Notice>
          )}
        </Outcome>
      </>
    );
  }

  return (
    <Dialog ui={ui} title={`审核知识：${pool.name}`} open onClose={onClose} closeTestID="polydesk-curate-close" actions={actions()}>
      <UiText ui={ui}>由主工作区的 Agent 与知识库对比并列出清单，经你确认后才写入知识库。</UiText>
      {renderContent()}
    </Dialog>
  );
}
