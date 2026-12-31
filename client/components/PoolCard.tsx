import { type ReactNode, useState } from "react";
import { useWorkspace } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, View, type ViewStyle } from "react-native";
import type { DeskHealth, DeskSummary, PoolSummary } from "../../shared/rpc";
import { behindLabel, type DeskChanges, deskChanges, type DeskGit, deskUse, viewingLabel } from "../logic/desk-use";
import { type DeskActionKey, deskActions, type DeskGroup, type DeskGroupKey, deskGroups, healthText, nextDeskAction } from "../logic/desks";
import { changedSidebarName } from "../logic/sidebar-name";
import type { UiTheme } from "../theme";
import { ChangeCount, ChangePairs, COMMITS, FILES } from "./ChangeCount";
import { Button, cardRowStyle, cardStyle, Chip, Label, onKeys, type PressState, Row, Spinner, UiText } from "./controls";
import { DeskStatusTable } from "./DeskStatusTable";
import { MoreMenu } from "./MoreMenu";

/** status 在卡片内展开，其余交给页面。 */
export type DeskPageAction = Exclude<DeskActionKey, "status">;

interface PoolCardProps {
  pool: PoolSummary;
  /** 各书桌的 Git 状态，晚于书桌列表到达。 */
  git: DeskGit;
  /** Git 状态整体读取失败，原因由页面显示。 */
  gitFailed: boolean;
  ui: UiTheme;
  /** 空闲书桌每行放几张。为 1 时各书桌的内容改为上下排列。 */
  columns: 1 | 2 | 3;
  /** 变化时重新读取已展开的状态表。 */
  refreshKey: number;
  /** 重新读取整页。 */
  onReload(): void;
  registering: boolean;
  onExpand(): void;
  onSettings(): void;
  onUnregister(): void;
  onRegisterWorkspaces(): void;
  onOpenDesk(desk: DeskSummary): void;
  onDeskAction(action: DeskPageAction, desk: DeskSummary): void;
  /** 从各书桌的详情中发起的 fetch，以书桌名为键。 */
  fetchJobs: Readonly<Record<string, string>>;
  onFetchStarted(deskName: string, jobId: string): void;
  onFetchShown(jobId: string, shown: boolean): void;
  /** 显示在系统名与书桌之间。 */
  notice?: ReactNode;
  /** 显示在全部书桌之后。 */
  children?: ReactNode;
}

/** 书桌之间的距离由各书桌自己的内边距提供，外框左右各多出一半，才能与其他内容对齐。 */
const HALF_GAP = 4;
/** 宽时操作列与数字列的宽度固定，各行才能对齐。 */
const ACTIONS_WIDTH = 148;
const CHANGE_WIDTH = 118;
const COLUMN_GAP = 12;
const CARD_PADDING_RIGHT = 8;

