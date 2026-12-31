import type { RpcOutput } from "@getpaseo/plugin";
import type { BlockedReason, HeadInfo, NeedsConfirm, resetDeskRpc } from "../../shared/rpc";

// ---- 错误 ----

/** 请求结束后要给用户看的。failed 没有做成；unknown 没有收到结果，可能已经执行；decide 要用户看过或决定之后才算完。 */
export interface Problem {
  kind: "failed" | "unknown" | "decide";
  text: string;
  /** 逐仓的原因等，每项一行。 */
  lines?: readonly string[];
}

/** 提交时发现内容与用户确认的不同，已经重新检查过。 */
export const CHANGED: Problem = { kind: "decide", text: "内容已变化，请重新确认" };

const MISMATCH = "界面与插件的数据格式不一致，请重新加载插件并刷新页面，然后重试";
const NOT_RUNNING = "PolyDesk 插件没有运行，请在 Paseo 中确认插件已启用，然后重试";

/**
 * 宿主的错误都是英文，换成中文并写明下一步，取第一个符合的。依据 @getpaseo/client、@getpaseo/server 与 App 0.22.4 的源码。
 * unknown 是请求可能已经送到插件的：断线、超时、插件在执行途中停止，或已经执行而返回的内容读不懂。
 */
const HOST_ERRORS: ReadonlyArray<[RegExp, "failed" | "unknown", string]> = [
  [/^(Transport |Connection |WebSocket |Daemon client |Client closed|Timed out waiting for connection|(Paseo )?host is disconnected|The managing daemon is offline)/i,
    "unknown", "与 Paseo 的连接已断开，恢复后请重试"],
  [/timed out|^Timeout waiting|^No response to/i, "unknown", "Paseo 没有及时响应，操作可能仍在执行。请稍后刷新查看结果，再决定是否重试"],
  [/^Plugin .*(stopping|stopped|exited|canceled)/i, "unknown", NOT_RUNNING],
  [/^Plugin .*(not available|unavailable)/i, "failed", NOT_RUNNING],
  [/^Plugin .* does not contribute|^Unknown RPC method/i, "failed", "正在运行的插件没有这项功能，请重新加载插件并刷新页面，然后重试"],
  [/^Session is not authorized/i, "failed", "当前连接没有使用插件的权限，请换用有权限的设备或重新连接"],
  [/^Response validation failed/i, "unknown", MISMATCH],
  [/^[[{]/, "failed", MISMATCH],
];
/** 断开时请求已经发出，不知道有没有执行。 */
const MAYBE_SENT = "与 Paseo 的连接已断开，请求可能已经执行。恢复后请先刷新查看结果，再决定是否重试";

const HAN = /[\u3400-\u9fff]/;

/** 请求抛错时给用户看的原因。插件自己的错误都是中文，原样显示；认不出的英文保留原文。 */
export function thrownProblem(error: unknown): Problem {
  const { userMessage, message, outcome } = (error ?? {}) as { userMessage?: unknown; message?: unknown; outcome?: unknown };
  const full = typeof userMessage === "string" ? userMessage : typeof message === "string" ? message : String(error);
  const text = full.replace(/^Request failed: /, "").replace(/ requestType=\S+( code=\S+)?$/, "").trim();
  if (HAN.test(text)) return { kind: "failed", text }; // 其中可能带有 git 的英文输出，不能当作宿主的错误
  if (outcome === "unknown") return { kind: "unknown", text: MAYBE_SENT };
  if (/^[[{]/.test(full)) return { kind: "unknown", text: MISMATCH }; // 界面检查返回的内容时出错，操作已经执行；插件不接受参数的开头是 Request failed
  const known = HOST_ERRORS.find(([pattern]) => pattern.test(text));
  return known === undefined ? { kind: "failed", text: `出现未识别的错误，原文为「${text}」` } : { kind: known[1], text: known[2] };
}

export const errorText = (error: unknown): string => thrownProblem(error).text;

/** 提交按钮不可用的原因：缺内容的显示为「还需<action>：<what>」，内容不合法的是一句话。 */
export type Hint = string | { action: "填写" | "勾选" | "选择"; what: string };

export const hintText = (hint: Hint | null): string | null =>
  hint === null || typeof hint === "string" ? hint : `还需${hint.action}：${hint.what}`;

/** 多于 2 个时只写第一个与总数，unit 如「个仓库」。 */
export const shortList = (names: readonly string[], unit: string): string =>
  names.length > 2 ? `${names[0]} 等 ${names.length} ${unit}` : names.join("、");

/** 还没有选择主干的子仓；都选了为 null。 */
export const trunkHint = (repos: readonly string[]): Hint | null =>
  repos.length === 0 ? null : { action: "选择", what: `基准分支（${shortList(repos, "个仓库")}）` };

const BLOCKED_TEXT: Record<BlockedReason, string> = {
  main_desk: "主工作区不能重置或删除",
  dirty: "有未提交的改动，请先提交或处理",
  operation_in_progress: "有进行中的 rebase、merge、cherry-pick、revert 或 bisect，请先完成或中止",
  check_failed: "检查失败，操作已停止",
  active_agent: "有正在运行或等待审批的 Agent，请先停止",
  head_changed: "提交已变化，请重新检查后再确认",
  submodule: "含已初始化的 submodule，不支持删除",
  nested_repo: "仓库目录中嵌套了其他 Git 仓库，不支持删除",
  branch_exists: "已有同名或互为上下级的分支",
  not_owner:
    "无法确认该项目由当前 PolyDesk 管理。请在项目设置中点「重新扫描仓库」：归属文件（.polydesk-owner.json）缺失时会自动重建，属于其他 PolyDesk 时可以选择「手动接管」",
  git_too_old: "Git 版本低于 2.38 或无法识别，已暂停所有修改操作",
  desk_not_ready: "工作区不完整，请先补全或继续删除",
  dir_exists: "目录或名称已被占用",
  registry_error: "无法读取插件数据文件 registry.json，已暂停所有修改操作",
  desk_busy: "工作区正在恢复、归档或删除，请稍后重试",
  branch_missing: "没有仓库有这个分支",
  branch_occupied: "分支已在其他工作区打开，不能在两处同时开发",
  branch_changed: "获取远端更新后，有这个分支的仓库与确认时不同，请重新确认",
};

export function blockedText(reason: BlockedReason, activeJobId?: string): string {
  if (reason === "desk_busy" && activeJobId !== undefined) return "工作区正在执行其他操作，请稍后重试";
  return BLOCKED_TEXT[reason];
}

/** 要到该工作区中处理的，拒绝时提供「打开工作区」。 */
export const isFixedInDesk = (reason: BlockedReason | undefined): boolean =>
  reason === "dirty" || reason === "operation_in_progress" || reason === "active_agent";

/** 显示在 blockedText 之下的具体原因；blockedRepos 非空时已逐仓显示，不重复。 */
export function blockedDetail(result: { message?: string; blockedRepos?: readonly unknown[] }): string | null {
  return result.blockedRepos?.length ? null : (result.message ?? null);
}

/** 对话框关闭后写出同样的原因，text 为 blockedText 等给出的一句话。 */
export function blockedProblem(text: string, result: { message?: string; blockedRepos?: ReadonlyArray<{ repo: string; message: string }> }): Problem {
  const detail = blockedDetail(result);
  return { kind: "failed", text, lines: [...(detail === null ? [] : [detail]), ...(result.blockedRepos ?? []).map(({ repo, message }) => `${repo}：${message}`)] };
}

/** 复位与拆除共用，两者对终端与服务的影响不同，须分别写明。 */
const CONFIRM_TEXT: Record<NeedsConfirm, string> = {
  unpushed: "有未推送的提交，或分支没有上游分支。分支会保留在本机，但远端可能没有这些提交",
  detached_commits: "有不属于任何分支的提交，执行前会自动保存，可在「可恢复的提交」中找回",
  terminals: "有打开的终端，PolyDesk 无法检测其中是否有正在运行的程序，请先确认。删除工作区会结束这些终端，重置不会",
  services: "有正在运行的服务。删除工作区会结束这些服务，重置不会",
  stale_base: "无法获取远端更新，继续将使用本地的基准分支，可能不是最新",
  ignored_files: "有被 Git 忽略的内容：单个文件会先备份再删除，勾选的目录会直接删除、不备份。请核对清单",
  other_workspaces: "子目录中还有其他 Paseo 工作区，会一并归档",
  desks_exist: "项目中仍有其他工作区，移除后 PolyDesk 不再管理它们",
};

export const confirmText = (item: NeedsConfirm): string => CONFIRM_TEXT[item];

/** 隔离区的说明。usesMaestro 为有系统开启了 Maestro，此时拆除会把 .workflow 移进来。 */
export const quarantineNote = (usesMaestro: boolean): string =>
  usesMaestro
    ? "新建中断时的残留目录，以及删除工作区时保留的 .workflow。PolyDesk 不会自动删除，请确认后手动清理。其中未收集的知识可用「收集知识」补充收集"
    : "新建中断时的残留目录。PolyDesk 不会自动删除，请确认后手动清理";

const MINUTE_MS = 60_000;

export function elapsedText(ms: number): string {
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} 小时前` : `${Math.floor(hours / 24)} 天前`;
}

/** 上次成功 fetch 的本地时间与距今多久。 */
export function fetchTimeText(lastFetchAt: string | undefined, now: Date): string {
  return lastFetchAt === undefined ? "未知" : `${dateTimeText(lastFetchAt)}（${elapsedText(now.getTime() - new Date(lastFetchAt).getTime())}）`;
}

/** 本地时间，精确到分钟。 */
export function dateTimeText(iso: string): string {
  const time = new Date(iso);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const date = [time.getFullYear(), pad(time.getMonth() + 1), pad(time.getDate())].join("-");
  return `${date} ${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

const NOT_READOPTED = "PolyDesk 不能重新管理它们，但仍可作为普通 Git worktree 使用。";

export function takeoverText(rootDir: string, previousRegistryId?: string): string {
  const previous = previousRegistryId === undefined ? "" : `（原归属标识 ${previousRegistryId}）`;
  return (
    `接管后，该项目改由当前 PolyDesk 管理${previous}，原来的 PolyDesk 不能再修改它。将改写归属文件 ${rootDir}/.polydesk-owner.json。` +
    `已有工作区不在当前记录中时，${NOT_READOPTED}`
  );
}

/** 清单的一行：左边列出内容，右边写去向。同类的多项合在一行里分行列出，去向只写一次。 */
export interface ChecklistRow { kind: string; items: string[]; fate: string; detail?: string }

/** 复位与拆除共用：只留下要确认的类别，没有内容的不占一行。 */
export const pendingRows = (rows: readonly ChecklistRow[], needsConfirm: readonly NeedsConfirm[] = []): ChecklistRow[] =>
  rows.filter(({ kind, items }) => items.length > 0 && needsConfirm.some((item) => item === kind));

/** 名称相同的靠目录区分。相对书桌目录，就在书桌根目录的不写；不在其中的（如经 symlink 打开）写原路径。 */
export function placeText(deskPath: string, directory: string): string {
  if (directory === deskPath) return "";
  return `（${directory.startsWith(`${deskPath}/`) ? directory.slice(deskPath.length + 1) : directory}）`;
}

type DeskActivityInfo = Pick<RpcOutput<typeof resetDeskRpc>, "terminals" | "services">;

/** 拆除会结束终端与服务，复位不会，所以去向由调用方写。 */
export const activityRows = ({ terminals, services }: DeskActivityInfo, deskPath: string, fate: string): ChecklistRow[] => [
  {
    kind: "terminals", items: terminals.map(({ name, cwd }) => `终端 ${name}${placeText(deskPath, cwd)}`), fate,
    detail: "请确认其中没有正在运行的程序",
  },
  { kind: "services", items: services.map(({ scriptName, directory }) => `服务 ${scriptName}${placeText(deskPath, directory)}`), fate },
];

/** 复位与拆除都保留分支，不属于任何分支的提交会先保管。unpushedCommits 缺省时不知道有几个，仍按有未推送的处理。 */
export const commitRows = (heads: readonly HeadInfo[]): ChecklistRow[] => [
  {
    kind: "unpushed",
    items: heads
      .filter(({ unpushed, unpushedCommits }) => unpushed && unpushedCommits !== 0)
      .map(({ repo, unpushedCommits }) => `${repo}：${unpushedCommits === undefined ? "" : `${unpushedCommits} 个`}未推送的提交`),
    fate: "留在本机分支",
  },
  {
    kind: "detached_commits",
    items: heads.filter(({ detachedCommits }) => detachedCommits > 0).map(({ repo, detachedCommits }) => `${repo}：${detachedCommits} 个无分支的提交`),
    fate: "存入可恢复的提交",
  },
];

/** 因为没有 upstream 或领先 upstream 而要确认、提交却都在远端的仓：不列为未推送，只写明原因。 */
export function pushedNotes(heads: readonly HeadInfo[]): string[] {
  const pushed = heads.filter(({ unpushed, unpushedCommits }) => unpushed && unpushedCommits === 0);
  const reposOf = (isTracking: boolean): string =>
    pushed.filter(({ upstream }) => (upstream === "tracking") === isTracking).map(({ repo }) => repo).join("、");
  const [untracked, ahead] = [reposOf(false), reposOf(true)];
  return [
    ...(untracked === "" ? [] : [`${untracked} 无上游分支，但没有未推送的提交。`]),
    ...(ahead === "" ? [] : [`${ahead} 领先上游分支，但提交都已在其他远端分支中。`]),
  ];
}

/** 注销后找不回来的内容。设置总是会丢失：重新注册时用默认值。 */
export function unregisterLosses(deskNames: readonly string[]): Array<{ text: string; detail?: string }> {
  return [
    ...(deskNames.length === 0
      ? []
      : [{ text: `PolyDesk 对 ${deskNames.join("、")} 的管理`, detail: "重新添加项目后也不能恢复，但仍可作为普通 Git worktree 使用" }]),
    { text: "项目设置", detail: "基准分支、缓存目录名等，重新添加项目后需要重新设置" },
  ];
}

export const UNREGISTER_ROWS: readonly ChecklistRow[] = [
  { kind: "desks", items: ["工作区目录、分支与提交"], fate: "保留" },
  { kind: "paseo", items: ["Paseo 工作区、文件备份"], fate: "保留" },
  { kind: "registry", items: ["项目记录与归属文件"], fate: "删除，可重新添加" },
];
