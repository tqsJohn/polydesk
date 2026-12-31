import type { JobKind, JobSnapshot, JobStep } from "../../shared/rpc";
import { blockedText, shortList } from "./messages";
import type { SidebarRename } from "./sidebar-name";

const KIND_TEXT: Record<JobKind, string> = {
  expand: "新建工作区",
  "fetch-all": "获取远端更新",
  "start-task": "新建分支",
  reset: "重置",
  remove: "删除",
  collect: "收集知识",
  index: "建立代码索引",
  "open-branch": "打开已有分支",
};

const STATUS_TEXT: Record<JobSnapshot["status"], string> = {
  running: "进行中",
  succeeded: "完成",
  failed: "未完成",
  lost: "进度已丢失",
};

/** label 是用户点的操作的名称，省略时按 job 的种类：「补全」与「重新创建」在服务端都是新建工作区。 */
const jobName = ({ kind }: JobSnapshot, label?: string): string | undefined => label ?? (kind === undefined ? undefined : KIND_TEXT[kind]);

/** 几个项目中的工作区名称常常相同。 */
const withProject = (name: string, project?: string): string => (project === undefined ? name : `${name}（${project}）`);

// ---- 进度的内容 ----

/** notice 是工作区照常完成、但要留意的内容；unknown 是进度丢失时还没有结束的。 */
export type JobOutcome = "failed" | "skipped" | "notice" | "running" | "unknown" | "done" | "waiting";

/** 各行的顺序：需要处理的在最前。 */
const OUTCOMES: readonly JobOutcome[] = ["failed", "skipped", "notice", "running", "unknown", "done", "waiting"];

/** names 是工作区或仓库，为空的是整个工作区的说明；text 为 null 时没有说明。 */
export interface JobLine { names: string; text: string | null }

/** count 是结果为这一种的工作区或仓库的数量，只有说明的为 0。 */
export interface JobRow { outcome: JobOutcome; count: number; lines: JobLine[] }

/** 进度的全部内容，标题、明细与读屏都由它得出。 */
export interface JobReport {
  status: JobSnapshot["status"];
  /** 用户点的操作的名称，逐仓写时带上工作区，有多个项目时带上项目。 */
  name: string | undefined;
  /** 只有一个工作区，改为逐个仓库写。 */
  byRepo: boolean;
  total: number;
  rows: JobRow[];
  /** 进行中时接在标题之后。 */
  hint?: string;
}

interface Note { outcome: JobOutcome; name: string; text: string }

/** 与结果或同一行的原因说的是同一件事，不另写。文字来自 server/ops/expand.ts 与 fetch-all.ts。 */
const PLAIN = new Set(["已创建", "已更新", "未处理，原因见该工作区的说明"]);

const joinNames = (names: readonly string[]): string => names.filter((name) => name !== "").join("、");

/** 连续三个以上的编号写成范围：work2～work16、work18。 */
export function joinDesks(names: readonly string[]): string {
  const runs: Array<{ prefix: string; last: number; names: string[] }> = [];
  for (const name of names) {
    const [, prefix, digits] = /^(.*?)(\d+)$/.exec(name) ?? [name, name, ""];
    const run = runs.at(-1);
    if (run !== undefined && digits !== "" && run.prefix === prefix && run.last + 1 === Number(digits)) {
      run.last += 1;
      run.names.push(name);
    } else runs.push({ prefix, last: digits === "" ? NaN : Number(digits), names: [name] });
  }
  return joinNames(runs.map((run) => (run.names.length > 2 ? `${run.names[0]}～${run.names.at(-1)}` : joinNames(run.names))));
}

/** 同一行中文字相同的合成一条，写明是哪几个。 */
function merged(notes: readonly Note[], join: (names: readonly string[]) => string): Note[] {
  const groups = new Map<string, Note[]>();
  for (const note of notes) {
    const key = `${note.outcome}：${note.text}`;
    groups.set(key, [...(groups.get(key) ?? []), note]);
  }
  return [...groups.values()].map((same) => ({ ...same[0], name: join([...new Set(same.map(({ name }) => name))]) }));
}