export function PoolCard(props: PoolCardProps) {
  const { pool, git, gitFailed, ui, columns, registering, notice, children } = props;
  const [expanded, setExpanded] = useState<readonly string[]>([]);
  const unregistered = pool.desks.some(({ state, paseoWorkspaceId }) => state === "ready" && paseoWorkspaceId === undefined);
  // 忙时保留：Fetch 就是从状态表中发起的
  const isExpanded = ({ name, health }: DeskSummary): boolean => expanded.includes(name) && (health === "ok" || health === "busy");
  const toggle = ({ name }: DeskSummary): void =>
    setExpanded((current) => (current.includes(name) ? current.filter((item) => item !== name) : [...current, name]));
  return (
    <View testID={`polydesk-pool-${pool.name}`} role="group" aria-label={pool.name} style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        {/* 窄时按名称的长度排：与按钮放不下一行的单独占一行，不会被挤成几行 */}
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: columns === 1 ? "auto" : 160, minWidth: 0 }}>
          <UiText ui={ui} size={20} bold level={1}>{pool.name}</UiText>
          {/* 自身不占宽度，否则总是长的路径也会让名称单独占一行 */}
          <View style={{ width: 0, minWidth: "100%" }}><UiText ui={ui} size={13} tone="textMuted">{pool.rootDir}</UiText></View>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: 8, maxWidth: "100%", marginLeft: "auto" }}>
          {unregistered ? (
            <Button ui={ui} label="添加到 Paseo" owner={pool.name} testID="polydesk-pool-register-workspaces" onPress={props.onRegisterWorkspaces} busy={registering} />
          ) : null}
          <Button ui={ui} icon="Plus" label="新建工作区" owner={pool.name} testID="polydesk-pool-expand" onPress={props.onExpand} />
          <MoreMenu
            ui={ui}
            label={`${pool.name}的更多操作`}
            testID="polydesk-pool-more"
            items={[
              { key: "settings", label: "项目设置", icon: "Settings", testID: "polydesk-pool-settings", onPress: props.onSettings },
              { key: "unregister", label: "移除项目", icon: "Unplug", testID: "polydesk-pool-unregister", onPress: props.onUnregister },
            ]}
          />
        </View>
      </View>
      {notice}
      {/* 各组的书桌放在同一个容器中：书桌换组时只移动位置，展开的状态表与其中正在执行的 Fetch 不会重新挂载 */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", marginHorizontal: -HALF_GAP }}>
        {deskGroups(pool, git).flatMap((group) => [
          <GroupHeading key={`:${group.key}`} group={group} ui={ui} hasColumns={columns === 3 && group.key === "used"} gitFailed={gitFailed} />,
          ...group.desks.map((desk, index) => (
            <DeskItem
              key={desk.name}
              {...props}
              desk={desk}
              group={group.key}
              first={index === 0}
              last={index === group.desks.length - 1}
              showStatus={isExpanded(desk)}
              onToggleStatus={() => toggle(desk)}
              stretch={group.desks.some(isExpanded)}
            />
          )),
        ])}
      </View>
      <View style={{ marginTop: 12, paddingTop: 12, borderTopWidth: 1, borderTopColor: ui.border }}>{children}</View>
    </View>
  );
}

interface GroupHeadingProps { group: DeskGroup; ui: UiTheme; /** 本组各行有数字列，在这里写列名。 */ hasColumns: boolean; gitFailed: boolean }

function GroupHeading({ group: { key, title, desks }, ui, hasColumns, gitFailed }: GroupHeadingProps) {
  return (
    <View
      testID={`polydesk-desk-group-${key}`}
      style={{ width: "100%", flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: HALF_GAP, paddingTop: 14, paddingBottom: 8 }}
    >
      {key === "attention" ? <Icon name="TriangleAlert" size={16} color={ui.tones.danger.mark} /> : null}
      <Label ui={ui} bold level={2}>{key === "unknown" && gitFailed ? "未检查" : title}</Label>
      <UiText ui={ui} size={13} tone="textMuted">{desks.length}</UiText>
      {key === "unknown" && !gitFailed ? <Spinner color={ui.link} /> : null}
      {hasColumns ? (
        <View style={{ flexDirection: "row", gap: COLUMN_GAP, marginLeft: "auto", paddingRight: ACTIONS_WIDTH + COLUMN_GAP + CARD_PADDING_RIGHT + 1 }}>
          <View style={{ width: CHANGE_WIDTH }}><Label ui={ui} size={13} tone="textMuted">未提交</Label></View>
          <View style={{ width: CHANGE_WIDTH }}><Label ui={ui} size={13} tone="textMuted">未推送</Label></View>
        </View>
      ) : null}
    </View>
  );
}

const ACTION_ICON: Record<DeskActionKey, string> = {
  status: "ListChecks", start: "GitBranch", "open-branch": "FolderOpen", reset: "RotateCcw", remove: "Trash2", expand: "Wrench", progress: "Activity", recheck: "RefreshCw",
};

