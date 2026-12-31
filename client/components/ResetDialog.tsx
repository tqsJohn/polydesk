import { type ReactNode, useEffect, useState } from "react";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { type DeskSummary, type JobSnapshot, resetDeskRpc } from "../../shared/rpc";
import { useAnnouncement } from "../hooks/announce";
import { useSubmit } from "../hooks/submissions";
import { blockedDetail, blockedProblem, blockedText, CHANGED, isFixedInDesk, type Problem, thrownProblem } from "../logic/messages";
import { resetNotes, resetRows, toResetRequest, withStaleBaseConfirmed } from "../logic/reset";
import { changedSidebarName, type SidebarRename } from "../logic/sidebar-name";
import type { UiTheme } from "../theme";
import { Checkbox, Checklist, Dialog, type DialogAction, Notice, UiText, Waiting } from "./controls";
import { JobProgress } from "./JobProgress";
import type { DeskDialogProps } from "./types";

type ResetRequest = RpcInput<typeof resetDeskRpc>;
type ResetOutput = RpcOutput<typeof resetDeskRpc>;
type ResetDialogProps = DeskDialogProps & {
  /** 省略时不提供「打开工作区」：从工作区的面板中打开时，用户已经在这里。 */
  openDesk?(desk: DeskSummary, poolId: string): Promise<void>;
  /** 该 job 成功之后没有能改回侧栏名称的说明。改名由页面执行，对话框关闭后也会执行。 */
  renameErrorOf(jobId: string): string | undefined;
};

type Stage =
  | { kind: "checking" }
  | { kind: "error"; message: string }
  /** 预检的结果，或被拒绝的执行结果。changed 表示执行时发现内容已变化，重新预检过。 */
  | { kind: "checked"; output: ResetOutput; changed: boolean }
  /** request 与 rename 是启动该 job 时的，确认使用本地主干时沿用它们。ended 为 null 时 job 还在执行。 */
  | { kind: "job"; jobId: string; request: ResetRequest; rename: SidebarRename | undefined; ended: JobSnapshot | null };

const SESSION_NOTE = "原有 Agent 会话仍保留之前工作的上下文，建议在此工作区新建会话";

/** 安全复位。openDesk 由页面传入，因为 Modal 的内容中不能使用 useOpenDesk。 */
export function ResetDialog(props: ResetDialogProps): ReactNode {
  return props.desk.isMain ? null : <DeskReset {...props} />;
}