/** 一个工作区或一个仓库的结果。是否已经开始只看各仓：工作区的说明可能在开始之前就写好。 */
function outcomeOf(steps: readonly JobStep[], isLost: boolean): JobOutcome {
  const repos = steps.filter(({ repo }) => repo !== undefined);
  const has = (status: JobStep["status"]): boolean => steps.some((step) => step.status === status);
  if (has("failed")) return "failed";
  if (has("running") || has("pending")) {
    if (isLost) return "unknown";
    return has("running") || repos.some(({ status }) => status !== "pending") ? "running" : "waiting";
  }
  return (repos.length > 0 ? repos : steps).every(({ status }) => status === "done") ? "done" : "skipped";
}

/** 步骤的说明写在哪一行。工作区自己的「已跳过」只是说明（例如根目录文件与主工作区不同，没有覆盖），除非整个工作区都被跳过。 */
function noteOutcome({ status, repo }: JobStep, item: JobOutcome | null): JobOutcome {
  if (status !== "skipped") return status === "failed" ? "failed" : "done";
  return item === "skipped" || (item === "failed" && repo !== undefined) ? item : "notice";
}

/** message 说的是同一件事，而且更具体，有它时不再写类别。 */
function noteOf(step: JobStep, item: JobOutcome | null): Note[] {
  const { repo = "", status, blockedReason, message } = step;
  const text = message ?? (blockedReason === undefined ? undefined : blockedText(blockedReason));
  if (text === undefined || PLAIN.has(text) || status === "pending" || status === "running") return [];
  return [{ outcome: noteOutcome(step, item), name: repo, text }];
}

/** project 是所属项目的名称，只有一个项目时省略。 */
export function jobReport(snapshot: JobSnapshot, label?: string, project?: string): JobReport {
  const { kind, status } = snapshot;
  const steps = snapshot.steps.filter(({ isNote }) => !isNote);
  // 收集知识的步骤是各个来源，不是同一个工作区的各仓
  const byRepo = kind !== "collect" && steps.some(({ repo }) => repo !== undefined) && steps.every(({ desk }) => desk === steps[0].desk);
  const groups = new Map<string, JobStep[]>(); // 逐仓写时，键为空的是整个工作区的说明
  for (const step of steps) {
    const key = byRepo ? step.repo ?? "" : step.desk;
    groups.set(key, [...(groups.get(key) ?? []), step]);
  }

  const items: Array<{ name: string; outcome: JobOutcome }> = [];
  const notes: Note[] = [];
  for (const [name, own] of groups) {
    const outcome = byRepo && name === "" ? null : outcomeOf(own, status === "lost");
    if (outcome !== null) items.push({ name, outcome });
    const active = own.flatMap(({ repo, status: state }) => (repo !== undefined && (state === "running" || state === "pending") ? [repo] : []));
    // 整个工作区的步骤只有需要较长时间的才会是进行中，例如删除之前的备份
    if (outcome === null) for (const { status: state, message } of own) if (state === "running" && message !== undefined) notes.push({ outcome: status === "lost" ? "unknown" : "running", name, text: message });
    if (outcome === "running" && !byRepo && active.length > 0) notes.push({ outcome, name, text: joinNames(active) });
    for (const { name: repos, ...note } of merged(own.flatMap((step) => noteOf(step, outcome)), joinNames)) {
      notes.push({ ...note, name, text: byRepo || repos === "" ? note.text : `${repos}：${note.text}` });
    }
  }

  // 不是执行结果的说明，工作区可能不在这次操作之内，所以总是写明是哪一个
  for (const step of snapshot.steps) if (step.isNote) notes.push(...noteOf(step, null).map((note) => ({ ...note, name: step.desk })));

  const join = byRepo ? joinNames : joinDesks;
  const rows = OUTCOMES.flatMap((outcome): JobRow[] => {
    const names = items.filter((item) => item.outcome === outcome).map(({ name }) => name);
    const own = notes.filter((note) => note.outcome === outcome);
    // 完成的工作区总是全部列出，说明另写；其余的写在各自的说明之前
    const bare = outcome === "done" && !byRepo ? names : names.filter((name) => !own.some((note) => note.name === name));
    const lines = [
      ...(bare.length === 0 ? [] : [{ names: join(bare), text: null }]),
      // 进行中的说明是还没有完成的仓库，合并之后分不清属于哪一个
      ...(outcome === "running" ? own : merged(own, join)).map(({ name, text }) => ({ names: name, text })),
    ];
    return lines.length === 0 ? [] : [{ outcome, count: names.length, lines }];
  });

  const action = jobName(snapshot, label);
  const lead = action !== undefined && byRepo ? `${action} ${steps[0].desk}` : action;
  return { status, name: lead === undefined ? undefined : withProject(lead, project), byRepo, total: items.length, rows, ...(kind === "index" && status === "running" ? { hint: "可以照常使用工作区" } : {}) };
}

