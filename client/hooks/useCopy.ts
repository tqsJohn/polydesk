import { useContext, useState } from "react";
import { copyText } from "@getpaseo/plugin/client/ui";
import { errorText } from "../logic/messages";
import { AnnouncerContext } from "./announce";

/** 复制文字。outcome 是最近一次的结果，由调用方显示在按钮附近；每次复制都会念出。 */
export function useCopy(): { outcome: { text: string; message: string } | null; copy(text: string): void } {
  const { say } = useContext(AnnouncerContext);
  const [outcome, setOutcome] = useState<{ text: string; message: string } | null>(null);
  function copy(text: string): void {
    const finish = (message: string): void => {
      setOutcome({ text, message });
      say(message);
    };
    copyText(text).then(() => finish("已复制"), (failure: unknown) => finish(`复制失败，请手动选择文字：${errorText(failure)}`));
  }
  return { outcome, copy };
}
