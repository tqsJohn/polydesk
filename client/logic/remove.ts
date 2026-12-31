import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { BlockedReason, DeskSummary, NeedsConfirm, PoolSummary, removeDeskRpc } from "../../shared/rpc";
import { activityRows, blockedText, type ChecklistRow, commitRows, fetchTimeText, pendingRows, placeText, pushedNotes, shortList } from "./messages";

type RemoveInput = RpcInput<typeof removeDeskRpc>;
type RemoveOutput = RpcOutput<typeof removeDeskRpc>;

/** 显示给用户的预检结果。wasMoved 为先前显示为移入隔离区、现在会删除的目录，由 markDemoted 填写。 */
export type RemovePrecheck = Omit<RemoveOutput, "ignoredDirs"> & {
  ignoredDirs: Array<RemoveOutput["ignoredDirs"][number] & { wasMoved?: boolean }>;
};

/** 找出先前显示为移入隔离区、现在会删除的目录：不论是不是缓存，都要重新勾选才能提交。shown 为上一次的结果，标过的继续标。 */
export function markDemoted(precheck: RemoveOutput, shown: RemovePrecheck | null): RemovePrecheck {
  const moved = shown?.ignoredDirs.filter(({ isMoved, wasMoved }) => isMoved || wasMoved).map(({ path }) => path) ?? [];
  const isDemoted = ({ path, isMoved }: RemoveOutput["ignoredDirs"][number]): boolean => !isMoved && moved.includes(path);
  if (!precheck.ignoredDirs.some(isDemoted)) return precheck;
  return {
    ...precheck,
    needsConfirm: [...new Set<NeedsConfirm>([...(precheck.needsConfirm ?? []), "ignored_files"])],
    ignoredDirs: precheck.ignoredDirs.map((dir) => (isDemoted(dir) ? { ...dir, isCache: false, wasMoved: true } : dir)),
  };
}

/** 不用勾选的内容，按后果从重到轻排列。没有检查的仓库、.workflow 与缓存不需要确认，只写明去向。 */
export function removeRows(
  precheck: RemovePrecheck,
  { path: deskPath }: Pick<DeskSummary, "path">,
  { repos = [] }: Partial<Pick<PoolSummary, "repos">> = {},
): ChecklistRow[] {
  const { needsConfirm, heads, ignoredFiles, ignoredDirs, otherWorkspaces, movesWorkflow } = precheck;
  // heads 中只有检查过的；继续拆除时，已移除的仓库也不在其中
  const uncheckedRepos = repos.filter(({ name }) => !heads.some(({ repo }) => repo === name)).map(({ name }) => `${name}：目录不在或不完整`);
  const cacheDirs = ignoredDirs.filter(({ isCache }) => isCache).map(({ path }) => path);
  const pending: ChecklistRow[] = [
    ...activityRows(precheck, deskPath, "会被结束"),
    {
      kind: "other_workspaces", fate: "一并归档",
      items: otherWorkspaces.map(({ directory }) => `子目录中的其他 Paseo 工作区${placeText(deskPath, directory)}`),
    },
    ...commitRows(heads),
    { kind: "ignored_files", items: ignoredFiles, fate: "备份 30 天" },
  ];
  return [
    ...(uncheckedRepos.length > 0 ? [{ kind: "unchecked_repos", items: uncheckedRepos, fate: "未检查", detail: "能找到原来所在的提交时，会存入可恢复的提交" }] : []),
    ...pendingRows(pending, needsConfirm),
    ...(movesWorkflow ? [{ kind: "workflow", items: [".workflow"], fate: "移到待清理目录" }] : []),
    ...(cacheDirs.length > 0 ? [{ kind: "cache_dirs", items: cacheDirs, fate: "缓存，直接删除" }] : []),
  ];
}

/** 没有获取到远端更新时的提示；不需要确认时为 null。 */
export const staleText = ({ needsConfirm = [], lastFetchAt }: RemovePrecheck, now: Date): string | null =>
  needsConfirm.includes("stale_base") ? `无法获取远端更新，上次成功时间：${fetchTimeText(lastFetchAt, now)}。是否已推送的判断可能不准确` : null;

/** 没有要勾选的目录时，先说这个结论再列清单。服务端没有查全（见 removeNotes），所以不能断言没有。 */
export const nothingLostText = ({ ignoredDirs }: RemovePrecheck): string =>
  `${ignoredDirs.some(({ isCache }) => isCache) ? "除缓存外，" : ""}没有检查到删除后无法找回的内容。`;