export interface TitlePart { text: string; danger?: boolean }

/** 写明完成数、总数与没有完成的数量。逐段返回：失败数要用红字，数量不能在中间折行。 */
export function jobTitle({ status, name, byRepo, total, rows, hint }: JobReport): TitlePart[] {
  const countOf = (outcome: JobOutcome): number => rows.find((row) => row.outcome === outcome)?.count ?? 0;
  const lead = name === undefined ? "" : `${name}：`;
  if (total === 0) return [{ text: `${lead}${STATUS_TEXT[status]}` }];
  const [failed, skipped] = [countOf("failed"), countOf("skipped")];
  const lost = `${name === undefined ? "" : `${name}${/[\w]$/.test(name) ? " " : ""}的`}进度已丢失，此前 `;
  // 没有哪个仓库失败，而操作仍没有完成，例如全部重置之后保存记录失败
  const unfinished = status === "failed" && failed === 0 ? `${STATUS_TEXT.failed}，` : "";
  return [
    { text: status === "lost" ? lost : `${lead}${unfinished}` },
    { text: `${countOf("done")} / ${total} ${byRepo ? "个仓库完成" : "完成"}` },
    ...(failed === 0 ? [] : [{ text: "，" }, { text: `${failed} 个失败`, danger: true }]),
    ...(skipped === 0 ? [] : [{ text: "，" }, { text: `${skipped} 个已跳过` }]),
    ...(hint === undefined ? [] : [{ text: "，" }, { text: hint }]),
  ];
}

/** 失败的原因很多时只念前几条，其余在明细中。 */
const SPOKEN_FAILURES = 3;

/** 读屏念出的进度，只随状态变化，不逐步骤念；结束时念标题与失败原因。snapshot 为 null 时还没有读到。 */
export function jobSpeech(snapshot: JobSnapshot | null, reconnecting: boolean, label?: string, project?: string): string | null {
  if (snapshot === null) return reconnecting ? "正在重新连接" : "正在读取进度";
  const { kind, status, blockedReason, steps } = snapshot;
  if (reconnecting || status === "running") {
    const state = reconnecting ? "正在重新连接" : STATUS_TEXT[status];
    const action = jobName(snapshot, label);
    if (action === undefined) return state;
    const name = withProject(action, project);
    const desks = kind === "collect" ? [] : [...new Set(steps.filter(({ isNote }) => !isNote).map(({ desk }) => desk))]; // 收集时逐个加入，会反复念
    return `${name}${desks.length === 0 ? "" : `，${shortList(desks, "个工作区")}`}：${state}`;
  }
  if (status === "lost" && steps.length === 0) return null; // 没有别的内容，由提示框念
  const report = jobReport(snapshot, label, project);
  const failures = (report.rows.find(({ outcome }) => outcome === "failed")?.lines ?? [])
    .flatMap(({ names, text }) => (text === null ? [] : [names === "" ? text : `${names}：${text}`]));
  return [
    jobTitle(report).map(({ text }) => text).join(""),
    ...(blockedReason === undefined ? [] : [blockedText(blockedReason)]),
    ...failures.slice(0, SPOKEN_FAILURES),
    ...(failures.length > SPOKEN_FAILURES ? [`另有 ${failures.length - SPOKEN_FAILURES} 条失败原因`] : []),
  ].join("。");
}

