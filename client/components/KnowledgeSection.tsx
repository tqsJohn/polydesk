import { useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { knowledgeInboxRpc, type PoolSummary, syncWikiRpc } from "../../shared/rpc";
import { useSubmit } from "../hooks/submissions";
import { useCopy } from "../hooks/useCopy";
import { useResource } from "../hooks/useResource";
import { inboxLines, REVIEW_NOTE, syncResult } from "../logic/knowledge";
import { thrownProblem } from "../logic/messages";
import type { UiTheme } from "../theme";
import { Button, Label, Notice, Row, UiText } from "./controls";

interface KnowledgeSectionProps {
  pool: PoolSummary;
  ui: UiTheme;
  /** 变化时重新读取。 */
  refreshKey: number;
  /** 同步之后调用，由它改变 refreshKey，并更新别处显示的 Wiki 状态。 */
  onSynced(): void;
}

/** 一个项目的待审条数与 Wiki 同步。没有启用 Evolve 时不读取。 */
export function KnowledgeSection(props: KnowledgeSectionProps) {
  const { pool, ui } = props;
  if (pool.knowledgeEngine === "evolve") return <InboxSummary {...props} />;
  if (pool.knowledgeEngine !== "maestro") return null;
  return <Label ui={ui} tone="warning" testID={`polydesk-knowledge-legacy-${pool.name}`}>已不再支持 Maestro，知识功能已停用。改用 Evolve 的步骤见项目设置</Label>;
}

function InboxSummary({ pool, ui, refreshKey, onSynced }: KnowledgeSectionProps) {
  const readInbox = useRpc(knowledgeInboxRpc);
  const syncWiki = useRpc(syncWikiRpc);
  const submit = useSubmit();
  const { outcome, copy } = useCopy();
  const { data: output, error } = useResource(() => readInbox({ poolId: pool.id }), [pool.id, refreshKey]);
  const [syncing, setSyncing] = useState(false);
  const [result, setResult] = useState<{ text: string; lines: readonly string[]; isProblem: boolean } | null>(null);
  const { pending = 0, command } = error === null && output !== null ? output : {};

  async function sync(): Promise<void> {
    setSyncing(true);
    setResult(null);
    await submit(`同步 Wiki（${pool.name}）`, async () => {
      try {
        const { text, problem } = syncResult(await syncWiki({ poolId: pool.id }));
        setResult({ text, lines: problem?.lines ?? [], isProblem: problem !== null });
        onSynced();
        return problem;
      } catch (failure) {
        const problem = thrownProblem(failure);
        setResult({ text: problem.text, lines: problem.lines ?? [], isProblem: true });
        return problem;
      } finally {
        setSyncing(false);
      }
    });
  }

  return (
    <View testID={`polydesk-knowledge-${pool.name}`} style={{ flexShrink: 1, gap: 8 }}>
      <Row>
        {inboxLines({ output, error }).map(({ text, tone }, index) => <Label key={text} ui={ui} tone={tone} level={index === 0 ? 2 : undefined}>{text}</Label>)}
        <Row gap={4}>
          {command === undefined ? null : (
            <Button ui={ui} quiet label="复制审核命令" owner={pool.name} testID="polydesk-knowledge-copy-review" onPress={() => copy(command)} />
          )}
          <Button ui={ui} quiet label="同步 Wiki" owner={pool.name} testID="polydesk-knowledge-sync" onPress={() => void sync()} busy={syncing} />
        </Row>
        {outcome === null ? null : <UiText ui={ui} size={12} tone="textMuted">{outcome.message}</UiText>}
      </Row>
      {pending > 0 ? <UiText ui={ui} size={12} tone="textMuted">{REVIEW_NOTE}</UiText> : null}
      {/* 不放在按钮所在的行里：那一行不收缩，长的原因会超出窗口 */}
      {result === null ? null : (
        <Notice ui={ui} tone={result.isProblem ? "warning" : "success"} spoken={[result.text, ...result.lines].join("。")}>
          {[result.text, ...result.lines].map((line, index) => <UiText key={index} ui={ui} size={13}>{line}</UiText>)}
        </Notice>
      )}
    </View>
  );
}
