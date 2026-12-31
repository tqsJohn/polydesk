import { useState } from "react";
import { View, type ViewStyle } from "react-native";
import type { JobSnapshot } from "../../shared/rpc";
import { useAnnouncement } from "../hooks/announce";
import { isJobDone, type JobEntry, jobProblem } from "../logic/jobs";
import type { UiTheme } from "../theme";
import { Button, cardRowStyle, cardStyle, Notice, UiText } from "./controls";
import { CARD_PADDING, JobProgress, rowPadding } from "./JobProgress";

const CARD_GAP = 12;

interface JobCardsProps {
  jobs: readonly JobEntry[];
  ui: UiTheme;
  /** 所属项目的名称，只有一个项目时为 undefined。 */
  projectOf(job: JobEntry): string | undefined;
  onSettled(job: JobEntry, snapshot: JobSnapshot): void;
  onDismiss(jobIds: readonly string[]): void;
}

/**
 * 页面顶部的进度。进行中与没有全部成功的各占一张卡片，全部成功的合成一张、每个一项。
 * 书桌的详情中正在显示的只隐藏，不能不渲染：收尾由 JobProgress 的订阅触发。各项写在同一个数组中，换位置时不会重新挂载。
 */
export function JobCards({ jobs, ui, projectOf, onSettled, onDismiss }: JobCardsProps) {
  const shown = jobs.filter(({ inDetail }) => !inDetail);
  const done = shown.filter(isJobDone);
  const open = shown.filter((job) => !isJobDone(job));
  const hasHeader = done.length > 1;
  const doneTop = open.length === 0 ? 0 : CARD_GAP;
  const card = (job: JobEntry, frame: ViewStyle) => (
    <JobCard key={job.jobId} job={job} project={projectOf(job)} ui={ui} frame={frame} onSettled={(snapshot) => onSettled(job, snapshot)} onDismiss={() => onDismiss([job.jobId])} />
  );
  return (
    <View style={{ display: shown.length === 0 ? "none" : "flex" }}>
      {[
        ...jobs.filter(({ inDetail }) => inDetail).map((job) => card(job, { display: "none" })),
        ...open.map((job, index) => card(job, { ...cardStyle(ui), marginTop: index === 0 ? 0 : CARD_GAP })),
        hasHeader ? (
          <View
            key=":done"
            style={{
              flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingLeft: CARD_PADDING, paddingRight: 4, paddingVertical: rowPadding(ui),
              ...cardRowStyle(ui, true, false), marginTop: doneTop,
            }}
          >
            <UiText ui={ui} size={13} tone="textMuted">{`已完成 ${done.length} 项`}</UiText>
            <Button ui={ui} quiet label="全部清除" testID="polydesk-jobs-clear" onPress={() => onDismiss(done.map(({ jobId }) => jobId))} />
          </View>
        ) : null,
        ...done.map((job, index) => {
          const isTop = index === 0 && !hasHeader;
          return card(job, { ...cardRowStyle(ui, isTop, index === done.length - 1), marginTop: isTop ? doneTop : 0 });
        }),
      ]}
    </View>
  );
}

interface JobCardProps { job: JobEntry; project: string | undefined; ui: UiTheme; frame: ViewStyle; onSettled(snapshot: JobSnapshot): void; onDismiss(): void }

/** 任何状态都可以收起，只隐藏不卸载。默认展开，全部成功后自动收起。 */
function JobCard({ job, project, ui, frame, onSettled, onDismiss }: JobCardProps) {
  const [choice, setChoice] = useState<boolean | null>(null); // 用户改成与默认不同时才有值，改回来的仍会自动收起
  const { jobId, label, settled, renameError } = job;
  const errors = renameError === undefined ? job.errors : [...job.errors, renameError];
  const shortId = jobId.slice(0, 8);
  const isDone = isJobDone(job);
  const collapsed = choice ?? isDone;
  useAnnouncement(errors.length === 0 ? null : errors.join("。")); // 收起时提示框不显示，也要念
  const actions = (
    <View style={{ flexDirection: "row", marginRight: -10 }}>
      <Button
        ui={ui} quiet label={collapsed ? "展开" : "收起"} testID={`polydesk-job-toggle-${shortId}`} expanded={!collapsed}
        onPress={() => setChoice(collapsed === isDone ? !collapsed : null)}
      />
      {settled ? <Button ui={ui} quiet label="关闭" testID={`polydesk-job-dismiss-${shortId}`} onPress={onDismiss} /> : null}
    </View>
  );
  return (
    <View testID={`polydesk-job-${shortId}`} style={frame}>
      <JobProgress jobId={jobId} label={label} project={project} ui={ui} onSettled={onSettled} card={{ collapsed, actions, problem: jobProblem(job) }} />
      {errors.length === 0 ? null : (
        <View style={{ display: collapsed ? "none" : "flex", paddingHorizontal: CARD_PADDING, paddingVertical: 12 }}>
          <WorkspaceErrors ui={ui} errors={errors} spoken={null} />
        </View>
      )}
    </View>
  );
}

/** spoken 为 null 时由调用方念。 */
export function WorkspaceErrors({ ui, errors, spoken }: { ui: UiTheme; errors: readonly string[]; spoken?: null }) {
  if (errors.length === 0) return null;
  return (
    <Notice ui={ui} tone="danger" testID="polydesk-workspace-error" spoken={spoken}>
      {errors.map((message, index) => <UiText key={index} ui={ui} tone="danger">{message}</UiText>)}
    </Notice>
  );
}
