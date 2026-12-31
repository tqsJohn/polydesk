// 只有 Web 端才有的 DOM 操作。项目没有引入 DOM 的类型，这里只写用到的。
export interface WebNode {
  parentElement: WebNode | null;
  isConnected: boolean;
  scrollTop: number;
  contains(node: WebNode): boolean;
  matches(selector: string): boolean;
  getBoundingClientRect(): { top: number; bottom: number };
  querySelector(selector: string): WebNode | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  focus(options: { preventScroll: boolean }): void;
}
declare const getComputedStyle: (node: WebNode) => { overflowY: string };
declare const document: { body: WebNode; activeElement: WebNode | null };
declare const matchMedia: (query: string) => {
  matches: boolean;
  addEventListener(type: "change", onChange: () => void): void;
  removeEventListener(type: "change", onChange: () => void): void;
};
declare const MutationObserver: new (onChange: () => void) => {
  observe(node: WebNode, options: { childList: boolean; subtree: boolean }): void;
  disconnect(): void;
};

const GAP = 8;

/**
 * 把 node 滚动到固定在底部的 bar 之上，放不下时露出开头。
 * 不用 scrollIntoView：它不知道有 bar，加上 scroll-margin 又会连同外层一起滚动，使手机上的面板错位。
 */
export function scrollAbove(bar: WebNode, node: WebNode): void {
  let scroller = bar.parentElement;
  while (scroller !== null && getComputedStyle(scroller).overflowY !== "auto") scroller = scroller.parentElement;
  if (scroller === null || bar.contains(node)) return;
  const { top, bottom } = node.getBoundingClientRect();
  const hidden = bottom + GAP - bar.getBoundingClientRect().top;
  const room = top - GAP - scroller.getBoundingClientRect().top;
  scroller.scrollTop += Math.max(0, Math.min(hidden, room));
}

/** 直接写到元素上：经由宿主的 Pressable 传 aria-disabled 时，button 会连带设上 disabled，焦点就丢了。 */
export function markDisabled(button: WebNode, isDisabled: boolean): void {
  if (isDisabled) button.setAttribute("aria-disabled", "true");
  else button.removeAttribute("aria-disabled");
}

// ---- 减少动态效果 ----

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)");

export const isMotionReduced = (): boolean => reducedMotion().matches;

/** 用户中途改了系统设置时通知。返回停止的函数。 */
export function watchReducedMotion(onChange: () => void): () => void {
  const query = reducedMotion();
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

// ---- 焦点 ----

/** 焦点所在的元素，之后是它的各级上层，到 root 为止。 */
export type FocusPath = readonly WebNode[];

/** root 中的焦点；焦点在 root 渲染出来、却不在其中的内容（如菜单）上时为 null。 */
export function focusPath(root: WebNode, focused: WebNode): FocusPath | null {
  if (!root.contains(focused)) return null;
  const path = [focused];
  for (let node = focused; node !== root && node.parentElement !== null; node = node.parentElement) path.push(node.parentElement);
  return path;
}

/**
 * 获得焦点的元素被移除后，浏览器让焦点落到 body，键盘用户得从页面开头重来。此时改为放到 landing 给出的元素上。
 * 元素还在的不处理：菜单与对话框关闭时，焦点另有归还（见 returnFocus）。返回停止的函数。
 */
export function watchLostFocus(lastPath: () => FocusPath, landing: (path: FocusPath) => WebNode | null): () => void {
  const observer = new MutationObserver(() => {
    const path = lastPath();
    if (path.length === 0 || path[0].isConnected || document.activeElement !== document.body) return;
    landing(path)?.focus({ preventScroll: true }); // 手机上的面板会连同外层一起滚动
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}

/** 现在的焦点，没有时为 body。 */
export const focusedPath = (): FocusPath => focusPath(document.body, document.activeElement ?? document.body) ?? [document.body];

/** 用键盘移到的才需要标出焦点，点鼠标带来的不用。 */
export const isFocusVisible = (node: WebNode): boolean => node.matches(":focus-visible");

/** 焦点不在任何元素上时才放回 path 中的元素，它已不在时放到离它最近的标题。返回是否不必再等。 */
export function focusIfLost(path: FocusPath): boolean {
  if (document.activeElement !== document.body) return false;
  (path[0].isConnected ? path[0] : nearestTitle(path))?.focus({ preventScroll: true });
  return true;
}

const CLOSING_MS = 1_000;

/**
 * 对话框关闭后把焦点还给打开它的按钮，opener 为打开时的 focusedPath。宿主在宽屏自己会还，手机宽度的底部面板不会。
 * 面板收起需要一点时间，其中获得焦点的元素这之后才被移除；用户已经把焦点移到别处的不动。
 */
export function returnFocus(opener: FocusPath): void {
  if (focusIfLost(opener)) return;
  const observer = new MutationObserver(() => (focusIfLost(opener) ? observer.disconnect() : undefined));
  observer.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => observer.disconnect(), CLOSING_MS);
}

/** 可以放焦点的标题（UiText 的 focusable）。 */
const LANDINGS = ':is(h1, h2, h3)[tabindex="-1"]';

/** 对话框内容的 testID。手机宽度时宿主用底部面板显示，它没有 aria-modal。 */
export const DIALOG_ID = "polydesk-dialog";

/** 用于页面：从原来的位置往上找离得最近的，通常是所在项目的名称。对话框打开时不移动，等它关闭。 */
export function nearestTitle(path: FocusPath): WebNode | null {
  if (document.body.querySelector(`[aria-modal="true"], [data-testid="${DIALOG_ID}"]`) !== null) return null;
  for (const node of path) {
    const found = node.isConnected ? node.querySelector(LANDINGS) : null;
    if (found !== null) return found;
  }
  return null;
}
