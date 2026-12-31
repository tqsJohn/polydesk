import { useEffect, useRef, useState } from "react";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { type DeskSummary, dismissJobsRpc, type JobSnapshot, listPoolsRpc, poolGitStatusRpc, type PoolSummary, registerWorkspacesRpc } from "../../shared/rpc";
import { Button, Label, Notice, RefreshButton, Row, Spacer, Spinner, UiText } from "../components/controls";
import { ExpandDialog } from "../components/ExpandDialog";
import { JobCards, WorkspaceErrors } from "../components/JobCards";
import { KnowledgeSection } from "../components/KnowledgeSection";
import { OpenBranchDialog } from "../components/OpenBranchDialog";
import { type DeskPageAction, PoolCard } from "../components/PoolCard";
import { PoolFormDialog } from "../components/PoolFormDialog";
import { RemoveDialog } from "../components/RemoveDialog";
import { RepairDialog } from "../components/RepairDialog";
import { type RescueDraft, RescueSection } from "../components/RescueSection";
import { ResetDialog } from "../components/ResetDialog";
import { StartTaskDialog } from "../components/StartTaskDialog";
import { StorageSection } from "../components/StorageSection";
import { DialogLayer, UnfinishedNotices } from "../components/Submissions";
import { UnregisterDialog } from "../components/UnregisterDialog";
import { notifyDesksChanged } from "../header-buttons";
import { useAnnouncement } from "../hooks/announce";
import { SubmissionContext, useSubmissions } from "../hooks/submissions";
import { useFocusKeeper } from "../hooks/useFocusKeeper";
import { useOpenDesk } from "../hooks/useOpenDesk";
import { useResource } from "../hooks/useResource";
import { toDeskGit } from "../logic/desk-use";
import { keptTaskFiles } from "../logic/desks";
import { detailJobs, isAllDone, type JobEntry, needsWorkspaceRegister, withJob } from "../logic/jobs";
import { blockedText, errorText } from "../logic/messages";
import { restoreSidebarName, type SidebarRename } from "../logic/sidebar-name";
import { resolveUiTheme, type UiTheme } from "../theme";
import { nearestTitle } from "../web";

/** pool 是打开时的：之后重新读取时，项目或工作区可能已经不在，对话框与其中填写的内容仍要能用。 */
type OpenDialog =
  | { kind: "register" }
  | { kind: "settings"; pool: PoolSummary }
  | { kind: "unregister"; pool: PoolSummary }
  | { kind: "expand"; pool: PoolSummary }
  | { kind: "repair"; pool: PoolSummary; deskName: string }
  | { kind: "start"; pool: PoolSummary; deskName: string }
  | { kind: "open-branch"; pool: PoolSummary; deskName: string }
  | { kind: "reset"; pool: PoolSummary; deskName: string }
  | { kind: "remove"; pool: PoolSummary; deskName: string };

/** 这些操作的名称中已有项目名。 */
const NAMED: ReadonlyArray<OpenDialog["kind"]> = ["settings", "unregister"];

const NO_POOLS = "还没有多仓项目";

const MAX_WIDTH = 1200;
/** 内容比它窄时与手机用同一种排列。 */
const WIDE_CONTENT = 760;
/** 空闲书桌每行能放三张的宽度，再窄时放两张。 */
const THREE_COLUMNS = 940;

