// 打开已有分支：继续开发，或只看不改。选定后先检查各仓库，逐仓写出结果；对话框只显示进度与重试方法，job 的收尾由页面负责。
import { type ReactNode, useRef, useState } from "react";
import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { type DeskSummary, fetchAllRpc, type JobSnapshot, listBranchesRpc, type OpenBranchRepo, openBranchRpc } from "../../shared/rpc";
import { useAnnouncement } from "../hooks/announce";
import { useSubmit } from "../hooks/submissions";
import { useResource } from "../hooks/useResource";
import { trunkBranch } from "../logic/desk-use";
import { openBranchFilled } from "../logic/filled";
import { blockedProblem, blockedText, thrownProblem } from "../logic/messages";
import {
  branchRows, type CheckState, filterRows, listText, localOnlyRepos, openBranchProblem, type OpenSubmission, type Purpose, repoResultText, reposWithBranch, retryText,
  toOpenBranchRequest,
} from "../logic/open-branch";
import { startTaskOutcome } from "../logic/start-task";
import type { UiTheme } from "../theme";
import { Button, cardRowStyle, Choices, Dialog, type DialogAction, Field, Notice, Outcome, Row, Spinner, UiText, Waiting } from "./controls";
import { JobProgress } from "./JobProgress";
import type { DeskDialogProps } from "./types";

type OpenBranchDialogProps = DeskDialogProps & {
  /** 省略时不提供「打开工作区」，见 StartTaskDialog。 */
  openDesk?(desk: DeskSummary, poolId: string): Promise<void>;
  /** 对话框中发起的「获取远端更新」，关闭之后由页面显示进度并刷新。 */
  onFetchStarted(jobId: string): void;
};

/** 按住方向键会连续改选，停下来才检查。 */
const CHECK_DELAY_MS = 200;

type OpenBranchOutput = RpcOutput<typeof openBranchRpc>;

const PURPOSES: ReadonlyArray<{ key: Purpose; label: string; detail: string; testID: string }> = [
  { key: "develop", label: "继续开发", detail: "可以提交与推送", testID: "polydesk-open-purpose-develop" },
  { key: "view", label: "只看不改", detail: "审查别人的分支", testID: "polydesk-open-purpose-view" },
];

