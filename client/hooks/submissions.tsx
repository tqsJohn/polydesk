// 提交的结果总要有地方看：对话框或那块画面还在时由它自己显示，已经关闭或离开的显示在页面顶部，整个页面都不在了就用宿主的 toast。
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useToast } from "@getpaseo/plugin/client/ui";
import type { Problem } from "../logic/messages";
import {
  begun, closed, dismissed, ended, filled, left, opened, type Reopen, reopened, type Submission, type Unfinished, unfinishedSpeech,
} from "../logic/submissions";

/** 提交的对话框，或页面中的一块画面，与保存它们的页面之间的联系。 */
export interface SubmissionPlace {
  onBegin(): void;
  /** isShown 是发起它的组件还在不在；对话框隐藏时仍在。 */
  onEnd(unfinished: Unfinished | null, isShown: boolean, reopen: Reopen | null): void;
  onFilled(isFilled: boolean): void;
}

const NOWHERE: SubmissionPlace = { onBegin: () => undefined, onEnd: () => undefined, onFilled: () => undefined };

/** Modal 的内容取不到，要在它之外使用。 */
export const SubmissionContext = createContext(NOWHERE);

/** task 自己显示原因、不抛错，返回没有完成的原因；完成了，或之后由进度卡显示的为 null。name 是操作的名称，返回的内容中另有 name 的以那个为准。 */
export type Submit = (name: string, task: () => Promise<(Problem & { name?: string }) | null>, reopen?: Reopen) => Promise<void>;

/** 请求返回时组件还在不在。 */
function useMounted(): { readonly current: boolean } {
  const isMounted = useRef(false);
  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);
  return isMounted;
}

/** 发出会改变数据的请求。只读取的不用它：关闭之后没有完成也不需要提示。 */
export function useSubmit(): Submit {
  const { onBegin, onEnd } = useContext(SubmissionContext);
  const isMounted = useMounted();
  return async (name, task, reopen) => {
    onBegin();
    const problem = await task();
    onEnd(problem === null ? null : { name, ...problem }, isMounted.current, reopen ?? null);
  };
}

export interface SubmissionList<D> {
  list: ReadonlyArray<Submission<D>>;
  open(dialog: D): void;
  close(id: number): void;
  reopen(id: number): void;
  dismiss(id: number): void;
  /** 对话框的，每个一份。 */
  placeOf(id: number): SubmissionPlace;
  /** 页面中没有对话框的操作共用。 */
  page: SubmissionPlace;
}

/** 页面与工作区面板各用一个。 */
export function useSubmissions<D>(): SubmissionList<D> {
  const toast = useToast();
  const [list, setList] = useState<ReadonlyArray<Submission<D>>>([]);
  const lastId = useRef(0);
  const isMounted = useMounted();

  const nextId = (): number => (lastId.current += 1);
  /** 内容随页面一起丢失，只能写出原因。 */
  const leave = (unfinished: Unfinished | null): void => {
    if (unfinished !== null) toast.error(unfinishedSpeech(unfinished));
  };

  return {
    list,
    open(dialog) {
      const id = nextId();
      const now = Date.now();
      setList((current) => opened(current, id, dialog, now));
    },
    close(id) {
      const now = Date.now();
      setList((current) => closed(current, id, now));
    },
    reopen(id) {
      const item = list.find((submission) => submission.id === id);
      if (item === undefined) return;
      if (item.dialog !== null) {
        const now = Date.now();
        setList((current) => reopened(current, id, now));
        return;
      }
      setList((current) => dismissed(current, id));
      item.reopen?.run(item.unfinished?.text ?? "");
    },
    dismiss: (id) => setList((current) => dismissed(current, id)),
    placeOf: (id) => ({
      onBegin: () => setList((current) => begun(current, id)),
      onEnd(unfinished) {
        const now = Date.now();
        if (isMounted.current) setList((current) => ended(current, id, unfinished, now));
        else leave(unfinished);
      },
      onFilled: (isFilled) => setList((current) => filled(current, id, isFilled)),
    }),
    page: {
      ...NOWHERE,
      onEnd(unfinished, isShown, reopen) {
        if (unfinished === null || isShown) return;
        if (!isMounted.current) {
          leave(unfinished);
          return;
        }
        const id = nextId();
        setList((current) => left(current, id, unfinished, reopen));
      },
    },
  };
}