interface DeskItemProps extends PoolCardProps {
  desk: DeskSummary;
  group: DeskGroupKey;
  first: boolean;
  last: boolean;
  /** 状态表是否展开。 */
  showStatus: boolean;
  onToggleStatus(): void;
  /** 同组有书桌展开了状态表。展开的占一整行，此时与它相邻的各行也占满，旁边不留空白。 */
  stretch: boolean;
}

function DeskItem(props: DeskItemProps) {
  const { desk, group, first, last, showStatus, onToggleStatus, stretch, pool, git, gitFailed, ui, columns, refreshKey, onReload, onOpenDesk, onDeskAction } = props;
  const { name, health } = desk;
  const repoStatuses = git[name];
  const use = deskUse(desk, repoStatuses, pool.repos);
  const changes = health === "ok" && repoStatuses !== undefined ? deskChanges(repoStatuses, pool.repos) : null;
  const next = nextDeskAction(desk, use);
  const actions = deskActions(desk, use);
  // 状态展开后「收起状态」要直接看得到
  const isShown = (key: DeskActionKey): boolean => key === next || (key === "status" && showStatus);
  const run = (key: DeskActionKey): void => (key === "status" ? onToggleStatus() : onDeskAction(key, desk));
  const labelOf = (key: DeskActionKey, label: string): string => (key === "status" && showStatus ? "收起" : label);

  const isRow = group === "used" || group === "attention";
  const stacked = columns === 1;
  const hasColumns = columns === 3 && group === "used";
  // 不知道有没有时不能写「无」
  const none = changes === null ? (gitFailed ? "未知" : "检查中") : changes.failures.length > 0 ? "未知" : "无";
  const showChanges = group === "used" && health === "ok";
  const blocks = [
    <DeskName key="name" desk={desk} mark={use === "failed" ? "warning" : use === "used" ? "info" : null} ui={ui} style={isRow && !stacked ? { width: 160 } : { flexGrow: 1, flexShrink: 1, flexBasis: 0 }} onOpen={() => onOpenDesk(desk)} />,
    <View key="actions" style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 4, width: hasColumns ? ACTIONS_WIDTH : undefined }}>
      {actions.filter(({ key }) => isShown(key)).map(({ key, label }) => (
        <Button
          key={key}
          ui={ui}
          kind={key === "status" ? "secondary" : "next"}
          icon={key === "status" ? (showStatus ? "ChevronUp" : "ChevronDown") : undefined}
          label={labelOf(key, label)}
          owner={name}
          testID={`polydesk-desk-${key}-${name}`}
          onPress={() => run(key)}
          expanded={key === "status" ? showStatus : undefined}
        />
      ))}
      <MoreMenu
        ui={ui}
        label={`${name} 的更多操作`}
        testID={`polydesk-desk-more-${name}`}
        items={actions.filter(({ key }) => !isShown(key)).map(({ key, label }) => ({
          key, label, icon: ACTION_ICON[key], testID: `polydesk-desk-${key}-${name}`, danger: key === "remove", onPress: () => run(key),
        }))}
      />
    </View>,
    ...(isRow ? [
      <DeskUsage key="usage" desk={desk} pool={pool} changes={changes} isFailed={use === "failed"} ui={ui} stacked={stacked}>
        {showChanges && !hasColumns ? <ChangePairs ui={ui} uncommitted={changes?.uncommitted?.count} unpushed={changes?.unpushed?.count} none={none} /> : null}
      </DeskUsage>,
    ] : []),
    ...(showChanges && hasColumns ? [
      <ChangeCell key="uncommitted" ui={ui} change={changes?.uncommitted ?? null} unit={FILES} none={none} />,
      <ChangeCell key="unpushed" ui={ui} change={changes?.unpushed ?? null} unit={COMMITS} none={none} />,
    ] : []),
  ];
  // 宽时说明在名称与操作之间，窄时另起一行
  const ordered = stacked ? blocks : [blocks[0], ...blocks.slice(2), blocks[1]];
  const tileWidth = stacked || isRow || showStatus ? "100%" : columns === 2 ? "50%" : "33.3333%";
  return (
    <View testID={`polydesk-desk-${name}`} style={{ width: tileWidth, flexGrow: stretch ? 1 : 0, paddingHorizontal: HALF_GAP, paddingBottom: group === "used" && !last ? 0 : 8 }}>
      {/* 占满整格：同一排只有一部分写了侧栏名称时，卡片仍一样高 */}
      <View style={{ flexGrow: 1, justifyContent: "center", gap: 10, paddingLeft: 14, paddingRight: CARD_PADDING_RIGHT, paddingVertical: isRow ? 10 : stacked ? 4 : 8, ...frameStyle({ desk, group, first, last, ui }) }}>
        <View style={{ flexDirection: "row", flexWrap: stacked && isRow ? "wrap" : "nowrap", alignItems: "center", columnGap: COLUMN_GAP, rowGap: 4 }}>
          {ordered}
        </View>
        {showStatus ? (
          <View style={{ marginRight: 6, marginBottom: 4, padding: 12, borderRadius: 8, backgroundColor: ui.raised }}>
            <DeskStatusTable
              workspaceDir={desk.path}
              bases={pool.repos}
              ui={ui}
              compact={stacked}
              refreshKey={refreshKey}
              onReload={onReload}
              jobId={props.fetchJobs[name]}
              onJobStarted={(jobId) => props.onFetchStarted(name, jobId)}
              onJobShown={props.onFetchShown}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** 使用中的书桌连成一张卡片，中间只留分隔线；需要处理的用提示的底色；其余各自一张卡片。 */
function frameStyle({ desk: { health }, group, first, last, ui }: Pick<DeskItemProps, "desk" | "group" | "first" | "last" | "ui">): ViewStyle {
  if (group === "attention") {
    const { fill, line } = ui.tones[health === "dir_missing" ? "danger" : "warning"];
    return { borderWidth: 1, borderColor: line, borderRadius: 8, backgroundColor: fill };
  }
  return group === "used" ? cardRowStyle(ui, first, last) : cardStyle(ui);
}

const HEALTH_MARK: Record<Exclude<DeskHealth, "ok">, "info" | "danger" | "warning"> = {
  incomplete: "warning", dir_missing: "danger", remove_unfinished: "warning", busy: "info",
};

interface DeskNameProps { desk: DeskSummary; /** health 为 ok 时圆点的颜色，null 为空心。 */ mark: "info" | "warning" | null; ui: UiTheme; style: ViewStyle; onOpen(): void }

/** 圆点实心表示在使用或有问题，空心表示空闲或还不知道。点名称打开书桌。侧栏名称不同时写在下面一行。 */
function DeskName({ desk: { name, isMain, health, paseoWorkspaceId }, mark, ui, style, onOpen }: DeskNameProps) {
  const sidebarName = changedSidebarName(useWorkspace(paseoWorkspaceId ?? "", (workspace) => workspace.name), name);
  const tone = health === "ok" ? mark : HEALTH_MARK[health];
  const color = tone === null ? null : ui.tones[tone].mark;
  return (
    <View style={style}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, borderWidth: 1.5, borderColor: color ?? ui.outline, backgroundColor: color ?? "transparent" }} />
        <Pressable
          testID={`polydesk-desk-open-${name}`}
          accessibilityRole="link"
          accessibilityLabel={sidebarName === null ? `打开 ${name}` : `打开 ${name}，侧栏名称 ${sidebarName}`}
          onPress={onOpen}
          {...onKeys({ Enter: onOpen, " ": onOpen })}
          style={{ flexShrink: 1, flexDirection: "row", alignItems: "center", gap: 2, minHeight: ui.controlHeight }}
        >
          {({ hovered = false }: PressState) => (
            <>
              <Label ui={ui} size={15} bold tone={hovered ? "link" : "text"} level={3}>{name}</Label>
              <Icon name="ArrowUpRight" size={14} color={hovered ? ui.link : ui.textMuted} />
            </>
          )}
        </Pressable>
        {isMain ? <Chip ui={ui} label="主工作区" /> : null}
      </View>
      {/* 链接的标签已经念出侧栏名称。链接比文字高，所以上移到紧跟文字，重叠处仍归链接点击 */}
      {sidebarName === null ? null : (
        <View aria-hidden testID={`polydesk-desk-sidebar-name-${name}`} style={{ marginTop: (26 - ui.controlHeight) / 2, paddingLeft: 16, pointerEvents: "none" }}>
          <UiText ui={ui} size={13} tone="textMuted" lines={1}>{sidebarName}</UiText>
        </View>
      )}
    </View>
  );
}

/** 数量，下一行是所在的子仓。 */
function ChangeCell({ ui, change, unit, none }: { ui: UiTheme; change: DeskChanges["uncommitted"]; unit: string; none: string }) {
  return (
    <View style={{ width: CHANGE_WIDTH }}>
      <ChangeCount ui={ui} count={change?.count} unit={unit} none={none} size={14} />
      {change === null ? null : <UiText ui={ui} size={13} tone="textMuted" lines={1}>{change.where}</UiText>}
    </View>
  );
}

interface DeskUsageProps {
  desk: DeskSummary;
  pool: PoolSummary;
  /** 没有读到时为 null。 */
  changes: DeskChanges | null;
  isFailed: boolean;
  ui: UiTheme;
  stacked: boolean;
  children?: ReactNode;
}

/** 书桌上停着什么；不正常的写明原因。 */
function DeskUsage({ desk, pool, changes, isFailed, ui, stacked, children }: DeskUsageProps) {
  const { name, health, healthDetail, viewing } = desk;
  const { branches = [], touchedRepos = [], behindBase = null } = changes ?? {};
  const hasTags = branches.length > 0 || touchedRepos.length > 0 || behindBase !== null;
  return (
    <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: stacked ? "100%" : 0, minWidth: 0, gap: 4, paddingRight: stacked ? 6 : 0, paddingBottom: stacked ? 4 : 0 }}>
      {health === "ok" && !isFailed && (viewing !== undefined || hasTags) ? (
        <View testID={`polydesk-desk-git-${name}`} style={{ gap: 4 }}>
          {viewing === undefined ? null : <UiText ui={ui} size={15} testID={`polydesk-desk-viewing-${name}`}>{viewingLabel(viewing)}</UiText>}
          {hasTags ? (
            <Row gap={6}>
              {branches.map((branch) => <Chip key={branch} ui={ui} link icon="GitBranch" label={branch} />)}
              {touchedRepos.map((repo) => <Chip key={repo} ui={ui} label={repo} />)}
              {behindBase === null ? null : (
                <UiText ui={ui} size={13} testID={`polydesk-desk-behind-${name}`}>{`${behindLabel(pool.repos)} 最多 ${behindBase} 个提交`}</UiText>
              )}
            </Row>
          ) : null}
        </View>
      ) : null}
      {health === "ok" ? null : <UiText ui={ui} testID={`polydesk-desk-health-${name}`}>{healthDetail ?? healthText(health)}</UiText>}
      {health === "dir_missing" ? (
        <UiText ui={ui} size={13} tone="textMuted">已提交到分支的内容仍可恢复，未提交的内容无法恢复</UiText>
      ) : null}
      {changes?.operations.map((text) => <UiText key={text} ui={ui} size={13}>{text}</UiText>)}
      {changes?.failures.map((text) => <UiText key={text} ui={ui} size={isFailed ? 14 : 13} tone={isFailed ? "text" : "danger"}>{text}</UiText>)}
      {isFailed ? <UiText ui={ui} size={13} tone="textMuted">无法确认是否有未提交或未推送的内容，暂不列为空闲</UiText> : null}
      {children}
    </View>
  );
}
