import { type ReactNode, useEffect, useState } from "react";
import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { deskStatusRpc, fetchAllRpc, type RepoConfig, type RepoGitStatus } from "../../shared/rpc";
import { HIDDEN, useAnnouncement } from "../hooks/announce";
import { useSubmit } from "../hooks/submissions";
import { useResource } from "../hooks/useResource";
import { behindLabel } from "../logic/desk-use";
import { healthText } from "../logic/desks";
import { blockedText, fetchTimeText, thrownProblem } from "../logic/messages";
import { describeRepo } from "../logic/status";
import type { UiTheme } from "../theme";
import { ChangeCount, ChangePairs, COMMITS, FILES } from "./ChangeCount";
import { Button, Chip, Notice, RefreshButton, Row, Spinner, UiText } from "./controls";
import { JobProgress } from "./JobProgress";

export const UNMANAGED_TEXT = "此目录不是 PolyDesk 管理的工作区";

type DeskStatus = RpcOutput<typeof deskStatusRpc>;
export type DeskStatusResource = ReturnType<typeof useResource<DeskStatus>>;

interface DeskStatusTableProps extends Omit<DeskStatusViewProps, "status" | "progress"> {
  /** 变化时重新读取。 */
  refreshKey: number;
  /** 重新读取整页，使书桌行中的汇总与表中一致。 */
  onReload(): void;
  /** 从这里发起的 fetch，没有时为 undefined。由页面保存并收尾，收起再展开后仍能看到。 */
  jobId: string | undefined;
  /** 表中正在显示这个 job 的进度，页面顶部不用再显示。 */
  onJobShown(jobId: string, shown: boolean): void;
}

/** 逐仓 Git 状态。只在打开、刷新与 job 结束后读取，不自动 fetch。 */
export function DeskStatusTable({ refreshKey, onReload, jobId, onJobShown, ...view }: DeskStatusTableProps): ReactNode {
  const status = useDeskStatus(view.workspaceDir, refreshKey);
  const progress = jobId === undefined ? null : <DetailProgress key={jobId} jobId={jobId} ui={view.ui} onShown={(shown) => onJobShown(jobId, shown)} />;
  return <DeskStatusView {...view} status={{ ...status, reload: onReload }} progress={progress} />;
}

function DetailProgress({ jobId, ui, onShown }: { jobId: string; ui: UiTheme; onShown(shown: boolean): void }) {
  useEffect(() => {
    onShown(true);
    return () => onShown(false);
  }, []);
  return <JobProgress jobId={jobId} ui={ui} silent />;
}

export function useDeskStatus(workspaceDir: string, refreshKey: number): DeskStatusResource {
  const readStatus = useRpc(deskStatusRpc);
  return useResource<DeskStatus>(() => readStatus({ workspaceDir }), [workspaceDir, refreshKey]);
}

interface DeskStatusViewProps {
  workspaceDir: string;
  /** 各子仓的主干，用于写出落后的是哪个分支；还没有读到时省略。 */
  bases?: readonly RepoConfig[];
  ui: UiTheme;
  compact: boolean;
  status: DeskStatusResource;
  onJobStarted(jobId: string): void;
  /** 从这里发起的 fetch 的进度，显示在最后。 */
  progress: ReactNode;
  /** 书桌名是整个画面的标题。 */
  isTitle?: boolean;
  /** 显示在书桌身份之下，只在书桌已纳管时出现。 */
  children?: ReactNode;
}

