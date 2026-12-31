// 读屏播报：同一时间只写进最上层的播报区。对话框打开时，读屏读不到页面上的。

/** 播报区要先存在、之后才写入，读屏才会念，所以都晚一点写。这段时间内又变化的只念最后一次。 */
export const SPEAK_DELAY_MS = 300;
/** 页面与对话框会同时报告同一个 job，这段时间内相同的只念一遍。 */
export const REPEAT_MS = 1_000;

export interface Announcer {
  /** 返回取消函数，已经写入的不受影响。 */
  say(text: string): () => void;
  /** 登记一个播报区，后登记的在上层。返回注销函数。 */
  attach(write: (text: string) => void): () => void;
}

export function createAnnouncer(): Announcer {
  const regions: Array<(text: string) => void> = [];
  const recent = new Set<string>();
  function speak(text: string): void {
    if (recent.has(text)) return;
    recent.add(text);
    setTimeout(() => recent.delete(text), REPEAT_MS);
    regions.at(-1)?.(text);
  }
  return {
    say(text) {
      const timer = setTimeout(() => speak(text), SPEAK_DELAY_MS);
      return () => clearTimeout(timer);
    },
    attach(write) {
      regions.push(write);
      return () => void regions.splice(regions.indexOf(write), 1);
    },
  };
}

/** 「3 分钟前」每分钟都会变，留着会重复念。 */
export const spokenText = (text: string): string => text.replace(/（(刚刚|\d+ (分钟|小时|天)前)）/g, "");