/** 全部步骤成功，没有需要用户看的内容：自动收起，几个合成一张卡片。 */
export const isAllDone = ({ status, blockedReason, needsConfirm = [], steps }: JobSnapshot): boolean =>
  status === "succeeded" && blockedReason === undefined && needsConfirm.length === 0 && steps.every((step) => step.status === "done");

// ---- 监听 ----

/** 插件重启后只返回空的步骤，所以沿用丢失之前最后一次的内容。已经结束的结果不变。 */
export function keepLast(last: JobSnapshot | null, next: JobSnapshot): JobSnapshot {
  if (next.status !== "lost" || last === null || last.jobId !== next.jobId) return next;
  return last.status === "running" ? { ...last, status: "lost" } : last;
}

/** 正在监听的进度是否处于断线或重新订阅中。已收到过快照而仍在 connecting，说明是在重新订阅。 */
export function isReconnecting({ online, subscription, received }: { online: boolean; subscription: string; received: boolean }): boolean {
  return !online || subscription === "error" || subscription === "closed" || (received && subscription === "connecting");
}

/** job 结束后是否需要补注册 Workspace：新建的书桌需要注册；拆除已归档 Workspace 而没有完成的，需要恢复。 */
export function needsWorkspaceRegister({ kind, status }: JobSnapshot): boolean {
  if (status === "lost") return true; // 不知道原来执行到哪一步
  if (status === "running") return false;
  return kind === "expand" || (kind === "remove" && status !== "succeeded");
}

// ---- 页面顶部的进度 ----

export interface JobEntry {
  jobId: string;
  poolId: string;
  /** 用户点的操作的名称，见 jobName。 */
  label?: string;
  /** 从这张书桌的详情中发起。 */
  desk?: string;
  /** 正显示在书桌的详情中，页面顶部不重复显示。 */
  inDetail: boolean;
  /** 收尾全部完成，此时才能关闭。 */
  settled: boolean;
  succeeded: boolean;
  /** 补注册 Workspace 的失败说明。 */
  errors: string[];
  /** 重置成功后要改回的侧栏名称。 */
  rename?: SidebarRename;
  /** 改回侧栏名称的失败说明。 */
  renameError?: string;
}

/** 没有需要用户看的内容，可以收成一行。 */
export const isJobDone = (job: JobEntry): boolean => job.settled && job.succeeded && jobProblem(job) === null;

/** job 结束之后的步骤没有成功时的标题。 */
export function jobProblem({ errors, renameError }: Pick<JobEntry, "errors" | "renameError">): string | null {
  if (errors.length > 0) return "添加到 Paseo 失败";
  return renameError === undefined ? null : "侧栏名称没有改回";
}

type NewJob = Pick<JobEntry, "jobId" | "poolId" | "label" | "desk" | "rename">;

/** 加入一个 job，已有的不重复。从详情中再次发起时换掉上一次已经结束的：结果在详情中看过。 */
export function withJob(jobs: readonly JobEntry[], added: NewJob): readonly JobEntry[] {
  if (jobs.some(({ jobId }) => jobId === added.jobId)) return jobs;
  const isReplaced = ({ poolId, desk, settled }: JobEntry): boolean => settled && desk !== undefined && desk === added.desk && poolId === added.poolId;
  return [...jobs.filter((job) => !isReplaced(job)), { ...added, inDetail: false, settled: false, succeeded: false, errors: [] }];
}

/** 一个系统中各书桌的详情要显示的 job，以书桌名为键。 */
export const detailJobs = (jobs: readonly JobEntry[], poolId: string): Readonly<Record<string, string>> =>
  Object.fromEntries(jobs.flatMap((job) => (job.poolId === poolId && job.desk !== undefined ? [[job.desk, job.jobId]] : [])));
