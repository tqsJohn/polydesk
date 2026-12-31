import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { focusedPath, focusPath, isMotionReduced, markDisabled, nearestTitle, returnFocus, scrollAbove, watchLostFocus, watchReducedMotion, type WebNode } from "./web";

interface FakeNode extends WebNode { overflowY: string }

/** y 是没有滚动时的位置；scroller 有值时随它滚动。 */
function node(y: number, height: number, parentElement: FakeNode | null, { overflowY = "visible", scroller = null as FakeNode | null } = {}): FakeNode {
  const self: FakeNode = {
    parentElement, overflowY, scrollTop: 0, isConnected: true,
    contains(other) {
      for (let item: WebNode | null = other; item !== null; item = item.parentElement) if (item === self) return true;
      return false;
    },
    querySelector: () => null, matches: () => false,
    setAttribute: () => undefined,
    removeAttribute: () => undefined,
    focus: () => undefined,
    getBoundingClientRect: () => ({ top: y - (scroller?.scrollTop ?? 0), bottom: y + height - (scroller?.scrollTop ?? 0) }),
  };
  return self;
}

/** 只关心层级。 */
const child = (parentElement: FakeNode | null, fields: Partial<WebNode> = {}): FakeNode => Object.assign(node(0, 0, parentElement), fields);

describe("scrollAbove", () => {
  beforeEach(() => void vi.stubGlobal("getComputedStyle", (target: FakeNode) => ({ overflowY: target.overflowY })));
  afterEach(() => void vi.unstubAllGlobals());

  // 内容区 100～500，底栏固定在 440～500
  const outer = node(0, 844, null, { overflowY: "hidden" });
  const setup = () => {
    const scroller = node(100, 400, outer, { overflowY: "auto" });
    const content = node(100, 900, scroller, { scroller });
    return { scroller, bar: node(440, 60, content), item: (y: number, height: number) => node(y, height, content, { scroller }) };
  };

  it("被底栏盖住的滚动到它之上，只滚动内容区，不动外层", () => {
    const { scroller, bar, item } = setup();
    scrollAbove(bar, item(430, 40));
    expect([scroller.scrollTop, outer.scrollTop]).toEqual([38, 0]);
  });

  it("没有被盖住的、底栏自己都不滚动", () => {
    const { scroller, bar, item } = setup();
    scrollAbove(bar, item(300, 40));
    scrollAbove(bar, bar);
    expect(scroller.scrollTop).toBe(0);
  });

  it("放不下时露出开头", () => {
    const { scroller, bar, item } = setup();
    scrollAbove(bar, item(300, 600));
    expect(scroller.scrollTop).toBe(192);
    scrollAbove(bar, item(300, 700)); // 变长之后不再移动
    expect(scroller.scrollTop).toBe(192);
  });
});

describe("markDisabled", () => {
  it("只写 aria-disabled，恢复时去掉", () => {
    const attributes = new Map<string, string>();
    const button = child(null, { setAttribute: (name, value) => void attributes.set(name, value), removeAttribute: (name) => void attributes.delete(name) });
    markDisabled(button, true);
    expect([...attributes]).toEqual([["aria-disabled", "true"]]);
    markDisabled(button, false);
    expect(attributes.size).toBe(0);
  });
});

describe("减少动态效果", () => {
  afterEach(() => void vi.unstubAllGlobals());

  it("取系统设置；中途改动时通知，停止之后不再通知", () => {
    const listeners = new Set<() => void>();
    const query = { matches: false, addEventListener: (_type: string, listener: () => void) => void listeners.add(listener), removeEventListener: (_type: string, listener: () => void) => void listeners.delete(listener) };
    const matchMedia = vi.fn(() => query);
    vi.stubGlobal("matchMedia", matchMedia);
    const onChange = vi.fn();
    const stop = watchReducedMotion(onChange);
    expect(isMotionReduced()).toBe(false);
    query.matches = true;
    listeners.forEach((listener) => listener());
    expect([isMotionReduced(), onChange.mock.calls.length]).toEqual([true, 1]);
    stop();
    expect(listeners.size).toBe(0);
    expect(matchMedia).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)");
  });
});

