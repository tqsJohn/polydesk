import { type ReactNode, useEffect, useRef, useState } from "react";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { type DeskSummary, fetchAllRpc, type JobSnapshot, registerWorkspacesRpc, removeDeskRpc } from "../../shared/rpc";
import { useAnnouncement } from "../hooks/announce";
import { useSubmit } from "../hooks/submissions";
import { useJobWatch } from "../hooks/useJobWatch";
import { blockedDetail, blockedProblem, blockedText, CHANGED, errorText, isFixedInDesk, type Problem, thrownProblem } from "../logic/messages";
import {
  canSubmitRemove, markDemoted, needsWorkspaceRestore, nothingLostText, removeBlockedText, removeNotes, type RemovePrecheck, removeRows, staleText,
  toRemoveRequest, uncachedDirs, uncheckedText,
} from "../logic/remove";
import type { UiTheme } from "../theme";
import { Checkbox, Checklist, Dialog, type DialogAction, Notice, NoticeGroup, type NoticeTone, UiText, Waiting } from "./controls";
import { JobProgress } from "./JobProgress";
import type { DeskDialogProps } from "./types";

type RemoveOutput = RpcOutput<typeof removeDeskRpc>;
type RemoveDialogProps = DeskDialogProps & { openDesk(desk: DeskSummary, poolId: string): Promise<void> };

type Stage =
  /** jobId 在 fetch-all 返回之前为 null。 */
  | { kind: "fetching"; jobId: string | null }
  | { kind: "fetch_blocked"; message: string }
  | { kind: "checking" }
  | { kind: "error"; message: string }
  /** 预检的结果，或被拒绝的执行结果。changed 表示执行时发现内容已变化，重新预检过。 */
  | { kind: "checked"; output: RemovePrecheck; changed: boolean; restoreErrors: string[] }
  /** ended 为 null 时 job 还在执行。 */
  | { kind: "job"; jobId: string; ended: JobSnapshot | null };

/** 拆除书桌，或继续没有完成的拆除。openDesk 由页面传入，因为 Modal 的内容中不能使用 useOpenDesk。 */
export function RemoveDialog(props: RemoveDialogProps): ReactNode {
  return props.desk.isMain ? null : <DeskRemove {...props} />;
}

