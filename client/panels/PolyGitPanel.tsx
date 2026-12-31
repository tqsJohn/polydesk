import { useState } from "react";
import type { RpcOutput } from "@getpaseo/plugin";
import { usePaseo, useRpc, useWorkspace } from "@getpaseo/plugin/client";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { type DeskSummary, type JobSnapshot, listPoolsRpc, type PoolSummary } from "../../shared/rpc";
import { Button, Notice, Row, UiText } from "../components/controls";
import { DeskStatusView, RegistryErrorNotice, UNMANAGED_TEXT, useDeskStatus } from "../components/DeskStatusTable";
import { DeskUseBar } from "../components/DeskUseBar";
import { JobProgress } from "../components/JobProgress";
import { KnowledgeSection } from "../components/KnowledgeSection";
import { OpenBranchDialog } from "../components/OpenBranchDialog";
import { ResetDialog } from "../components/ResetDialog";
import { StartTaskDialog } from "../components/StartTaskDialog";
import { DialogLayer, UnfinishedNotices } from "../components/Submissions";
import { SubmissionContext, useSubmissions } from "../hooks/submissions";
import { useFocusKeeper } from "../hooks/useFocusKeeper";
import { useResource } from "../hooks/useResource";
import { type DeskStatus, panelNextStep } from "../logic/desk-bar";
import type { JobEntry } from "../logic/jobs";
import { restoreSidebarName, type SidebarRename } from "../logic/sidebar-name";
import { resolveUiTheme, type UiTheme } from "../theme";
import { nearestTitle } from "../web";

const SCREEN_ID = "polydesk"; // 与 index.client.tsx 中注册的书桌池页一致

/** 当前书桌的逐仓 Git 状态与操作。 */
export function PolyGitPanel({ workspaceId, theme, layout, openScreen }: PluginWorkspacePanelProps) {
  const ui = resolveUiTheme(theme, layout);
  const { compact } = layout;
  const directory = useWorkspace(workspaceId, (workspace) => workspace.directory);
  const focusKeeper = useFocusKeeper(nearestTitle);
  return (
    <ScrollView
      {...focusKeeper}
      style={{ flex: 1, backgroundColor: ui.surface }}
      contentContainerStyle={{ gap: 16, padding: compact ? 12 : 16, width: "100%", maxWidth: 1080 }}
    >
      {directory === null ? (
        <UiText ui={ui}>正在读取工作区目录</UiText>
      ) : (
        // 换到另一个 Workspace 时重新挂载，否则会短暂显示上一张书桌的状态
        <DeskPanel key={workspaceId} workspaceDir={directory} ui={ui} compact={compact} onOpenPools={() => openScreen({ screenId: SCREEN_ID })} />
      )}
    </ScrollView>
  );
}

interface DeskPanelProps { workspaceDir: string; ui: UiTheme; compact: boolean; onOpenPools(): void }

/** 都取自打开时：刷新之后项目与工作区可能已经不在，而对话框与其中填写的内容仍要能用。 */
interface DeskDialog { pool: PoolSummary; desk: DeskSummary; action: DeskAction }
type DeskAction = "start" | "open-branch" | "reset";

/** 从面板发起的 job，也由面板收尾。 */
type PanelJob = Pick<JobEntry, "jobId" | "rename" | "renameError">;