describe("焦点所在的元素被移除", () => {
  let changed: () => void;
  let stopped: boolean;
  const page = { body: child(null), activeElement: null as WebNode | null };
  beforeEach(() => {
    stopped = false;
    page.body = child(null);
    page.activeElement = page.body;
    vi.stubGlobal("document", page);
    vi.stubGlobal("MutationObserver", class {
      constructor(onChange: () => void) {
        changed = onChange;
      }
      observe(): void {}
      disconnect(): void {
        stopped = true;
      }
    });
  });
  afterEach(() => void vi.unstubAllGlobals());

  it("focusPath 从获得焦点的元素到容器；不在容器中的（如菜单）为 null", () => {
    const root = child(page.body);
    const card = child(root);
    const button = child(card);
    expect(focusPath(root, button)).toEqual([button, card, root]);
    expect(focusPath(root, root)).toEqual([root]);
    expect(focusPath(root, child(page.body))).toBeNull();
  });

  it("移除后放到 landing 给出的元素上，不滚动", () => {
    const focus = vi.fn();
    const button = child(page.body);
    const stop = watchLostFocus(() => [button, page.body], () => child(page.body, { focus }));
    changed();
    expect(focus).not.toHaveBeenCalled(); // 元素还在，是用户点了空白处
    button.isConnected = false;
    page.activeElement = child(page.body);
    changed();
    expect(focus).not.toHaveBeenCalled(); // 焦点已经在别处
    page.activeElement = page.body;
    changed();
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    stop();
    expect(stopped).toBe(true);
  });

  it("还没有获得过焦点，或没有合适的元素时不处理", () => {
    const landing = vi.fn(() => null);
    watchLostFocus(() => [], landing);
    changed();
    expect(landing).not.toHaveBeenCalled();
    watchLostFocus(() => [child(null, { isConnected: false })], landing);
    changed();
    expect(landing).toHaveBeenCalledOnce();
  });

  it("returnFocus 等面板收起、其中获得焦点的元素被移除后，还给打开它的按钮", () => {
    const focus = vi.fn();
    const inside = child(page.body);
    page.activeElement = inside;
    returnFocus([child(page.body, { focus }), page.body]);
    changed();
    expect(focus).not.toHaveBeenCalled();
    page.activeElement = page.body;
    changed();
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    expect(stopped).toBe(true);
  });

  it("returnFocus 已经收起的立即归还；打开它的按钮已不在时放到离它最近的标题", () => {
    const [button, title] = [vi.fn(), vi.fn()];
    const card = child(page.body, { querySelector: () => child(null, { focus: title }) });
    returnFocus([child(card, { focus: button }), card]);
    expect([button, title].map(({ mock }) => mock.calls.length)).toEqual([1, 0]);
    returnFocus([child(card, { focus: button, isConnected: false }), card]);
    expect([button, title].map(({ mock }) => mock.calls.length)).toEqual([1, 1]);
  });

  it("focusedPath 从焦点到 body；没有焦点时只有 body", () => {
    const card = child(page.body);
    const button = child(card);
    page.activeElement = button;
    expect(focusedPath()).toEqual([button, card, page.body]);
    page.activeElement = null;
    expect(focusedPath()).toEqual([page.body]);
  });

  it("nearestTitle 取仍在的最近一层中的标题；对话框打开时不移动", () => {
    const [title, outer] = [child(page.body), child(page.body)];
    const content = child(page.body, { querySelector: () => outer });
    const pool = child(content, { querySelector: () => title });
    const card = child(pool, { isConnected: false, querySelector: () => child(null) });
    expect(nearestTitle([card, pool, content])).toBe(title);
    pool.isConnected = false;
    expect(nearestTitle([card, pool, content])).toBe(outer);
    expect(nearestTitle([card])).toBeNull();
    page.body.querySelector = () => child(page.body);
    expect(nearestTitle([card, pool, content])).toBeNull();
  });
});