export function PolyDeskScreen({ theme, layout }: PluginScreenProps) {
  const ui = resolveUiTheme(theme, layout);
  const { compact } = layout;
  const padding = compact ? 12 : 24;
  // 宿主侧栏展开时 compact 仍为 false，内容却可能放不下，所以量实际宽度。
  // 量外框而不是内容：内容的宽度随滚动条变化，会在两种排列之间来回切换
  const [frameWidth, setFrameWidth] = useState<number | null>(null);
  const contentWidth = frameWidth === null ? null : Math.min(frameWidth, MAX_WIDTH) - padding * 2;
  const narrow = compact || (contentWidth !== null && contentWidth < WIDE_CONTENT);
  const listPools = useRpc(listPoolsRpc);
  const readGitStatus = useRpc(poolGitStatusRpc);
  const registerWorkspacesCall = useRpc(registerWorkspacesRpc);
  const dismissJobsCall = useRpc(dismissJobsRpc);
  const paseo = usePaseo();
  const openDesk = useOpenDesk();
  const [refreshKey, setRefreshKey] = useState(0);
  const { data, error, loading } = useResource(() => listPools({}), [refreshKey]);
  const pools = data?.pools ?? [];
  // 每次读到书桌列表之后再读，列表不用等它；读取期间沿用上一次的结果
  const git = useResource(async () => (data === null ? null : toDeskGit(await readGitStatus({}))), [data]);
  // 之后的自动重新读取沿用上一次的结果，这里不变，不会再念
  useAnnouncement(
    error !== null || git.error !== null || data?.registryError ? null
      : data === null ? "正在读取项目" : data.pools.length === 0 ? NO_POOLS : git.data === null ? "正在检查工作区" : "工作区检查完成",
  );
  const focusKeeper = useFocusKeeper(nearestTitle);
  const submissions = useSubmissions<OpenDialog>();
  const openDialog = submissions.open;
  /** 提示中点了「继续填写」，要放回可恢复的提交中的内容。 */
  const [rescueDraft, setRescueDraft] = useState<{ poolId: string; draft: RescueDraft } | null>(null);
  const [jobs, setJobs] = useState<readonly JobEntry[]>([]);
  const [registeringPool, setRegisteringPool] = useState<string | null>(null);
  const [workspaceErrors, setWorkspaceErrors] = useState<Record<string, string[]>>({});

  const reload = (): void => setRefreshKey((current) => current + 1);
  function changed(): void {
    reload();
    notifyDesksChanged();
  }

  /** 返回逐条失败说明，不抛错。 */
  async function registerWorkspaces(poolId: string): Promise<string[]> {
    try {
      const { blockedReason, results } = await registerWorkspacesCall({ poolId });
      const failures = results.filter(({ status }) => status === "error").map(({ desk, message }) => `${desk}：添加到 Paseo 失败，${message ?? "原因未知"}`);
      return blockedReason ? [blockedText(blockedReason), ...failures] : failures;
    } catch (failure) {
      return [errorText(failure)];
    }
  }

  // ---- job ----
  /** 用户关闭过的，重新读取时不再接上。服务端也会记下，刷新页面后不再出现；这里挡住关闭之前已经开始的读取。 */
  const dismissedJobs = useRef(new Set<string>());
  function dismissJobs(jobIds: readonly string[]): void {
    for (const jobId of jobIds) dismissedJobs.current.add(jobId);
    setJobs((current) => current.filter(({ jobId }) => !jobIds.includes(jobId)));
    dismissJobsCall({ jobIds: [...jobIds] }).catch((failure: unknown) => console.warn("[polydesk] 关闭进度卡没有记下，刷新后可能再次出现", failure));
  }
  const addJob = (poolId: string, jobId: string, more?: Pick<JobEntry, "label" | "desk" | "rename">): void =>
    setJobs((current) => withJob(current, { jobId, poolId, ...more }));
  const updateJob = (jobId: string, fields: Partial<JobEntry>): void =>
    setJobs((current) => current.map((job) => (job.jobId === jobId ? { ...job, ...fields } : job)));

  /** job 的唯一收尾处，与对话框是否还打开无关。 */
  async function settle({ jobId, poolId, rename, settled }: JobEntry, snapshot: JobSnapshot): Promise<void> {
    if (settled) return;
    const errors = needsWorkspaceRegister(snapshot) ? await registerWorkspaces(poolId) : [];
    const renameError = await restoreSidebarName(rename, snapshot, (workspaceId, title) => paseo.workspaces.ref(workspaceId).setTitle(title));
    updateJob(jobId, { settled: true, succeeded: isAllDone(snapshot), errors, renameError });
    changed();
  }

  // 页面刷新后进度卡都不在了，新建与收集也没有别处可看。接上之后，结束时才会添加到 Paseo 并更新页面
  useEffect(() => {
    for (const { id, runningJobIds = [], failedIndexJobId } of pools) {
      for (const jobId of runningJobIds) addJob(id, jobId);
      // 很快就失败的索引不会出现在进行中的里面，要另外接上，否则看不到原因
      if (failedIndexJobId !== undefined && !dismissedJobs.current.has(failedIndexJobId)) addJob(id, failedIndexJobId);
    }
  }, [data]);

  /** 有几个项目时才需要写明是哪一个。 */
  const projectName = (poolId: string): string | undefined => (pools.length > 1 ? pools.find(({ id }) => id === poolId)?.name : undefined);

  // ---- 书桌池 ----
  async function registerPoolWorkspaces(poolId: string): Promise<void> {
    setRegisteringPool(poolId);
    const errors = await registerWorkspaces(poolId);
    setWorkspaceErrors((current) => ({ ...current, [poolId]: errors }));
    setRegisteringPool(null);
    changed();
  }

  async function openDeskWorkspace(desk: DeskSummary, poolId: string): Promise<void> {
    await openDesk(desk, poolId);
    changed(); // 跳转前可能刚注册了 Workspace
  }

  function runDeskAction(action: DeskPageAction, desk: DeskSummary, pool: PoolSummary): void {
    if (action === "progress") {
      if (desk.activeJobId !== undefined) addJob(pool.id, desk.activeJobId);
    } else if (action === "recheck") {
      reload();
    } else if (action === "expand") {
      openDialog({ kind: "repair", pool, deskName: desk.name });
    } else {
      openDialog({ kind: action, pool, deskName: desk.name });
    }
  }

  /** draft 为 null 时已经放回，不再需要。 */
  function resumeRescue(poolId: string, draft: RescueDraft | null): void {
    setRescueDraft(draft === null ? null : { poolId, draft });
  }

  // ---- 对话框 ----
  function renderDialog(opened: OpenDialog, { open, onClose: close }: { open: boolean; onClose(): void }) {
    const onClose = (): void => {
      close();
      reload();
    };
    const page = { open, onClose, ui, onChanged: changed };
    if (opened.kind === "register") return <PoolFormDialog {...page} pool={null} />;
    const pool = pools.find(({ id }) => id === opened.pool.id) ?? opened.pool;
    if (opened.kind === "settings") return <PoolFormDialog {...page} pool={pool} />;
    if (opened.kind === "unregister") return <UnregisterDialog {...page} pool={pool} />;
    const onJobStarted = (jobId: string, label?: string, rename?: SidebarRename): void => addJob(pool.id, jobId, { label, rename });
    const shared = { open, onClose, pool, ui, compact, onJobStarted };
    if (opened.kind === "expand") return <ExpandDialog {...shared} />;
    const desk = [...pool.desks, ...opened.pool.desks].find(({ name }) => name === opened.deskName);
    if (!desk) return null;
    if (opened.kind === "start") return <StartTaskDialog {...shared} desk={desk} openDesk={openDeskWorkspace} />;
    if (opened.kind === "open-branch") return <OpenBranchDialog {...shared} desk={desk} openDesk={openDeskWorkspace} onFetchStarted={onJobStarted} />;
    if (opened.kind === "repair") return <RepairDialog {...shared} desk={desk} />;
    if (opened.kind === "reset") {
      const renameErrorOf = (id: string): string | undefined => jobs.find(({ jobId }) => jobId === id)?.renameError;
      return <ResetDialog {...shared} desk={desk} openDesk={openDeskWorkspace} renameErrorOf={renameErrorOf} />;
    }
    return <RemoveDialog {...shared} desk={desk} openDesk={openDeskWorkspace} />;
  }

  const renderPools = () => pools.map((pool) => (
    <PoolCard
      key={pool.id}
      pool={pool}
      git={git.data?.[pool.id] ?? {}}
      gitFailed={git.error !== null}
      ui={ui}
      columns={narrow ? 1 : contentWidth !== null && contentWidth < THREE_COLUMNS ? 2 : 3}
      refreshKey={refreshKey}
      onReload={reload}
      registering={registeringPool === pool.id}
      onExpand={() => openDialog({ kind: "expand", pool })}
      onSettings={() => openDialog({ kind: "settings", pool })}
      onUnregister={() => openDialog({ kind: "unregister", pool })}
      onRegisterWorkspaces={() => void registerPoolWorkspaces(pool.id)}
      onOpenDesk={(desk) => void openDeskWorkspace(desk, pool.id)}
      onDeskAction={(action, desk) => runDeskAction(action, desk, pool)}
      fetchJobs={detailJobs(jobs, pool.id)}
      onFetchStarted={(desk, jobId) => addJob(pool.id, jobId, { desk })}
      onFetchShown={(jobId, inDetail) => updateJob(jobId, { inDetail })}
      notice={<WorkspaceErrors ui={ui} errors={workspaceErrors[pool.id] ?? []} />}
    >
      <RescueSection
        pool={pool}
        ui={ui}
        compact={narrow}
        draft={rescueDraft?.poolId === pool.id ? rescueDraft.draft : null}
        onDraft={(draft) => resumeRescue(pool.id, draft)}
      >
        <KnowledgeSection pool={pool} ui={ui} refreshKey={refreshKey} onCollectStarted={(jobId) => addJob(pool.id, jobId)} />
      </RescueSection>
    </PoolCard>
  ));

  const registerButton = (kind: "primary" | "secondary") => (
    <Button ui={ui} kind={kind} icon="Plus" label="添加多仓项目" testID="polydesk-pool-new" onPress={() => openDialog({ kind: "register" })} />
  );
  /** 宽时在工具栏中，窄时在最后一个系统之后；还没有书桌池时改为说明之下的实心按钮。 */
  const canRegister = data !== null && !data.registryError && data.pools.length > 0;

  function renderContent() {
    if (data === null) return error === null ? <Spinner color={ui.link} /> : null;
    if (data.registryError) return <RegistryError ui={ui} {...data.registryError} />;
    const { backups } = data;
    return (
      <>
        <KeptTaskFiles ui={ui} paths={keptTaskFiles(pools)} />
        {/* job 的收尾由卡片触发，不能卸载 */}
        <JobCards
          jobs={jobs}
          ui={ui}
          projectOf={({ poolId }) => projectName(poolId)}
          onSettled={(job, snapshot) => void settle(job, snapshot)}
          onDismiss={dismissJobs}
        />
        {pools.length === 0 ? (
          <View style={{ gap: 12, maxWidth: 640 }}>
            <UiText ui={ui} size={20} bold level={1}>{NO_POOLS}</UiText>
            <UiText ui={ui}>由多个 Git 仓库组成的项目，例如前端与后端各一个仓库。添加后可以建立多个工作区，每个都有全部仓库的一份工作目录，可以同时做几个需求，互不影响。</UiText>
            <UiText ui={ui} tone="textMuted">请先准备项目根目录，其中的主工作区目录（默认 work1）放好全部仓库的完整克隆。</UiText>
            <Row>{registerButton("primary")}</Row>
          </View>
        ) : null}
        {renderPools()}
        {canRegister && narrow ? <Row>{registerButton("secondary")}</Row> : null}
        <StorageSection pools={pools} backups={backups} ui={ui} />
      </>
    );
  }

  return (
    <SubmissionContext.Provider value={submissions.page}>
      <ScrollView
        {...focusKeeper}
        style={{ flex: 1, backgroundColor: ui.surface }}
        contentContainerStyle={{ gap: 20, paddingHorizontal: padding, paddingVertical: compact ? 12 : 16, width: "100%", maxWidth: MAX_WIDTH, alignSelf: "center" }}
        onLayout={({ nativeEvent }) => setFrameWidth(nativeEvent.layout.width)}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Label ui={ui} bold>工作区</Label>
          <Spacer />
          <RefreshButton ui={ui} testID="polydesk-refresh" onPress={reload} busy={loading || git.loading} failed={error !== null || git.error !== null} />
          {canRegister && !narrow ? registerButton("secondary") : null}
        </View>
        {error === null ? null : (
          <Notice ui={ui} tone="danger">
            <UiText ui={ui} tone="danger">{`读取项目失败：${error}`}</UiText>
            <Row><Button ui={ui} label="重试" testID="polydesk-retry" onPress={reload} disabled={loading} /></Row>
          </Notice>
        )}
        {git.error === null ? null : (
          <Notice ui={ui} tone="danger">
            <UiText ui={ui} tone="danger">{`检查工作区失败：${git.error}`}</UiText>
            <Row><Button ui={ui} label="重试" testID="polydesk-git-retry" onPress={git.reload} disabled={git.loading} /></Row>
          </Notice>
        )}
        {/* 读不到数据文件时也要显示：这正是可能的原因之一 */}
        <UnfinishedNotices ui={ui} submissions={submissions} projectOf={(dialog) => (NAMED.includes(dialog.kind) || !("pool" in dialog) ? undefined : projectName(dialog.pool.id))} />
        {renderContent()}
        <DialogLayer submissions={submissions} render={renderDialog} />
      </ScrollView>
    </SubmissionContext.Provider>
  );
}

