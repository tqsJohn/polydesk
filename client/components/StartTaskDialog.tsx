// 新建分支。对话框只显示进度与重试方法，job 的收尾由页面负责。
import { type ReactNode, useId, useState } from "react";
import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { type DeskSummary, type JobSnapshot, startTaskRpc } from "../../shared/rpc";
import { useSubmit } from "../hooks/submissions";
import { isBranchRefused, typedNameError } from "../logic/branch-name";
import { startTaskFilled } from "../logic/filled";
import { blockedProblem, blockedText, thrownProblem } from "../logic/messages";
import { failedHint, isNameTaken, retryText, startTaskOutcome, startTaskProblem, type Submission, toStartTaskRequest } from "../logic/start-task";
import { Checkbox, CheckRow, Dialog, type DialogAction, Field, Notice, Outcome, UiText } from "./controls";
import { JobProgress } from "./JobProgress";
import type { DeskDialogProps } from "./types";

type StartTaskDialogProps = DeskDialogProps & {
  /** 省略时不提供「打开工作区」：从工作区的面板中打开时，用户已经在这里。由页面传入，因为 Modal 的内容中不能使用 useOpenDesk。 */
  openDesk?(desk: DeskSummary, poolId: string): Promise<void>;
};

export function StartTaskDialog({ open, onClose, pool, desk, ui, onJobStarted, openDesk }: StartTaskDialogProps): ReactNode {
  const startTask = useRpc(startTaskRpc);
  const submit = useSubmit();
  const [branchName, setBranchName] = useState("");
  const [repos, setRepos] = useState<readonly string[]>(() => pool.repos.map(({ name }) => name));
  const [submitted, setSubmitted] = useState<Submission | null>(null);
  const [output, setOutput] = useState<RpcOutput<typeof startTaskRpc> | null>(null);
  const [settled, setSettled] = useState<JobSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  async function send(submission: Submission, confirmStaleBase?: true): Promise<void> {
    setSubmitted(submission);
    setOutput(null);
    setSettled(null);
    setError(null);
    setSending(true);
    await submit(`新建分支（${desk.name}）`, async () => {
      try {
        const result = await startTask(toStartTaskRequest(desk.path, submission, confirmStaleBase));
        setOutput(result);
        if (result.jobId !== undefined) onJobStarted(result.jobId);
        return result.blockedReason === undefined ? null : blockedProblem(blockedText(result.blockedReason, result.activeJobId), result);
      } catch (failure) {
        const problem = thrownProblem(failure);
        setError(problem.text);
        return problem;
      } finally {
        setSending(false);
      }
    });
  }

  const isDone = settled?.status === "succeeded";
  const jobId = output?.jobId;
  const busy = sending || (jobId !== undefined && settled === null);
  const locked = busy || isDone;
  // 不能改的时候显示实际提交的：用本地的基准分支重试时沿用上一次的内容，而表单可能又改过
  const held = locked ? submitted : null;
  const form: Submission = held ?? { branchName: branchName.trim(), repos };
  const problem = startTaskProblem(form);
  const opened = { repos: pool.repos.map(({ name }) => name) };
  const refusal = output?.blockedReason ? blockedText(output.blockedReason, output.activeJobId) : error;
  const refusalId = useId();
  const isNameRefused = refusal !== null ? isBranchRefused(refusal) : settled !== null && isNameTaken(settled);
  const isRefused = isNameRefused && submitted?.branchName === form.branchName;
  const stale = settled !== null && startTaskOutcome(settled).needsStaleConfirm ? submitted : null;
  const toggle = (name: string): void =>
    setRepos((current) => (current.includes(name) ? current.filter((item) => item !== name) : [...current, name]));

  const retryStale: DialogAction[] = stale === null ? [] : [{
    label: "使用本地的基准分支重试", testID: "polydesk-start-confirm-stale", onPress: () => void send(stale, true), disabled: busy,
  }];
  const openActions: DialogAction[] = openDesk === undefined ? [] : [{
    kind: "primary", label: "打开工作区", testID: "polydesk-start-open-desk",
    onPress: () => {
      onClose();
      void openDesk(desk, pool.id);
    },
  }];
  return (
    <Dialog
      ui={ui}
      title={`新建分支：${desk.name}`}
      open={open}
      onClose={onClose}
      closeTestID="polydesk-start-close"
      dirty={!locked && startTaskFilled({ branchName, repos }, opened)}
      hint={problem}
      actions={isDone ? openActions : [
        ...retryStale,
        { kind: "primary", label: "新建分支", testID: "polydesk-start-submit", onPress: () => void send(form), busy, disabled: problem !== null },
      ]}
    >
      <UiText ui={ui}>先获取远端更新，再从各仓库基准分支的最新提交开始。</UiText>
      <Field
        ui={ui}
        label="新分支名"
        testID="polydesk-start-branch"
        autoFocus={!ui.compact}
        value={held?.branchName ?? branchName}
        onChangeText={setBranchName}
        disabled={locked}
        error={typedNameError(form.branchName)}
        problemId={isRefused ? refusalId : undefined}
        hint="在所选仓库中各新建一个同名分支。"
      />
      <View style={{ gap: 4 }}>
        <UiText ui={ui} size={13} bold>仓库</UiText>
        <CheckRow label="仓库">
          {pool.repos.map(({ name }) => (
            <Checkbox key={name} ui={ui} label={name} testID={`polydesk-start-repo-${name}`} checked={form.repos.includes(name)} disabled={locked} onToggle={() => toggle(name)} />
          ))}
        </CheckRow>
      </View>

      <Outcome>
        {refusal === null ? null : (
          <Notice ui={ui} id={refusalId} tone="danger">
            <UiText ui={ui} tone="danger">{refusal}</UiText>
            {output?.blockedRepos?.map(({ repo, message }) => (
              <UiText key={repo} ui={ui} size={13} tone="danger" testID={`polydesk-start-blocked-${repo}`}>{`${repo}：${message}`}</UiText>
            ))}
          </Notice>
        )}
        {jobId === undefined ? null : <JobProgress jobId={jobId} ui={ui} onSettled={setSettled} />}
        {stale === null ? null : <Notice ui={ui} tone="warning">{`使用本地的基准分支重试时，${retryText(stale)}`}</Notice>}
        {settled?.status === "failed" ? <Notice ui={ui} id={refusalId}>{failedHint(settled)}</Notice> : null}
      </Outcome>
    </Dialog>
  );
}