function DeskRemove({ open, onClose, pool, desk, ui, onJobStarted, openDesk }: RemoveDialogProps) {
  const fetchAll = useRpc(fetchAllRpc);
  const removeDesk = useRpc(removeDeskRpc);
  const registerWorkspaces = useRpc(registerWorkspacesRpc);
  const [stage, setStage] = useState<Stage>({ kind: "fetching", jobId: null });
  const [checkedDirs, setCheckedDirs] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  /** 上一次显示过的清单，用来找出原先会移走、现在会删除的目录。 */
  const shown = useRef<RemovePrecheck | null>(null);
  const target = { poolId: pool.id, deskName: desk.name };
  const verb = desk.state === "removing" ? "继续删除" : "删除工作区";
  const submit = useSubmit();

  const problemOf = (output: RemoveOutput): Problem | null =>
    output.blockedReason === undefined ? null : blockedProblem(removeBlockedText(output.blockedReason, output), output);

  function fail(failure: unknown): Problem {
    const problem = thrownProblem(failure);
    setStage({ kind: "error", message: problem.text });
    return problem;
  }

  // fetch 失败不拦截，由预检的 stale_base 要求确认
  useJobWatch(stage.kind === "fetching" ? stage.jobId : null, () => void check());

  async function fetchLatest(): Promise<void> {
    setStage({ kind: "fetching", jobId: null });
    try {
      const { jobId, blockedReason, activeJobId } = await fetchAll({ workspaceDir: desk.path });
      if (blockedReason !== undefined) setStage({ kind: "fetch_blocked", message: blockedText(blockedReason, activeJobId) });
      else if (jobId === undefined) await check();
      else setStage({ kind: "fetching", jobId });
    } catch (failure) {
      setStage({ kind: "fetch_blocked", message: errorText(failure) });
    }
  }

  /** changed 时返回的是重新检查之后要给用户看的内容。 */
  async function check(changed = false): Promise<Problem> {
    setStage({ kind: "checking" });
    setCheckedDirs([]);
    try {
      const output = markDemoted(await removeDesk(target), shown.current);
      if (output.ok) shown.current = output;
      setStage({ kind: "checked", output, changed: changed || output.ignoredDirs.some(({ wasMoved }) => wasMoved), restoreErrors: [] });
      return problemOf(output) ?? CHANGED;
    } catch (failure) {
      return fail(failure);
    }
  }

  async function execute(request: RpcInput<typeof removeDeskRpc>): Promise<void> {
    setSending(true);
    await submit(`${verb}（${desk.name}）`, async () => {
      try {
        const output = await removeDesk(request);
        if (output.jobId !== undefined) {
          onJobStarted(output.jobId);
          setStage({ kind: "job", jobId: output.jobId, ended: null });
          return null;
        }
        // 执行的返回只含未确认的类别，须重新取得完整清单
        if (output.blockedReason === "head_changed" || output.needsConfirm !== undefined) return await check(true);
        const restoreErrors = needsWorkspaceRestore(output) ? await restoreWorkspaces() : [];
        setStage({ kind: "checked", output, changed: false, restoreErrors });
        const problem = problemOf(output);
        return problem && { ...problem, lines: [...(problem.lines ?? []), ...restoreErrors] };
      } catch (failure) {
        return fail(failure);
      } finally {
        setSending(false);
      }
    });
  }

  /** 再试一次服务端没有恢复成功的 Workspace。返回逐条失败说明，不抛错。 */
  async function restoreWorkspaces(): Promise<string[]> {
    try {
      const { blockedReason, results } = await registerWorkspaces({ poolId: pool.id });
      const failures = results
        .filter(({ status }) => status === "error")
        .map((item) => `${item.desk}：添加到 Paseo 失败，${item.message ?? "原因未知"}`);
      return blockedReason === undefined ? failures : [blockedText(blockedReason), ...failures];
    } catch (failure) {
      return [errorText(failure)];
    }
  }

  function settle(snapshot: JobSnapshot): void {
    setStage((current) => (current.kind === "job" && current.jobId === snapshot.jobId ? { ...current, ended: snapshot } : current));
  }

  useEffect(() => {
    void fetchLatest();
  }, []);

  const confirming = stage.kind === "checked" && stage.output.blockedReason === undefined ? stage.output : null;
  const unchecked = confirming === null ? null : uncheckedText(confirming, checkedDirs);
  useAnnouncement(confirming === null ? null : "检查完成");

  function actions(): DialogAction[] {
    if (confirming !== null) {
      return [{
        kind: "danger", label: "确认删除", testID: "polydesk-remove-submit", onPress: () => void execute(toRemoveRequest(target, confirming, checkedDirs)),
        disabled: !canSubmitRemove(confirming, checkedDirs), busy: sending,
      }];
    }
    if (stage.kind === "fetch_blocked") return [{ label: "重试", testID: "polydesk-remove-retry", onPress: () => void fetchLatest() }];
    const canRecheck = stage.kind === "error" || stage.kind === "checked" || (stage.kind === "job" && stage.ended !== null && stage.ended.status !== "succeeded");
    // 删除到一半的书桌打不开
    const canOpen = desk.state === "ready" && stage.kind === "checked" && isFixedInDesk(stage.output.blockedReason);
    return [
      ...(canRecheck ? [{ label: "重新检查", testID: "polydesk-remove-recheck", onPress: () => void check() }] : []),
      ...(canOpen ? [{
        kind: "primary" as const, label: "打开工作区", testID: "polydesk-remove-open-desk",
        onPress: () => {
          onClose();
          void openDesk(desk, pool.id);
        },
      }] : []),
    ];
  }

  function renderStage() {
    switch (stage.kind) {
      case "fetching":
        return <Waiting ui={ui} label="正在获取远端更新" />;
      case "fetch_blocked":
      case "error":
        return <Notice ui={ui} tone="danger">{stage.message}</Notice>;
      case "checking":
        return <Waiting ui={ui} label="正在检查" />;
      case "checked":
        return stage.output.blockedReason === undefined ? renderConfirm(stage.output, stage.changed) : (
          <>
            <Blocked output={stage.output} ui={ui} />
            {stage.restoreErrors.map((message, index) => <Notice key={index} ui={ui} tone="danger">{message}</Notice>)}
          </>
        );
      case "job":
        return (
          <>
            <JobProgress key={stage.jobId} jobId={stage.jobId} ui={ui} onSettled={settle} />
            {stage.ended === null ? null : renderEnded(stage.ended)}
          </>
        );
    }
  }

  function renderConfirm(output: RemovePrecheck, changed: boolean) {
    const stale = staleText(output, new Date());
    const dirs = uncachedDirs(output);
    const rows = removeRows(output, desk, pool);
    return (
      <>
        {stale === null ? null : <Notice ui={ui} tone="warning" testID="polydesk-remove-group-stale_base">{stale}</Notice>}
        {changed ? <Notice ui={ui} tone="warning">{CHANGED.text}</Notice> : null}
        {output.pendingNote === undefined ? null : <Notice ui={ui} tone="warning" testID="polydesk-remove-pending">{output.pendingNote}</Notice>}
        {renderDirs("lost", "danger", "删除后无法找回", dirs.filter(({ isMoved }) => !isMoved))}
        {renderDirs("moved", "info", "会移到待清理目录", dirs.filter(({ isMoved }) => isMoved))}
        {dirs.length === 0 ? <UiText ui={ui}>{nothingLostText(output)}</UiText> : null}
        <View style={{ gap: 8 }}>
          {dirs.length > 0 && rows.length > 0 ? <UiText ui={ui} size={13} bold>其他内容</UiText> : null}
          {rows.length > 0 ? <Checklist ui={ui} rows={rows} testID="polydesk-remove" /> : null}
          <UiText ui={ui} size={13} tone="textMuted" testID="polydesk-remove-notes">{removeNotes(output)}</UiText>
        </View>
      </>
    );
  }

  function renderDirs(key: string, tone: NoticeTone, result: string, dirs: ReturnType<typeof uncachedDirs>) {
    const toggle = (path: string): void =>
      setCheckedDirs((current) => (current.includes(path) ? current.filter((item) => item !== path) : [...current, path]));
    return dirs.length === 0 ? null : (
      <NoticeGroup ui={ui} tone={tone} title={`${dirs.length} 项${result}，请勾选确认`} testID={`polydesk-remove-group-${key}`}>
        {dirs.map(({ path, label, detail }) => (
          <Checkbox
            key={path} ui={ui} label={label} detail={detail} testID={`polydesk-remove-dir-${path}`}
            checked={checkedDirs.includes(path)} disabled={sending} onToggle={() => toggle(path)}
          />
        ))}
      </NoticeGroup>
    );
  }

  /** 逐仓结果、备份到期日与剩余内容已在 JobProgress 中列出，结果也由它念出。 */
  function renderEnded({ status }: JobSnapshot) {
    if (status === "succeeded") return <Notice ui={ui} tone="success" spoken={null}>工作区已删除</Notice>;
    return <Notice ui={ui} tone="danger" spoken={null}>删除未完成，原因见上方。请重新检查后再试</Notice>;
  }

  return (
    <Dialog
      ui={ui}
      title={`${verb}：${desk.name}`}
      open={open}
      onClose={onClose}
      closeTestID="polydesk-remove-close"
      hint={unchecked === null ? null : { action: "勾选", what: unchecked }}
      actions={actions()}
    >
      {renderStage()}
    </Dialog>
  );
}

function Blocked({ output, ui }: { output: RemoveOutput; ui: UiTheme }) {
  const { blockedReason, blockedRepos } = output;
  const detail = blockedDetail(output);
  return (
    <Notice ui={ui} tone="danger">
      {blockedReason === undefined ? null : <UiText ui={ui} tone="danger" bold>{removeBlockedText(blockedReason, output)}</UiText>}
      {detail === null ? null : <UiText ui={ui} tone="danger" testID="polydesk-remove-message">{detail}</UiText>}
      {blockedRepos.map(({ repo, message }) => (
        <UiText key={repo} ui={ui} tone="danger" testID={`polydesk-remove-blocked-${repo}`}>{`${repo}：${message}`}</UiText>
      ))}
    </Notice>
  );
}