function RegistryError({ ui, path, message }: { ui: UiTheme; path: string; message: string }) {
  return (
    <Notice ui={ui} tone="danger" testID="polydesk-registry-error">
      <UiText ui={ui} tone="danger" bold level={1}>无法读取插件数据文件，已暂停所有修改操作</UiText>
      <UiText ui={ui} tone="danger">{path}</UiText>
      <UiText ui={ui} tone="danger">{message}</UiText>
      <UiText ui={ui} tone="danger">请修复该文件，然后重新加载插件</UiText>
    </Notice>
  );
}

/** 只在这里提示：清理在插件启动时进行，没有别处可以说明为什么留下。 */
function KeptTaskFiles({ ui, paths }: { ui: UiTheme; paths: readonly string[] }) {
  if (paths.length === 0) return null;
  return (
    <Notice ui={ui} tone="warning" testID="polydesk-kept-task-files">
      <UiText ui={ui} bold>旧版的任务文件没有自动删除</UiText>
      <UiText ui={ui}>PolyDesk 已去掉任务功能，这些文件不再更新。它们被手动修改过，或不是当前项目生成的，所以保留。内容可能过时，会误导 Agent：需要的请自行保存，然后删除；删除后不再提示</UiText>
      {paths.map((file) => <UiText key={file} ui={ui} size={13}>{file}</UiText>)}
    </Notice>
  );
}
