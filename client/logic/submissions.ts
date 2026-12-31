// 请求还没有返回时，用户可能已经关闭对话框或离开那块画面。页面保存每一次提交，之后失败的才有地方提示，填写的内容也还在。
import type { Problem } from "./messages";

/** 没有完成的操作。name 用界面上的叫法，对象写在括号里，如「重置工作区（work4）」。 */
export type Unfinished = Problem & { name: string };

/** 页面中的操作（没有对话框）怎样回到原处，text 是没有完成的原因。 */
export interface Reopen { filled: boolean; run(text: string): void }

export interface Submission<D> {
  id: number;
  /** 页面中的操作没有对话框，为 null。 */
  dialog: D | null;
  /** 为 false 时只隐藏，组件与其中填写的内容都还在。 */
  open: boolean;
  /** 请求还没有返回。 */
  pending: boolean;
  /** 有填过、而还没有成功提交的内容。 */
  filled: boolean;
  /** 最近一次请求没有完成时，要给用户看的内容。 */
  unfinished: Unfinished | null;
  /** 最近一次请求返回的时间，毫秒。 */
  endedAt: number;
  /** 只用于没有对话框的，为 null 时不能回到原处。 */
  reopen: Reopen | null;
}

type Submissions<D> = ReadonlyArray<Submission<D>>;

const edit = <D>(list: Submissions<D>, id: number, change: (item: Submission<D>) => Array<Submission<D>>): Submissions<D> =>
  list.flatMap((item) => (item.id === id ? change(item) : [item]));

const NEW = { open: false, pending: false, filled: false, unfinished: null, endedAt: 0, reopen: null } as const;

// ---- 对话框 ----

/** 手机上点遮罩或下拉时，面板先收起，约 0.7 秒后才通知关闭。这期间失败的写在已经收起的面板里，用户没有看到。 */
const UNSEEN_MS = 1_000;

/** 请求途中关闭的只隐藏，刚刚没有完成的也是，其余移除。已经隐藏的不变：手机上的面板收起之后会再通知一次关闭。 */
export const closed = <D>(list: Submissions<D>, id: number, now: number): Submissions<D> => edit(list, id, (item) => {
  if (!item.open) return [item];
  return item.pending || (item.unfinished !== null && now - item.endedAt < UNSEEN_MS) ? [{ ...item, open: false }] : [];
});

/** 同一时间只显示一个，原来显示着的照关闭处理。 */
const closedAll = <D>(list: Submissions<D>, now: number): Submissions<D> => list.reduce((rest, { id }) => closed(rest, id, now), list);

export const opened = <D>(list: Submissions<D>, id: number, dialog: D, now: number): Submissions<D> => [...closedAll(list, now), { ...NEW, id, dialog, open: true }];

export const reopened = <D>(list: Submissions<D>, id: number, now: number): Submissions<D> =>
  edit(closedAll(list, now), id, (item) => [{ ...item, open: true, endedAt: 0 }]);

/** 没有变化时返回原来的列表，页面不必重新渲染。 */
export const filled = <D>(list: Submissions<D>, id: number, isFilled: boolean): Submissions<D> =>
  list.some((item) => item.id === id && item.filled !== isFilled) ? edit(list, id, (item) => [{ ...item, filled: isFilled }]) : list;

// ---- 请求 ----

export const begun = <D>(list: Submissions<D>, id: number): Submissions<D> => edit(list, id, (item) => [{ ...item, pending: true, unfinished: null }]);

/** unfinished 为 null 时没有要给用户看的。对话框还开着的由它自己显示。 */
export const ended = <D>(list: Submissions<D>, id: number, unfinished: Unfinished | null, now: number): Submissions<D> =>
  edit(list, id, (item) => (item.open || unfinished !== null ? [{ ...item, pending: false, unfinished, endedAt: now }] : []));

/** 页面中的操作没有完成，而那块画面已经不在。 */
export const left = <D>(list: Submissions<D>, id: number, unfinished: Unfinished, reopen: Reopen | null): Submissions<D> =>
  [...list, { ...NEW, id, dialog: null, unfinished, reopen, filled: reopen?.filled ?? false }];

export const dismissed = <D>(list: Submissions<D>, id: number): Submissions<D> => list.filter((item) => item.id !== id);

// ---- 提示 ----

const VERDICT: Record<Problem["kind"], string> = { failed: "没有完成", unknown: "没有收到结果", decide: "还需要处理" };

/** project 是所属项目的名称，只有一个项目或 name 中已有时省略。 */
export const unfinishedTitle = ({ name, kind, text }: Unfinished, project?: string): string => `${project === undefined ? "" : `${project}：`}${name}${VERDICT[kind]}：${text}`;

/** 读屏与宿主的 toast 只有一段文字。 */
export const unfinishedSpeech = (unfinished: Unfinished, project?: string): string => [unfinishedTitle(unfinished, project), ...(unfinished.lines ?? [])].join("。");

/** reopenLabel 为 null 时不能回到原处。 */
export interface UnfinishedNotice<D> { id: number; dialog: D | null; unfinished: Unfinished; reopenLabel: "继续填写" | "重新打开" | null }

/** 页面顶部要显示的，每次没有完成的提交一条。 */
export const notices = <D>(list: Submissions<D>): Array<UnfinishedNotice<D>> => list.flatMap(({ id, dialog, open, unfinished, filled: isFilled, reopen }) =>
  (open || unfinished === null ? [] : [{ id, dialog, unfinished, reopenLabel: dialog === null && reopen === null ? null : isFilled ? "继续填写" : "重新打开" }]));
