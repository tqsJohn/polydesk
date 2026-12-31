import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { Platform, View } from "react-native";
import { listRescueRpc, type PoolSummary, resolveRescueRpc } from "../../shared/rpc";
import { useAnnouncement } from "../hooks/announce";
import { useSubmit } from "../hooks/submissions";
import { useResource } from "../hooks/useResource";
import { branchNameError, isBranchRefused } from "../logic/branch-name";
import { blockedText, fetchTimeText, thrownProblem } from "../logic/messages";
import type { UiTheme } from "../theme";
import type { WebNode } from "../web";
import { Button, ConfirmBody, Field, HiddenTitle, Notice, Row, UiText } from "./controls";

type RescueList = RpcOutput<typeof listRescueRpc>;
type RescueItem = RescueList["items"][number];
type RescueActionKey = "restore" | "delete";

/** 同一个提交可能由多个 ref 保管，不能用 sha 区分。 */
const itemKey = ({ repo, ref }: RescueItem): string => `${repo} ${ref}`;
const shortSha = (sha: string): string => sha.slice(0, 8);

/** 途中取消或离开、之后没有完成的操作，与当时填写的内容。 */
export interface RescueDraft { key: string; action: RescueActionKey; branchName: string; error: string }

interface RescueSectionProps {
  pool: PoolSummary;
  ui: UiTheme;
  compact: boolean;
  /** 不为 null 时重新列出，并放回其中的内容。 */
  draft: RescueDraft | null;
  /** 用户要回到没有完成的操作；放回之后以 null 通知。 */
  onDraft(draft: RescueDraft | null): void;
  /** 与「查看可恢复提交」同一行，显示在左边。 */
  children?: ReactNode;
}

/** 一个书桌池的可恢复提交。 */
export function RescueSection({ pool, ui, compact, draft, onDraft, children }: RescueSectionProps) {
  const listRescue = useRpc(listRescueRpc);
  const [requests, setRequests] = useState(0); // 为 0 时没有展开
  // 同一时间只展开一项，其中的输入框与确认按钮不会重复
  const [opened, setOpened] = useState<{ key: string; action: RescueActionKey; draft?: RescueDraft } | null>(null);
  const [result, setResult] = useState<string | null>(null);
  // 列出时会自动删除冗余的 ref，所以用户点击之后才读取
  const { data, error, loading } = useResource(
    async () => (requests === 0 ? null : listRescue({ poolId: pool.id })),
    [pool.id, requests],
  );

  const listed = data === null || error !== null || data.blockedReason === "registry_error" ? null : data.items.length;
  useAnnouncement(
    requests === 0 ? null : loading ? "正在读取可恢复的提交" : listed === null ? null : listed === 0 ? NOTHING_TO_RESCUE : `${listed} 个可恢复的提交`,
  );

  function collapse(): void {
    setRequests(0);
    setOpened(null);
    setResult(null);
  }

  function reload(message: string | null): void {
    setOpened(null);
    setResult(message);
    setRequests((current) => current + 1);
  }

  useEffect(() => {
    if (draft === null) return;
    reload(null);
    setOpened({ key: draft.key, action: draft.action, draft });
    onDraft(null);
  }, [draft]);

  return (
    <View testID="polydesk-rescue" style={{ gap: 12 }}>
      {/* 左边出现原因、变成几行时，按钮留在原处；窄时放不下一行，按钮折到下面 */}
      <View style={{ flexDirection: "row", flexWrap: compact ? "wrap" : "nowrap", alignItems: "flex-start", gap: 8 }}>
        {children}
        {/* 折到第二行时也靠右 */}
        <View style={{ marginLeft: "auto" }}>
          <Button
            ui={ui}
            quiet
            icon={requests > 0 ? "ChevronUp" : "ChevronDown"}
            label={requests > 0 ? "收起可恢复的提交" : "查看可恢复的提交"}
            owner={pool.name}
            testID="polydesk-rescue-load"
            onPress={() => (requests > 0 ? collapse() : reload(null))}
            busy={requests > 0 && loading}
            expanded={requests > 0}
          />
        </View>
      </View>
      {result === null ? null : <Notice ui={ui} tone="success">{result}</Notice>}
      {error === null ? null : <Notice ui={ui} tone="danger" testID="polydesk-rescue-error">{`可恢复的提交读取失败：${error}`}</Notice>}
      {data === null ? null : <RescueSummary ui={ui} list={data} failed={error !== null} />}
      {data !== null && data.items.length > 0 ? <HiddenTitle ui={ui}>可恢复的提交</HiddenTitle> : null}
      {data?.items.map((item) => (
        <RescueRow
          key={itemKey(item)}
          item={item}
          poolId={pool.id}
          ui={ui}
          compact={compact}
          disabled={loading}
          action={opened?.key === itemKey(item) ? opened.action : null}
          draft={opened?.draft ?? null}
          onDraft={onDraft}
          onOpen={(action) => setOpened({ key: itemKey(item), action })}
          onCancel={() => setOpened(null)}
          onResolved={reload}
        />
      ))}
    </View>
  );
}

const NOTHING_TO_RESCUE = "没有可恢复的提交";

function RescueSummary({ ui, list: { blockedReason, items }, failed }: { ui: UiTheme; list: RescueList; failed: boolean }) {
  // 数据文件读不到时没有列表，不能显示成没有可恢复提交
  if (blockedReason === "registry_error") return <Notice ui={ui} tone="danger">{blockedText(blockedReason)}</Notice>;
  return (
    <>
      {blockedReason ? <Notice ui={ui} tone="warning">{`未执行自动清理：${blockedText(blockedReason)}`}</Notice> : null}
      {items.length === 0 && !failed ? <UiText ui={ui} testID="polydesk-rescue-empty">{NOTHING_TO_RESCUE}</UiText> : null}
    </>
  );
}