/** 由调用方读取状态：面板要先看结果再决定显示什么，不必为此多扫描一次。 */
export function DeskStatusView({ workspaceDir, bases = [], status, isTitle = false, ui, compact, onJobStarted, progress, children }: DeskStatusViewProps) {
  const { data, error, loading, reload } = status;
  const fetchAll = useRpc(fetchAllRpc);
  const submit = useSubmit();
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useAnnouncement(error !== null ? null : data === null ? "正在读取状态" : "状态读取完成");

  async function startFetch(deskName: string): Promise<void> {
    setStarting(true);
    setProblem(null);
    await submit(`获取远端更新（${deskName}）`, async () => {
      try {
        const result = await fetchAll({ workspaceDir });
        if (result.jobId !== undefined) {
          onJobStarted(result.jobId);
          return null;
        }
        // activeJobId 是占用书桌的 job，不是本次 fetch
        const text = result.blockedReason ? blockedText(result.blockedReason, result.activeJobId) : "无法获取远端更新，原因未知";
        setProblem(text);
        return { kind: "failed", text };
      } catch (failure) {
        const thrown = thrownProblem(failure);
        setProblem(thrown.text);
        return thrown;
      } finally {
        setStarting(false);
      }
    });
  }

  if (data === null && error === null) return <Spinner color={ui.link} />;
  return (
    <View style={{ gap: 12 }}>
      {error === null ? null : (
        <Notice ui={ui} tone="danger">{`读取状态失败：${error}${data === null ? "" : "。以下为上次读取的内容"}`}</Notice>
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: HEADER_WIDTH, minWidth: 0 }}>{data?.isManaged ? <DeskHeader status={data} ui={ui} isTitle={isTitle} /> : null}</View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {data?.isManaged ? (
            <Button ui={ui} quiet label="获取远端更新" testID="polydesk-status-fetch" onPress={() => void startFetch(data.deskName ?? "")} busy={starting} />
          ) : null}
          <RefreshButton ui={ui} testID="polydesk-status-refresh" onPress={reload} busy={loading} failed={error !== null} />
        </View>
      </View>
      {data?.isManaged ? children : null}
      {problem === null ? null : <Notice ui={ui} tone="danger">{problem}</Notice>}
      {data === null ? null : <DeskStatusBody status={data} bases={bases} ui={ui} compact={compact} />}
      {progress}
    </View>
  );
}

/** 上次获取的时间放得下一行的宽度，再窄时按钮换到下一行。 */
const HEADER_WIDTH = 230;

interface DeskHeaderProps { status: DeskStatus; ui: UiTheme; isTitle: boolean }

function DeskHeader({ status: { deskName = "", health, healthDetail, lastFetchAt, repos }, ui, isTitle }: DeskHeaderProps) {
  return (
    <View style={{ gap: 2 }}>
      <Row>
        <UiText ui={ui} size={15} bold level={isTitle ? 1 : undefined} testID="polydesk-status-desk">{deskName}</UiText>
        {health ? <UiText ui={ui} size={13} tone="textMuted" testID="polydesk-status-health">{healthText(health, repos)}</UiText> : null}
      </Row>
      {healthDetail ? <UiText ui={ui} size={12} tone="textMuted">{healthDetail}</UiText> : null}
      <UiText ui={ui} size={12} tone="textMuted" testID="polydesk-status-fetched-at">
        {`上次获取远端更新：${fetchTimeText(lastFetchAt, new Date())}`}
      </UiText>
    </View>
  );
}

interface DeskStatusBodyProps { status: DeskStatus; bases: readonly RepoConfig[]; ui: UiTheme; compact: boolean }

function DeskStatusBody({ status: { registryError, isManaged, deskName = "", warnings, repos }, bases, ui, compact }: DeskStatusBodyProps) {
  // registry 不可读时 isManaged 同样是 false，不代表没有纳管
  if (registryError) return <RegistryErrorNotice ui={ui} testID="polydesk-status-registry-error" {...registryError} />;
  if (!isManaged) return <UiText ui={ui}>{UNMANAGED_TEXT}</UiText>;
  return (
    <>
      {warnings.map((warning) => <Notice key={warning} ui={ui} tone="warning">{warning}</Notice>)}
      <RepoTable deskName={deskName} repos={repos} behindName={behindLabel(bases)} ui={ui} compact={compact} />
    </>
  );
}

/** 六列放得下的宽度。桌面的 Explorer 可能很窄，所以量实际宽度。 */
const TABLE_WIDTH = 750;
const COLUMNS = { repo: { width: 120 }, branch: { flex: 1, minWidth: 0 }, count: { width: 84 }, behind: { width: 96 }, remote: { width: 150 } } as const;

interface RepoTableProps { deskName: string; repos: readonly RepoGitStatus[]; /** 落后主干一列的名称。 */ behindName: string; ui: UiTheme; compact: boolean }

/** 放不下六列时没有列名一行，列名写在各格中。 */
function RepoTable({ deskName, repos, behindName, ui, compact }: RepoTableProps) {
  const [width, setWidth] = useState<number | null>(null);
  const stacked = compact || (width !== null && width < TABLE_WIDTH);
  return (
    <View role="table" accessibilityLabel={`${deskName} 的仓库状态`} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      {stacked ? null : (
        <View role="row" style={{ flexDirection: "row", gap: 12, paddingBottom: 6 }}>
          <View role="columnheader" style={COLUMNS.repo}><UiText ui={ui} size={13} tone="textMuted">仓库</UiText></View>
          <View role="columnheader" style={COLUMNS.branch}><UiText ui={ui} size={13} tone="textMuted">分支</UiText></View>
          <View role="columnheader" style={COLUMNS.count}><UiText ui={ui} size={13} tone="textMuted">未提交</UiText></View>
          <View role="columnheader" style={COLUMNS.count}><UiText ui={ui} size={13} tone="textMuted">未推送</UiText></View>
          <View role="columnheader" style={COLUMNS.behind}><UiText ui={ui} size={13} tone="textMuted">{behindName}</UiText></View>
          <View role="columnheader" style={COLUMNS.remote}><UiText ui={ui} size={13} tone="textMuted">远端</UiText></View>
        </View>
      )}
      {repos.map((repo) => <RepoRow key={repo.repo} status={repo} behindName={behindName} ui={ui} stacked={stacked} />)}
    </View>
  );
}