function DeskReset({ open, onClose, pool, desk, ui, onJobStarted, openDesk, renameErrorOf }: ResetDialogProps) {
  const resetDesk = useRpc(resetDeskRpc);
  const workspaceId = desk.paseoWorkspaceId ?? "";
  const sidebarName = changedSidebarName(useWorkspace(workspaceId, ({ title }) => title), desk.name);
  const [restoring, setRestoring] = useState(true);
  const [stage, setStage] = useState<Stage>({ kind: "checking" });
  const [sending, setSending] = useState(false);
  const submit = useSubmit();

  const problemOf = (output: ResetOutput): Problem | null =>
    output.blockedReason === undefined ? null : blockedProblem(blockedText(output.blockedReason, output.activeJobId), output);

  function fail(failure: unknown): Problem {
    const problem = thrownProblem(failure);
    setStage({ kind: "error", message: problem.text });
    return problem;
  }

  /** changed 时返回的是重新检查之后要给用户看的内容。 */
  async function check(changed = false): Promise<Problem> {
    setStage({ kind: "checking" });
    try {
      const output = await resetDesk({ workspaceDir: desk.path });
      setStage({ kind: "checked", output, changed });
      return problemOf(output) ?? CHANGED;
    } catch (failure) {
      return fail(failure);
    }
  }

  async function execute(request: ResetRequest, rename: SidebarRename | undefined): Promise<void> {
    setSending(true);
    await submit(`重置工作区（${desk.name}）`, async () => {
      try {
        const output = await resetDesk(request);
        if (output.jobId !== undefined) {
          onJobStarted(output.jobId, undefined, rename);
          setStage({ kind: "job", jobId: output.jobId, request, rename, ended: null });
          return null;
        }
        // 执行的返回只含未确认的部分，须重新取得完整清单
        if (output.blockedReason === "head_changed" || output.needsConfirm !== undefined) return await check(true);
        setStage({ kind: "checked", output, changed: false });
        return problemOf(output);
      } catch (failure) {
        return fail(failure);
      } finally {
        setSending(false);
      }
    });
  }

  function settle(snapshot: JobSnapshot): void {
    setStage((current) => (current.kind === "job" && current.jobId === snapshot.jobId ? { ...current, ended: snapshot } : current));
  }

  useEffect(() => {
    void check();
  }, []);

  const confirming = stage.kind === "checked" && stage.output.blockedReason === undefined ? stage.output : null;
  const recheck: DialogAction = { label: "重新检查", testID: "polydesk-reset-recheck", onPress: () => void check() };
  const openActions: DialogAction[] = openDesk === undefined ? [] : [{
    kind: "primary", label: "打开工作区", testID: "polydesk-reset-open-desk",
    onPress: () => {
      onClose();
      void openDesk(desk, pool.id);
    },
  }];
  useAnnouncement(confirming === null ? null : "检查完成");

  function actions(): DialogAction[] {
    if (confirming !== null) {
      return [{
        kind: "primary", label: "确认重置", testID: "polydesk-reset-submit", busy: sending,
        onPress: () => void execute(
          toResetRequest(desk.path, confirming),
          sidebarName !== null && restoring ? { workspaceId, name: desk.name } : undefined,
        ),
      }];
    }
    if (stage.kind === "job") return stage.ended === null ? [] : endedActions(stage.ended, stage);
    if (stage.kind === "checked" && isFixedInDesk(stage.output.blockedReason)) return [recheck, ...openActions];
    return stage.kind === "checking" ? [] : [recheck];
  }

  function endedActions({ status, needsConfirm = [] }: JobSnapshot, { request, rename }: Extract<Stage, { kind: "job" }>): DialogAction[] {
    if (status === "succeeded") return openActions;
    // 同时有其他待确认项时不能沿用原来的确认，须重新检查并显示清单
    if (needsConfirm.length !== 1 || needsConfirm[0] !== "stale_base") return [recheck];
    // 主按钮是重新检查：网络恢复后误点另一个，会从旧代码开工
    return [{
      label: "重置到本地的基准分支", testID: "polydesk-reset-confirm-stale", busy: sending,
      onPress: () => void execute(withStaleBaseConfirmed(request), rename),
    }, { ...recheck, kind: "primary", disabled: sending }];
  }

  function renderStage() {
    switch (stage.kind) {
      case "checking":
        return <Waiting ui={ui} label="正在检查" />;
      case "error":
        return <Notice ui={ui} tone="danger">{stage.message}</Notice>;
      case "checked": {
        const { output, changed } = stage;
        if (output.blockedReason !== undefined) return <Blocked output={output} ui={ui} />;
        const rows = resetRows(output, desk.path);
        return (
          <>
            {changed ? <Notice ui={ui} tone="warning">{CHANGED.text}</Notice> : null}
            <UiText ui={ui}>
              获取远端更新，并将所有仓库切换到基准分支的最新提交。
              {rows.length > 0 ? <UiText ui={ui} bold>以下内容都会保留。</UiText> : null}
            </UiText>
            <View style={{ gap: 8 }}>
              {rows.length > 0 ? <Checklist ui={ui} rows={rows} testID="polydesk-reset" /> : null}
              <UiText ui={ui} size={13} tone="textMuted" testID="polydesk-reset-notes">{resetNotes(output)}</UiText>
            </View>
            {sidebarName === null ? null : (
              <Checkbox
                ui={ui} label={`把侧栏名称改回 ${desk.name}`} current={sidebarName} testID="polydesk-reset-rename"
                checked={restoring} disabled={sending} onToggle={() => setRestoring((current) => !current)}
              />
            )}
          </>
        );
      }
      case "job": {
        const { jobId, ended } = stage;
        const renameError = renameErrorOf(jobId);
        return (
          <>
            <JobProgress key={jobId} jobId={jobId} ui={ui} onSettled={settle} />
            {ended?.status === "succeeded" ? (
              <Notice ui={ui} tone="success" spoken={SESSION_NOTE}>{`重置完成。${SESSION_NOTE}`}</Notice>
            ) : null}
            {renameError === undefined ? null : <Notice ui={ui} tone="warning" testID="polydesk-reset-rename-error">{renameError}</Notice>}
          </>
        );
      }
    }
  }

  return (
    <Dialog
      ui={ui}
      title={`重置工作区：${desk.name}`}
      open={open}
      onClose={onClose}
      closeTestID="polydesk-reset-close"
      actions={actions()}
    >
      {renderStage()}
    </Dialog>
  );
}

function Blocked({ output, ui }: { output: ResetOutput; ui: UiTheme }) {
  const { blockedReason, activeJobId, blockedRepos } = output;
  const detail = blockedDetail(output);
  return (
    <Notice ui={ui} tone="danger">
      {blockedReason === undefined ? null : <UiText ui={ui} tone="danger" bold>{blockedText(blockedReason, activeJobId)}</UiText>}
      {detail === null ? null : <UiText ui={ui} tone="danger" testID="polydesk-reset-message">{detail}</UiText>}
      {blockedRepos.map(({ repo, message }) => (
        <UiText key={repo} ui={ui} tone="danger" testID={`polydesk-reset-blocked-${repo}`}>{`${repo}：${message}`}</UiText>
      ))}
    </Notice>
  );
}
