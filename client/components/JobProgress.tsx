import { Fragment, type ReactNode } from "react";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Platform, Text, type TextStyle, View, type ViewStyle } from "react-native";
import type { JobSnapshot } from "../../shared/rpc";
import { useAnnouncement } from "../hooks/announce";
import { useJobWatch } from "../hooks/useJobWatch";
import { isAllDone, type JobLine, type JobOutcome, type JobReport, jobReport, type JobRow, jobSpeech, jobTitle } from "../logic/jobs";
import { blockedText, confirmText, fetchTimeText } from "../logic/messages";
import type { UiTheme } from "../theme";
import { Notice, Row, Spinner, type Tone, UiText } from "./controls";

interface JobProgressProps {
  jobId: string;
  ui: UiTheme;
  /** 用户点的操作的名称，见 jobReport。 */
  label?: string;
  /** 所属的项目，见 jobReport。 */
  project?: string;
  onSettled?(snapshot: JobSnapshot): void;
  /** 显示为页面顶部的卡片，省略时明细自己带边框。 */
  card?: JobCardOptions;
  /** 同一个 job 在页面顶部也有，由那边念。 */
  silent?: boolean;
}

interface JobCardOptions {
  /** 只显示标题。明细仍在，只是隐藏；收起时也不能卸载本组件：收尾由它的订阅触发。 */
  collapsed: boolean;
  /** 显示在标题行的最右。 */
  actions: ReactNode;
  /** job 结束之后的步骤没有成功，收起时写在标题之后。 */
  problem: string | null;
}

/** 卡片中内容与边框的距离，表格的底色与分隔线则贴着边框。 */
export const CARD_PADDING = 14;

/** 触屏上的按钮已有足够的高度，不再加内边距。 */
export const rowPadding = (ui: UiTheme): number => (ui.compact ? 0 : 4);

const RESULT_ICON = {
  succeeded: { name: "CircleCheck", tone: "success" }, failed: { name: "CircleAlert", tone: "danger" }, lost: { name: "TriangleAlert", tone: "warning" },
} as const;

export function JobProgress({ jobId, ui, label, project, onSettled, card, silent = false }: JobProgressProps) {
  const { snapshot, reconnecting } = useJobWatch(jobId, onSettled);
  const report = snapshot === null ? null : jobReport(snapshot, label, project);
  const speech = silent ? null : jobSpeech(snapshot, reconnecting, label, project);
  const heading = <JobHeading snapshot={snapshot} report={report} ui={ui} reconnecting={reconnecting} card={card} speech={speech} />;
  return (
    <View style={{ gap: card ? 0 : 8 }}>
      {card === undefined ? heading : (
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: CARD_PADDING, paddingVertical: rowPadding(ui) }}>
          <View style={{ flex: 1, minWidth: 0 }}>{heading}</View>
          {card.actions}
        </View>
      )}
      {snapshot === null || report === null ? null : (
        <View style={{ gap: card ? 0 : 8, display: card?.collapsed ? "none" : "flex" }}>
          <JobNotices snapshot={snapshot} ui={ui} style={card && { paddingHorizontal: CARD_PADDING, paddingBottom: 10 }} />
          <JobTable report={report} ui={ui} inCard={card !== undefined} />
        </View>
      )}
    </View>
  );
}

/** 一行放得下就不拆开，放不下的长名称仍会折行。React Native 的类型中没有 inline-block，只用于 Web 端。 */
const WHOLE = (Platform.OS === "web" ? { display: "inline-block", maxWidth: "100%" } : {}) as unknown as TextStyle;

interface JobHeadingProps {
  snapshot: JobSnapshot | null;
  report: JobReport | null;
  ui: UiTheme;
  reconnecting: boolean;
  card: JobCardOptions | undefined;
  speech: string | null;
}

/** 自成一个组件，才能先念结果，再念 JobNotices 中的提示。 */
function JobHeading({ snapshot, report, ui, reconnecting, card, speech }: JobHeadingProps) {
  useAnnouncement(speech);
  const result = snapshot === null || snapshot.status === "running" ? null : RESULT_ICON[snapshot.status];
  const isQuiet = card?.collapsed === true && snapshot !== null && isAllDone(snapshot);
  const names = isQuiet && report?.byRepo === false ? report.rows.find(({ outcome }) => outcome === "done")?.lines[0].names : undefined;
  return (
    // 窄屏上标题会折成两行，上下留出距离；一行时由按钮的高度撑开
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: card ? 4 : 0 }}>
      {result === null ? null : <View style={{ flexShrink: 0 }}><Icon name={result.name} size={16} color={ui.tones[result.tone].mark} /></View>}
      <View style={{ flexShrink: 1, minWidth: 0 }}>
        <Row>
          <View style={{ flexShrink: 1, top: ui.cjkShift }}>
            <UiText ui={ui} bold={!isQuiet}>
              {report === null ? "正在读取进度" : jobTitle(report).map(({ text, danger = false }, index) => (
                // 第一段是操作的名称，末尾可能有空格，不能单独成块
                <Text key={index} style={[{ color: danger ? ui.danger : ui.text, fontFamily: ui.fontFamily }, index === 0 ? null : WHOLE]}>{text}</Text>
              ))}
            </UiText>
          </View>
          {names === undefined ? null : <UiText ui={ui} size={13} tone="textMuted">{names}</UiText>}
          {card?.collapsed && card.problem !== null ? <UiText ui={ui} tone="danger">{card.problem}</UiText> : null}
          {reconnecting ? <UiText ui={ui} tone="warning">正在重新连接</UiText> : null}
        </Row>
      </View>
      {result === null ? <Spinner color={ui.link} /> : null}
    </View>
  );
}