function DeskPanel({ workspaceDir, ui, compact, onOpenPools }: DeskPanelProps) {
  const [refreshKey, setRefreshKey] = useState(0);
  const status = useDeskStatus(workspaceDir, refreshKey);
  const isManaged = status.data?.isManaged === true;
  const listPools = useRpc(listPoolsRpc);
  const pools = useResource(async () => (isManaged ? listPools({}) : null), [isManaged, refreshKey]);
  const [fetchJobId, setFetchJobId] = useState<string | null>(null);
  const [job, setJob] = useState<PanelJob | null>(null);
  const paseo = usePaseo();
  const submissions = useSubmissions<DeskDialog>();
  /** 同时重新读取状态、书桌池与待审条数。 */
  const refresh = (): void => setRefreshKey((current) => current + 1);

  async function settle(snapshot: JobSnapshot): Promise<void> {
    refresh();
    if (job?.rename === undefined) return;
    const { jobId, rename } = job;
    setJob({ jobId }); // 进度重新挂载时会再收尾一次，那时用户可能又改了名称
    const renameError = await restoreSidebarName(rename, snapshot, (workspaceId, title) => paseo.workspaces.ref(workspaceId).setTitle(title));
    setJob((current) => (current?.jobId === jobId ? { jobId, renameError } : current));
  }

  function renderDialog(opened: DeskDialog, shell: { open: boolean; onClose(): void }) {
    const pool = pools.data?.pools.find(({ id }) => id === opened.pool.id) ?? opened.pool;
    const desk = pool.desks.find(({ name }) => name === opened.desk.name) ?? opened.desk;
    const onJobStarted = (jobId: string, _label?: string, rename?: SidebarRename): void => setJob({ jobId, rename });
    const shared = { ...shell, pool, desk, ui, compact, onJobStarted };
    switch (opened.action) {
      case "start":
        return <StartTaskDialog {...shared} />;
      case "open-branch":
        return <OpenBranchDialog {...shared} onFetchStarted={setFetchJobId} />;
      case "reset":
        return <ResetDialog {...shared} renameErrorOf={(id) => (job?.jobId === id ? job.renameError : undefined)} />;
    }
  }

  function renderContent() {
    const { data, error, loading, reload } = status;
    if (data !== null && !data.isManaged) {
      const { registryError } = data;
      return (
        <>
          {error === null ? null : <Notice ui={ui} tone="danger">{`读取状态失败：${error}`}</Notice>}
          {/* registry 不可读时 isManaged 同样是 false，不代表没有纳管 */}
          {registryError ? (
            <RegistryErrorNotice ui={ui} testID="polydesk-panel-registry-error" {...registryError} />
          ) : (
            <UiText ui={ui} level={1} testID="polydesk-panel-unmanaged">{UNMANAGED_TEXT}</UiText>
          )}
          <Row>
            {registryError ? null : <Button ui={ui} kind="primary" label="打开 PolyDesk 页面" testID="polydesk-panel-open-pools" onPress={onOpenPools} />}
            <Button ui={ui} label="刷新" testID="polydesk-panel-reload" onPress={reload} busy={loading} />
          </Row>
        </>
      );
    }
    return (
      <DeskStatusView
        isTitle
        workspaceDir={workspaceDir}
        bases={pools.data?.pools.find(({ id }) => id === data?.poolId)?.repos}
        status={{ ...status, reload: refresh }}
        ui={ui}
        compact={compact}
        onJobStarted={setFetchJobId}
        progress={fetchJobId === null ? null : <JobProgress jobId={fetchJobId} ui={ui} onSettled={refresh} />}
      >
        {data === null ? null : (
          <DeskActions status={data} pools={pools} job={job} ui={ui} refreshKey={refreshKey} onRefresh={refresh} onSettled={(snapshot) => void settle(snapshot)} onOpen={submissions.open} />
        )}
      </DeskStatusView>
    );
  }

  return (
    <SubmissionContext.Provider value={submissions.page}>
      <UnfinishedNotices ui={ui} submissions={submissions} />
      {renderContent()}
      <DialogLayer submissions={submissions} render={renderDialog} />
    </SubmissionContext.Provider>
  );
}

interface DeskActionsProps {
  status: DeskStatus;
  /** 没有读到时 data 为 null。 */
  pools: ReturnType<typeof useResource<RpcOutput<typeof listPoolsRpc> | null>>;
  /** 从这里发起的操作，对话框关闭之后显示进度。 */
  job: PanelJob | null;
  ui: UiTheme;
  refreshKey: number;
  onRefresh(): void;
  onSettled(snapshot: JobSnapshot): void;
  onOpen(dialog: DeskDialog): void;
}

function DeskActions({ status, pools: { data, error, loading, reload }, job, ui, refreshKey, onRefresh, onSettled, onOpen }: DeskActionsProps) {
  const { poolId, deskName, isMain } = status;
  const pool = data?.pools.find(({ id }) => id === poolId);
  const desk = pool?.desks.find(({ name }) => name === deskName);

  function open(action: DeskAction): void {
    if (pool && desk) onOpen({ pool, desk, action });
  }

  const next = pool ? panelNextStep(status, pool.repos) : null;
  return (
    <>
      {pool ? <DeskUseBar status={status} pool={pool} ui={ui} /> : null}
      <Row>
        <Button ui={ui} kind={next === "start" ? "primary" : "secondary"} label="新建分支" testID="polydesk-panel-start" onPress={() => open("start")} disabled={!desk} />
        {isMain ? null : <Button ui={ui} label="打开已有分支" testID="polydesk-panel-open-branch" onPress={() => open("open-branch")} disabled={!desk} />}
        {isMain ? null : <Button ui={ui} label="重置" testID="polydesk-panel-reset" onPress={() => open("reset")} disabled={!desk} />}
      </Row>
      {pool ? <KnowledgeSection pool={pool} ui={ui} refreshKey={refreshKey} onSynced={onRefresh} /> : null}
      {error === null ? null : (
        <Notice ui={ui} tone="danger">
          <UiText ui={ui} tone="danger">{`读取项目失败：${error}`}</UiText>
          <Row><Button ui={ui} label="重试" testID="polydesk-panel-retry" onPress={reload} disabled={loading} /></Row>
        </Notice>
      )}
      {job === null ? null : <JobProgress jobId={job.jobId} ui={ui} onSettled={onSettled} />}
      {job?.renameError === undefined ? null : <Notice ui={ui} tone="warning" testID="polydesk-panel-rename-error">{job.renameError}</Notice>}
    </>
  );
}