/** 看得出是哪一列、只有读屏需要的列名。 */
const ColumnName = ({ ui, children }: { ui: UiTheme; children: string }) => <View style={HIDDEN}><UiText ui={ui} lines={1}>{children}</UiText></View>;

/** 没有读到状态时，原因占去名称以外的五列。React Native 的类型中没有 aria-colspan，所以展开。 */
const REST_OF_ROW = { role: "cell", "aria-colspan": 5 } as const;

function RepoRow({ status, behindName, ui, stacked }: { status: RepoGitStatus; behindName: string; ui: UiTheme; stacked: boolean }) {
  const { branch, uncommitted, unpushed, behindBase, remote, operations, failed } = describeRepo(status);
  const name = <UiText ui={ui} bold>{status.repo}</UiText>;
  const failure = failed === null ? null : <UiText ui={ui} size={13} tone="danger">{failed}</UiText>;
  const branchCell = (
    <View style={{ alignItems: "flex-start", gap: 4 }}>
      <Chip ui={ui} link icon="GitBranch" label={branch} />
      {operations === null ? null : <UiText ui={ui} size={13}>{operations}</UiText>}
    </View>
  );
  const remoteCell = <UiText ui={ui} size={13} tone="textMuted">{remote}</UiText>;
  const behindCell = <ChangeCount ui={ui} count={behindBase ?? undefined} unit={COMMITS} none={behindBase === null ? "未知" : undefined} />;
  const testID = `polydesk-status-row-${status.repo}`;
  const line = { borderTopWidth: 1, borderTopColor: ui.border } as const;
  if (stacked) {
    return (
      <View role="row" testID={testID} style={{ gap: 4, paddingVertical: 10, ...line }}>
        <View role="rowheader">{name}</View>
        {failure === null ? (
          <>
            <View role="cell"><ColumnName ui={ui}>分支</ColumnName>{branchCell}</View>
            <ChangePairs ui={ui} uncommitted={uncommitted} unpushed={unpushed} inTable />
            <View role="cell" style={{ flexDirection: "row", gap: 6 }}><UiText ui={ui} size={13} tone="textMuted">{behindName}</UiText>{behindCell}</View>
            <View role="cell" style={{ flexDirection: "row", gap: 6 }}><UiText ui={ui} size={13} tone="textMuted">远端</UiText>{remoteCell}</View>
          </>
        ) : <View {...REST_OF_ROW}>{failure}</View>}
      </View>
    );
  }
  return (
    <View role="row" testID={testID} style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 8, ...line }}>
      <View role="rowheader" style={COLUMNS.repo}>{name}</View>
      {failure === null ? (
        <>
          <View role="cell" style={COLUMNS.branch}>{branchCell}</View>
          <View role="cell" style={COLUMNS.count}><ChangeCount ui={ui} count={uncommitted} unit={FILES} /></View>
          <View role="cell" style={COLUMNS.count}><ChangeCount ui={ui} count={unpushed} unit={COMMITS} /></View>
          <View role="cell" style={COLUMNS.behind}>{behindCell}</View>
          <View role="cell" style={COLUMNS.remote}>{remoteCell}</View>
        </>
      ) : <View {...REST_OF_ROW} style={COLUMNS.branch}>{failure}</View>}
    </View>
  );
}

export function RegistryErrorNotice({ ui, path, message, testID }: { ui: UiTheme; path: string; message: string; testID: string }) {
  return (
    <Notice ui={ui} tone="danger" testID={testID}>
      <UiText ui={ui} tone="danger" bold>无法读取插件数据文件，已暂停所有修改操作</UiText>
      <UiText ui={ui} tone="danger">{path}</UiText>
      <UiText ui={ui} tone="danger">{message}</UiText>
      <UiText ui={ui} tone="danger">请修复该文件，然后重新加载插件</UiText>
    </Notice>
  );
}