/** 显示在清单之下的说明。只留在书桌 reflog 中的提交，服务端不检查也不保管。是否收集经验以预检为准，书桌池的数据可能是很久以前读取的。 */
export const removeNotes = ({ movesWorkflow, heads }: RemovePrecheck): string =>
  [
    "所有分支都会保留，Paseo 中的该工作区会归档。没有建分支、之后又切走的提交不在检查范围内，删除后无法找回。",
    ...(movesWorkflow ? ["删除前会先收集知识。"] : []),
    ...pushedNotes(heads),
  ].join("");

const SIZE_UNITS = ["B", "KB", "MB", "GB", "TB"];

function sizeText(bytes: number | null): string {
  if (bytes === null) return "大小未知";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${SIZE_UNITS[unit]}`;
}

function dirDetail({ isMoved, wasMoved }: RemovePrecheck["ignoredDirs"][number]): string {
  if (isMoved) return "被 Git 忽略，不会删除";
  return wasMoved ? "设置已变化：不再移到待清理目录，会直接删除，不会备份" : "被 Git 忽略，不会备份";
}

/** 名单外的忽略目录：删除后找不回来，所以逐个勾选，不随其他内容一起确认。移入隔离区的也要勾选。 */
export const uncachedDirs = ({ ignoredDirs }: RemovePrecheck): Array<{ path: string; label: string; detail: string; isMoved: boolean }> =>
  ignoredDirs
    .filter(({ isCache }) => !isCache)
    .map((dir) => ({ path: dir.path, label: `${dir.path}（${sizeText(dir.sizeBytes)}）`, detail: dirDetail(dir), isMoved: dir.isMoved === true }));

/** 还没有勾选的目录，写在灰色的提交按钮旁边；都勾选了为 null。 */
export function uncheckedText(precheck: RemovePrecheck, checkedDirs: readonly string[]): string | null {
  const left = uncachedDirs(precheck).map(({ path }) => path).filter((path) => !checkedDirs.includes(path));
  return left.length === 0 ? null : shortList(left, "项");
}

export const canSubmitRemove = (precheck: RemovePrecheck, checkedDirs: readonly string[]): boolean =>
  precheck.ok && uncachedDirs(precheck).every(({ path }) => checkedDirs.includes(path));

/** 确认的就是这次预检显示的内容；忽略目录只取已勾选的。 */
export function toRemoveRequest(
  target: Pick<RemoveInput, "poolId" | "deskName">,
  precheck: RemovePrecheck,
  checkedDirs: readonly string[],
): RemoveInput {
  const { needsConfirm = [], heads, terminals, services, ignoredFiles, ignoredDirs, otherWorkspaces } = precheck;
  const movedDirs = ignoredDirs.filter(({ path, isMoved }) => isMoved && checkedDirs.includes(path)).map(({ path }) => path);
  const dirMarks = ignoredDirs.flatMap(({ path, mark }) => (mark !== undefined && checkedDirs.includes(path) ? [{ path, mark }] : []));
  return {
    poolId: target.poolId,
    deskName: target.deskName,
    confirmedHeads: heads.map(({ repo, headSha }) => ({ repo, headSha })),
    confirmedTerminalIds: terminals.map(({ id }) => id),
    confirmedServiceNames: [...new Set(services.map(({ scriptName }) => scriptName))],
    confirmedIgnoredFiles: ignoredFiles,
    confirmedIgnoredDirs: uncachedDirs(precheck).map(({ path }) => path).filter((path) => checkedDirs.includes(path)),
    confirmedDirMarks: dirMarks,
    confirmedWorkspaceIds: otherWorkspaces.map(({ workspaceId }) => workspaceId),
    ...(movedDirs.length > 0 ? { confirmedMovedDirs: movedDirs } : {}),
    ...(needsConfirm.includes("stale_base") ? { confirmStaleBase: true } : {}),
  };
}

/** 归档中止，没有 job，因此页面不会补注册 Workspace。不看 archivedAt：结果不确定的也是 null，而目录可能还留在 archivedDirs 中。 */
export const needsWorkspaceRestore = ({ jobId, archived }: RemoveOutput): boolean => jobId === undefined && archived.length > 0;

/** 拆除被拒绝时显示的第一行。归档中止时可能已归档过 Workspace，blockedText 中只适用于没有改动的说法不成立。 */
export const removeBlockedText = (reason: BlockedReason, result: RemoveOutput): string =>
  needsWorkspaceRestore(result)
    ? "删除已中止，未删除任何仓库。已在 Paseo 中归档的工作区会尝试恢复，但已结束的终端和服务不会恢复"
    : blockedText(reason, result.activeJobId);
