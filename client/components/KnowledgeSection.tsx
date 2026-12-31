import { useContext, useEffect, useRef, useState } from "react";
import { useAgent, useAgents, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { knowledgeCollectRpc, knowledgeInboxRpc, type PoolSummary } from "../../shared/rpc";
import { HostIdContext, useHostNavigation } from "../hooks/host";
import { useSubmit } from "../hooks/submissions";
import { useOpenDesk } from "../hooks/useOpenDesk";
import { useResource } from "../hooks/useResource";
import { agentProvider, CREATED_TEXT } from "../logic/curate";
import { inboxLines } from "../logic/knowledge";
import { blockedText, errorText, thrownProblem } from "../logic/messages";
import type { UiTheme } from "../theme";
import { Button, Label, Notice, Row } from "./controls";
import { CurateDialog, type CurateRequest } from "./CurateDialog";

interface KnowledgeSectionProps {
  pool: PoolSummary;
  ui: UiTheme;
  /** 变化时重新读取。 */
  refreshKey: number;
  /** 收集的进度由页面显示；不传时没有「收集经验」。 */
  onCollectStarted?(jobId: string): void;
}

/** 一个系统的待审经验：条数、整理与收集。没有开启 Maestro 时不显示，也不读取。 */
export function KnowledgeSection(props: KnowledgeSectionProps) {
  return props.pool.knowledgeEngine === "maestro" ? <InboxSummary {...props} /> : null;
}

function InboxSummary({ pool, ui, refreshKey, onCollectStarted }: KnowledgeSectionProps) {
  const readInbox = useRpc(knowledgeInboxRpc);
  const { data: output, error } = useResource(() => readInbox({ poolId: pool.id }), [pool.id, refreshKey]);
  const { pending = 0, autoPending = 0 } = error === null && output !== null ? output : {};
  const [refusal, setRefusal] = useState<string | null>(null);
  return (
    <View testID={`polydesk-knowledge-${pool.name}`} style={{ flexShrink: 1, gap: 8 }}>
      <Row>
        {inboxLines({ output, error }).map(({ text, tone }, index) => <Label key={text} ui={ui} tone={tone} level={index === 0 ? 2 : undefined}>{text}</Label>)}
        <Row gap={4}>
          <CurateButton pool={pool} ui={ui} disabled={pending + autoPending === 0} />
          {onCollectStarted ? <CollectButton pool={pool} ui={ui} onStarted={onCollectStarted} onRefused={setRefusal} /> : null}
        </Row>
      </Row>
      {/* 不放在按钮所在的行里：那一行不收缩，长的原因会超出窗口 */}
      {refusal === null ? null : <Notice ui={ui} tone="danger">{refusal}</Notice>}
    </View>
  );
}

/** 最近使用的 `<provider>/<model>`。后台 Agent 不在界面中显示，不算用户用过的。 */
function useRecentProvider(): string | null {
  const hostId = useContext(HostIdContext);
  const [latest] = useAgents({
    hosts: hostId === undefined ? [] : [hostId],
    where: ({ model, background }) => model !== null && !background,
    orderBy: ["lastActivityAt", "desc"],
  });
  return agentProvider(useAgent(latest ?? "", ({ provider, model }) => ({ provider, model })));
}

/** 请求发出之后才失败的，Agent 可能已经建好。 */
function uncertain(failure: unknown): never {
  throw new Error(`${errorText(failure)}。Agent 可能已创建，重试前请先到主工作区查看`);
}

/** 「整理经验」与它的对话框。只在用户点击时新建 Agent。 */
function CurateButton({ pool, ui, disabled }: { pool: PoolSummary; ui: UiTheme; disabled: boolean }) {
  const paseo = usePaseo();
  const navigation = useHostNavigation();
  const openDesk = useOpenDesk();
  const toast = useToast();
  const provider = useRecentProvider();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  /** 新建期间用户可能已关闭对话框或离开页面，此时不跳转，用 toast 说明结果。 */
  const shown = useRef(false);
  useEffect(() => {
    shown.current = open;
    return () => {
      shown.current = false;
    };
  }, [open]);

  async function create({ workspaceId, provider, instruction, idempotencyKey }: CurateRequest): Promise<void> {
    setCreating(true);
    try {
      const workspace = paseo.workspaces.ref(workspaceId);
      if ((await workspace.refresh()) === null) throw new Error("主工作区未在 Paseo 中打开，请先点「打开主工作区」");
      // 不指定权限模式，用默认值，不沿用其他 Agent 的
      const { id } = await workspace.agents.create({ config: { provider }, title: "审核知识", prompt: instruction, idempotencyKey }).catch(uncertain);
      if (shown.current) {
        setOpen(false);
        navigation?.openAgent({ agentId: id });
      }
      toast.show(CREATED_TEXT);
    } catch (failure) {
      if (!shown.current) toast.error(`新建 Agent 失败：${errorText(failure)}`);
      throw failure;
    } finally {
      setCreating(false);
    }
  }

  function openMain(): void {
    setOpen(false);
    const main = pool.desks.find(({ isMain }) => isMain);
    if (main) void openDesk(main, pool.id);
  }

  return (
    <>
      <Button ui={ui} quiet label="审核知识" owner={pool.name} testID="polydesk-knowledge-curate" onPress={() => setOpen(true)} disabled={disabled} busy={creating && !open} />
      {open ? (
        <CurateDialog
          pool={pool}
          ui={ui}
          onClose={() => setOpen(false)}
          provider={provider}
          onCreate={navigation ? create : undefined}
          onOpenMain={openMain}
        />
      ) : null}
    </>
  );
}

interface CollectButtonProps { pool: PoolSummary; ui: UiTheme; onStarted(jobId: string): void; /** 没有开始的原因，再次点击时为 null。 */ onRefused(reason: string | null): void }

function CollectButton({ pool, ui, onStarted, onRefused }: CollectButtonProps) {
  const collect = useRpc(knowledgeCollectRpc);
  const submit = useSubmit();
  const [busy, setBusy] = useState(false);

  async function start(): Promise<void> {
    setBusy(true);
    onRefused(null);
    await submit(`收集知识（${pool.name}）`, async () => {
      try {
        const { jobId, blockedReason, detail } = await collect({ poolId: pool.id });
        if (jobId !== undefined) {
          onStarted(jobId);
          return null;
        }
        const text = blockedReason ? blockedText(blockedReason) : (detail ?? "无法开始收集，原因未知");
        onRefused(text);
        return { kind: "failed", text };
      } catch (failure) {
        const problem = thrownProblem(failure);
        onRefused(problem.text);
        return problem;
      } finally {
        setBusy(false);
      }
    });
  }

  return <Button ui={ui} quiet label="收集知识" owner={pool.name} testID="polydesk-knowledge-collect" onPress={() => void start()} busy={busy} />;
}