function JobNotices({ snapshot, ui, style }: { snapshot: JobSnapshot; ui: UiTheme; style: ViewStyle | undefined }) {
  const { status, blockedReason, needsConfirm = [], lastFetchAt } = snapshot;
  if (status !== "lost" && blockedReason === undefined && needsConfirm.length === 0) return null;
  return (
    <View style={{ gap: 8, ...style }}>
      {status === "lost" ? <Notice ui={ui} tone="warning">插件已重启，进度记录已丢失，请以工作区的当前状态为准</Notice> : null}
      {/* 原因与标题一起念，收起时也念得到 */}
      {blockedReason ? <Notice ui={ui} tone="danger" spoken={null}>{blockedText(blockedReason)}</Notice> : null}
      {needsConfirm.map((item) => (
        <Notice key={item} ui={ui} tone="warning">
          {item === "stale_base" ? `${confirmText(item)}。上次获取时间：${fetchTimeText(lastFetchAt, new Date())}` : confirmText(item)}
        </Notice>
      ))}
    </View>
  );
}

// ---- 明细 ----

const OUTCOME_TEXT: Record<JobOutcome, string> = {
  failed: "失败", skipped: "已跳过", notice: "需留意", running: "进行中", unknown: "结果未知", done: "完成", waiting: "等待",
};

/** 需要用户看的几行有底色，其中的名称加粗。 */
const OUTCOME_TONE: Partial<Record<JobOutcome, "danger" | "warning">> = { failed: "danger", skipped: "warning", notice: "warning" };

/** 按结果分行：左边写结果与数量，右边写是哪几个与原因。各行自成一条，没有列名，所以是列表，不是表格。 */
function JobTable({ report: { rows, byRepo }, ui, inCard }: { report: JobReport; ui: UiTheme; inCard: boolean }) {
  if (rows.length === 0) return null;
  const line = { borderColor: ui.border, borderTopWidth: 1 };
  const frame: ViewStyle = inCard ? { ...line, borderBottomLeftRadius: 7, borderBottomRightRadius: 7 } : { ...line, borderWidth: 1, borderRadius: 8 };
  return (
    <View role="list" style={{ overflow: "hidden", ...frame }}>
      {rows.map((row, index) => <JobTableRow key={row.outcome} row={row} byRepo={byRepo} ui={ui} style={index === 0 ? {} : line} />)}
    </View>
  );
}

function JobTableRow({ row: { outcome, count, lines }, byRepo, ui, style }: { row: JobRow; byRepo: boolean; ui: UiTheme; style: ViewStyle }) {
  const mark = OUTCOME_TONE[outcome];
  return (
    <View
      role="listitem"
      style={{
        flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: CARD_PADDING, paddingVertical: 8,
        backgroundColor: mark === undefined ? undefined : ui.tones[mark].fill, ...style,
      }}
    >
      <View style={{ width: 92, flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, ...dotStyle(outcome, ui) }} />
        <UiText ui={ui} size={13} tone={outcome === "failed" ? "danger" : mark === undefined ? "textMuted" : "text"} bold={outcome === "failed"}>
          {`${OUTCOME_TEXT[outcome]}${byRepo || count === 0 ? "" : ` ${count}`}`}
        </UiText>
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        {outcome === "running" ? (
          <UiText ui={ui} size={13}>
            {lines.map(({ names, text }, index) => (
              <Fragment key={index}>
                {index === 0 ? null : "、"}
                {names === "" ? text : <Names ui={ui} names={names} />}
                {names === "" || text === null ? null : <Names ui={ui} tone="textMuted" names={`（${text}）`} />}
              </Fragment>
            ))}
          </UiText>
        ) : lines.map((line, index) => <JobTableLine key={index} line={line} outcome={outcome} byRepo={byRepo} ui={ui} />)}
      </View>
    </View>
  );
}

function dotStyle(outcome: JobOutcome, ui: UiTheme): ViewStyle {
  const mark = OUTCOME_TONE[outcome];
  if (mark !== undefined) return { backgroundColor: ui.tones[mark].mark };
  if (outcome === "done") return { backgroundColor: ui.link };
  return outcome === "running" ? { borderWidth: 2, borderColor: ui.link } : { borderWidth: 1, borderColor: ui.outline };
}

/** 完成的多个工作区先写说明，再写是哪几个；其余先写名称，再写原因。 */
function JobTableLine({ line: { names, text }, outcome, byRepo, ui }: { line: JobLine; outcome: JobOutcome; byRepo: boolean; ui: UiTheme }) {
  const isDone = outcome === "done" && text !== null;
  if (isDone && !byRepo) return <UiText ui={ui} size={13} tone="textMuted">{text}<Names ui={ui} tone="textMuted" names={`（${names}）`} /></UiText>;
  const tone = outcome === "failed" ? "danger" : "text";
  return (
    <UiText ui={ui} size={13} tone={isDone ? "textMuted" : tone}>
      {names === "" ? null : <Names ui={ui} tone={tone} bold={OUTCOME_TONE[outcome] !== undefined} names={names} />}
      {names === "" || text === null ? null : "　"}
      {text}
    </UiText>
  );
}

/** 用顿号分开的几个名称，只在顿号之后折行：「work2～work16」不拆成两行，顿号也不会落在行首。 */
const Names = ({ ui, names, tone = "text", bold = false }: { ui: UiTheme; names: string; tone?: Tone; bold?: boolean }) => names.split("、").map((name, index, all) => (
  <Text key={index} style={[{ color: ui[tone], fontFamily: ui.fontFamily, fontWeight: bold ? "600" : "400" }, WHOLE]}>{index < all.length - 1 ? `${name}、` : name}</Text>
));