export function OpenBranchDialog({ open, onClose, pool, desk, ui, onJobStarted, openDesk, onFetchStarted }: OpenBranchDialogProps): ReactNode {
  const listBranches = useRpc(listBranchesRpc);
  const openBranch = useRpc(openBranchRpc);
  const fetchAll = useRpc(fetchAllRpc);
  const submit = useSubmit();
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [purpose, setPurpose] = useState<Purpose>("develop");

  // ---- 获取远端更新 ----
  const [fetching, setFetching] = useState(false);
  const [fetchJobId, setFetchJobId] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // ---- 提交 ----
  const [submitted, setSubmitted] = useState<OpenSubmission | null>(null);
  /** 提交时各仓库的检查结果。 */
  const [confirmed, setConfirmed] = useState<readonly OpenBranchRepo[]>([]);
  const [output, setOutput] = useState<OpenBranchOutput | null>(null);
  const [settled, setSettled] = useState<JobSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const jobId = output?.jobId;
  const isDone = settled?.status === "succeeded";
  const busy = sending || (jobId !== undefined && settled === null);
  const locked = busy || isDone;

  const list = useResource(() => listBranches({ workspaceDir: desk.path }), [desk.path]);
  const repos = list.data?.repos ?? [];
  const now = new Date();
  const held = locked ? submitted : null; // 提交之后显示提交的内容：可能是重试上一次的
  const shownPurpose = held?.purpose ?? purpose;
  const rows = branchRows(repos, shownPurpose, now);
  // 改为继续开发，或重新读取之后，选中的可能已不能选
  const branch = rows.some(({ name, disabled }) => name === picked && !disabled) ? picked : null;
  const listed = filterRows(rows, filter, held?.branchName ?? branch);
  const localOnly = localOnlyRepos(repos);

  /** 结果与所选的一起返回：换了选择之后，迟到的旧结果不会被当成新的。获取更新期间工作区是忙的，等它结束再检查。 */
  const wanted = useRef("");
  const checking = useResource(async () => {
    const key = JSON.stringify([branch, purpose, fetching, locked]);
    wanted.current = key;
    if (branch === null || fetching || locked) return null;
    await new Promise((resolve) => setTimeout(resolve, CHECK_DELAY_MS));
    if (wanted.current !== key) return null; // 已经改选，这一次的结果不会采用
    return { branch, purpose, result: await openBranch({ workspaceDir: desk.path, branchName: branch, purpose }) };
  }, [branch, purpose, fetching, locked]);
  const checked = !checking.loading && checking.error === null && checking.data?.branch === branch && checking.data.purpose === purpose ? checking.data.result : null;
  const check: CheckState = checking.error !== null && !checking.loading ? "refused" : checked === null ? "waiting" : checked.ok ? "ready" : "refused";
  useAnnouncement(branch !== null && !locked && check === "ready" ? "检查完成" : null);

  function recheck(): void {
    list.reload();
    checking.reload();
  }

  async function startFetch(): Promise<void> {
    setFetching(true);
    setFetchJobId(null);
    setFetchError(null);
    const failed = (text: string): void => {
      setFetchError(text);
      setFetching(false);
    };
    await submit(`获取远端更新（${desk.name}）`, async () => {
      try {
        const result = await fetchAll({ workspaceDir: desk.path });
        if (result.jobId !== undefined) {
          setFetchJobId(result.jobId);
          onFetchStarted(result.jobId);
          return null;
        }
        const text = result.blockedReason ? blockedText(result.blockedReason, result.activeJobId) : "无法获取远端更新，原因未知";
        failed(text);
        return { kind: "failed", text };
      } catch (failure) {
        const thrown = thrownProblem(failure);
        failed(thrown.text);
        return thrown;
      }
    });
  }

  async function send(submission: OpenSubmission, confirmStaleBase?: true): Promise<void> {
    setSubmitted(submission);
    setOutput(null);
    setSettled(null);
    setError(null);
    setSending(true);
    await submit(`打开已有分支（${desk.name}）`, async () => {
      try {
        const result = await openBranch(toOpenBranchRequest(desk.path, submission, confirmStaleBase));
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

  function settle(snapshot: JobSnapshot): void {
    setSettled(snapshot);
    list.reload(); // 执行时获取过远端更新，分支与占用都可能变了
  }

  const shownRepos = held === null ? (checked?.repos ?? []) : confirmed;
  const shownBlocked = held === null ? (checked?.blockedRepos ?? []) : [];
  const problem = fetching ? "正在获取远端更新" : openBranchProblem({ branch, check });
  const refusal = output?.blockedReason ? blockedText(output.blockedReason, output.activeJobId) : error;
  const stale = settled !== null && startTaskOutcome(settled).needsStaleConfirm ? submitted : null;
  const baseOf = (repo: string): string => trunkBranch(pool.repos.find(({ name }) => name === repo)?.defaultRef) ?? "基准分支";

  const actions: DialogAction[] = isDone
    ? openDesk === undefined ? [] : [{
        kind: "primary", label: "打开工作区", testID: "polydesk-open-open-desk",
        onPress: () => {
          onClose();
          void openDesk(desk, pool.id);
        },
      }]
    : [
        ...(stale === null ? [] : [{ label: "使用本地的基准分支重试", testID: "polydesk-open-confirm-stale", onPress: () => void send(stale, true), disabled: busy || fetching }]),
        {
          kind: "primary", label: "打开分支", testID: "polydesk-open-submit", busy, disabled: problem !== null,
          onPress: () => {
            const results = checked?.repos ?? [];
            if (branch === null) return;
            setConfirmed(results);
            void send({ branchName: branch, purpose, expectedRepos: reposWithBranch(results) });
          },
        },
      ];

  function renderList() {
    if (list.data === null) return list.error === null ? <Waiting ui={ui} label="正在读取分支" /> : null;
    return (
      <>
        {listed.shown.length === 0 ? null : (
          <Choices
            ui={ui}
            joined
            label="分支"
            items={listed.shown.map(({ name, detail, disabled }) => ({ key: name, label: name, detail, disabled, testID: `polydesk-open-branch-${name}` }))}
            selected={held?.branchName ?? branch ?? undefined}
            onSelect={setPicked}
            disabled={locked}
          />
        )}
        <Row>
          <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 220 }}>
            <UiText ui={ui} size={13} tone="textMuted" testID="polydesk-open-list-text">{listText(listed, rows.length, list.data.lastFetchAt, now)}</UiText>
          </View>
          <Button ui={ui} quiet label="获取远端更新" testID="polydesk-open-fetch" onPress={() => void startFetch()} busy={fetching} disabled={locked} />
        </Row>
        {localOnly.length === 0 ? null : <UiText ui={ui} size={13} tone="textMuted">{`${localOnly.join("、")} 只列出本地分支，没有获取远端更新`}</UiText>}
      </>
    );
  }

  /** 读取列表或获取更新时的问题。 */
  function renderListProblems() {
    const unread = repos.filter(({ checkMessage }) => checkMessage !== undefined);
    const reason = list.error ?? (list.data?.blockedReason ? blockedText(list.data.blockedReason) : null);
    return (
      <>
        {fetchError === null ? null : <Notice ui={ui} tone="danger">{`获取远端更新失败：${fetchError}`}</Notice>}
        {fetchJobId === null ? null : (
          <JobProgress
            jobId={fetchJobId}
            ui={ui}
            onSettled={({ status }) => {
              setFetching(false);
              if (status === "succeeded") setFetchJobId(null);
              list.reload();
            }}
          />
        )}
        {reason === null && unread.length === 0 ? null : (
          <Notice ui={ui} tone="danger">
            <UiText ui={ui} tone="danger">{reason === null ? "有仓库读不到分支，没有列出" : `读取分支失败：${reason}`}</UiText>
            {unread.map(({ repo, checkMessage }) => <UiText key={repo} ui={ui} size={13} tone="danger">{`${repo}：${checkMessage}`}</UiText>)}
            <Row><Button ui={ui} label="重新读取" testID="polydesk-open-reload" onPress={list.reload} busy={list.loading} /></Row>
          </Notice>
        )}
      </>
    );
  }

  function renderRepos() {
    if (branch === null && held === null) return null;
    const results = pool.repos.flatMap(({ name }) => {
      const blocked = shownBlocked.find(({ repo }) => repo === name);
      const result = shownRepos.find(({ repo }) => repo === name);
      if (blocked) return [{ name, text: blocked.message, isBlocked: true }];
      return result ? [{ name, text: repoResultText(result, held?.branchName ?? branch ?? "", baseOf(name)), isBlocked: false }] : [];
    });
    // 逐仓的原因已写在各行，这里只写不属于某个仓库的
    const reason = held !== null ? null : checking.error ?? (checked?.blockedReason && shownBlocked.length === 0 ? blockedText(checked.blockedReason, checked.activeJobId) : null);
    return (
      <View style={{ gap: 6 }}>
        <UiText ui={ui} size={13} bold>各仓库</UiText>
        {held === null && check === "waiting" ? <Waiting ui={ui} label={fetching ? "获取远端更新之后再检查各仓库" : "正在检查各仓库"} /> : <RepoResults rows={results} ui={ui} />}
        {reason === null || check === "waiting" ? null : (
          <Notice ui={ui} tone="danger">
            <UiText ui={ui} tone="danger">{reason}</UiText>
          </Notice>
        )}
        {held === null && check === "refused" ? <Row><Button ui={ui} label="重新检查" testID="polydesk-open-recheck" onPress={recheck} /></Row> : null}
        {held === null && check === "ready" ? <UiText ui={ui} size={13} tone="textMuted">打开时会先获取远端更新。</UiText> : null}
      </View>
    );
  }

  return (
    <Dialog
      ui={ui}
      title={`打开已有分支：${desk.name}`}
      open={open}
      onClose={onClose}
      closeTestID="polydesk-open-close"
      dirty={!locked && openBranchFilled({ branch, purpose })}
      hint={locked ? null : problem}
      actions={actions}
    >
      <View style={{ gap: 8 }}>
        <Field ui={ui} label="分支" testID="polydesk-open-filter" autoFocus={!ui.compact} value={filter} onChangeText={setFilter} placeholder="输入分支名筛选" disabled={locked} />
        {renderList()}
        {renderListProblems()}
      </View>
      <View style={{ gap: 6 }}>
        <UiText ui={ui} size={13} bold>用途</UiText>
        <Choices ui={ui} label="用途" items={PURPOSES} selected={shownPurpose} onSelect={(key) => setPurpose(key)} disabled={locked} />
      </View>
      {renderRepos()}
      {shownPurpose === "view" ? <UiText ui={ui} size={13} tone="textMuted">看完后点「重置」，工作区就能再用。</UiText> : null}

      <Outcome>
        {refusal === null ? null : (
          <Notice ui={ui} tone="danger">
            <UiText ui={ui} tone="danger">{refusal}</UiText>
            {output?.blockedRepos?.map(({ repo, message }) => <UiText key={repo} ui={ui} size={13} tone="danger">{`${repo}：${message}`}</UiText>)}
          </Notice>
        )}
        {jobId === undefined ? null : <JobProgress jobId={jobId} ui={ui} onSettled={settle} />}
        {stale === null ? null : (
          <Notice ui={ui} tone="warning">{`使用本地的基准分支重试时，${retryText(stale)}`}</Notice>
        )}
        {settled?.status === "failed" && stale === null && check === "ready" ? <Notice ui={ui}>已重新检查，核对「各仓库」后可以再次打开</Notice> : null}
      </Outcome>
    </Dialog>
  );
}

/** 每个仓库一行：名称与打开之后的结果，或不能打开的原因。 */
function RepoResults({ rows, ui }: { rows: ReadonlyArray<{ name: string; text: string; isBlocked: boolean }>; ui: UiTheme }) {
  return (
    <View>
      {rows.map(({ name, text, isBlocked }, index) => (
        <View
          key={name}
          testID={`polydesk-open-repo-${name}`}
          style={{
            flexDirection: "row", flexWrap: "wrap", columnGap: 12, paddingHorizontal: 12, paddingVertical: 8,
            ...cardRowStyle(ui, index === 0, index === rows.length - 1), boxShadow: undefined,
          }}
        >
          <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 140, minWidth: 0 }}><UiText ui={ui}>{name}</UiText></View>
          <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 220, minWidth: 0 }}><UiText ui={ui} tone={isBlocked ? "danger" : "textMuted"}>{text}</UiText></View>
        </View>
      ))}
    </View>
  );
}