interface RescueRowProps {
  item: RescueItem;
  poolId: string;
  ui: UiTheme;
  compact: boolean;
  disabled: boolean;
  /** 已展开的操作。 */
  action: RescueActionKey | null;
  /** 展开时放回的内容。 */
  draft: RescueDraft | null;
  onDraft(draft: RescueDraft): void;
  onOpen(action: RescueActionKey): void;
  onCancel(): void;
  onResolved(message: string): void;
}

function RescueRow({ item, poolId, ui, compact, disabled, action, draft, onDraft, onOpen, onCancel, onResolved }: RescueRowProps) {
  const { repo, desk, sha, createdAt, subject } = item;
  const sha8 = shortSha(sha);
  const owner = `${repo} ${sha8}`;
  const time = fetchTimeText(createdAt || undefined, new Date());
  return (
    <View testID={`polydesk-rescue-item-${sha8}`} style={{ gap: 8, paddingTop: 12, borderTopWidth: 1, borderTopColor: ui.border }}>
      <View style={{ flexDirection: compact ? "column" : "row", gap: compact ? 8 : 16, alignItems: compact ? "stretch" : "flex-start" }}>
        <View style={{ flex: compact ? undefined : 1, minWidth: 0, gap: 2 }}>
          <UiText ui={ui} bold level={3} focusable>{subject || "（无提交说明）"}</UiText>
          <UiText ui={ui} size={12} tone="textMuted">{`仓库 ${repo} · 工作区 ${desk} · 提交 ${sha8}`}</UiText>
          <UiText ui={ui} size={12} tone="textMuted">{`保存时间 ${time}`}</UiText>
        </View>
        <Row>
          <Button ui={ui} label="恢复为分支" owner={owner} testID={`polydesk-rescue-restore-${sha8}`} onPress={() => onOpen("restore")} disabled={disabled} expanded={action === "restore"} />
          <Button ui={ui} kind="danger" quiet label="删除" owner={owner} testID={`polydesk-rescue-delete-${sha8}`} onPress={() => onOpen("delete")} disabled={disabled} expanded={action === "delete"} />
        </Row>
      </View>
      {action === null ? null : (
        <RescueAction
          key={draft === null ? action : `${action} ${draft.branchName}`}
          item={item}
          poolId={poolId}
          action={action}
          ui={ui}
          draft={draft}
          onDraft={onDraft}
          onCancel={onCancel}
          onResolved={onResolved}
        />
      )}
    </View>
  );
}

interface RescueActionProps extends Pick<RescueRowProps, "item" | "poolId" | "ui" | "draft" | "onDraft" | "onCancel" | "onResolved"> { action: RescueActionKey }

function RescueAction({ item, poolId, action, ui, draft, onDraft, onCancel, onResolved }: RescueActionProps) {
  const { repo, ref, sha } = item;
  const resolveRescue = useRpc(resolveRescueRpc);
  const send = useSubmit();
  const [branchInput, setBranchInput] = useState(draft?.branchName ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(draft?.error ?? null);
  const [sent, setSent] = useState(draft?.branchName ?? null);
  const branchName = branchInput.trim();
  const errorId = useId();
  const isRefused = error !== null && isBranchRefused(error) && sent === branchName;
  const nameError = branchNameError(branchName);
  const view = useRef<View>(null);
  // 从页面顶部的提示回来，这里可能还在窗口之外，所以跟着焦点滚动过来
  useEffect(() => {
    if (draft !== null && Platform.OS === "web") (view.current as WebNode | null)?.querySelector("input, button")?.focus({ preventScroll: false });
  }, []);

  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);
    setSent(branchName);
    await send(`${action === "restore" ? "恢复为分支" : "删除可恢复的提交"}（${repo} ${shortSha(sha)}）`, async () => {
      try {
        const target = { poolId, repo, ref, sha, action };
        const { ok, blockedReason, branch } = await resolveRescue(action === "restore" ? { ...target, branchName } : target);
        if (ok) {
          onResolved(action === "restore" ? `已在 ${repo} 中恢复为分支 ${branch ?? branchName}` : `已删除 ${repo} 中可恢复的提交 ${shortSha(sha)}`);
          return null;
        }
        const text = blockedReason ? blockedText(blockedReason) : "操作失败，原因未知";
        setError(text);
        return { kind: "failed", text };
      } catch (failure) {
        const problem = thrownProblem(failure);
        setError(problem.text);
        return problem;
      } finally {
        setBusy(false);
      }
    }, { filled: action === "restore", run: (text) => onDraft({ key: itemKey(item), action, branchName, error: text }) });
  }

  if (action === "delete") {
    return (
      <View ref={view}>
        <ConfirmBody
          ui={ui}
          message="删除后可能无法找回该提交"
          confirmLabel="确认删除"
          confirmTestID="polydesk-rescue-delete-confirm"
          onConfirm={() => void submit()}
          onCancel={onCancel}
          busy={busy}
          error={error}
        />
      </View>
    );
  }
  return (
    <View ref={view} style={{ gap: 12 }}>
      <Field ui={ui} label="新分支名" testID="polydesk-rescue-branch" value={branchInput} onChangeText={setBranchInput} disabled={busy} error={nameError} problemId={isRefused ? errorId : undefined} />
      {error === null ? null : <Notice ui={ui} id={errorId} tone="danger">{error}</Notice>}
      <Row>
        <Button ui={ui} label="取消" onPress={onCancel} />
        <Button
          ui={ui}
          kind="primary"
          label="确认恢复"
          testID="polydesk-rescue-restore-confirm"
          onPress={() => void submit()}
          disabled={branchName === "" || nameError !== null}
          busy={busy}
        />
      </Row>
    </View>
  );
}
