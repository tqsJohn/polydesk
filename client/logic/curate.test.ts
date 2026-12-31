import { describe, expect, it } from "vitest";
import { agentProvider, CREATED_TEXT, type CurateInput, curateView, startNote } from "./curate";
import type { InboxOutput } from "./knowledge";

const ready: InboxOutput = { pending: 2, autoPending: 3, instruction: "# 审核待入库的知识", mainWorkspaceId: "wks_1", warnings: [] };
const view = (input: Partial<CurateInput> = {}) =>
  curateView({ output: ready, loading: false, error: null, includeAuto: false, provider: "claude/opus", ...input });

describe("agentProvider", () => {
  it("由 provider 与 model 组成，model 中的斜杠保留", () => {
    expect(agentProvider({ provider: "claude", model: "opus" })).toBe("claude/opus");
    expect(agentProvider({ provider: "opencode", model: "openrouter/qwen" })).toBe("opencode/openrouter/qwen");
  });

  it("没有 Agent，或缺少 provider、model 时为 null", () => {
    expect(agentProvider(null)).toBeNull();
    expect(agentProvider({ provider: "claude", model: null })).toBeNull();
    expect(agentProvider({ provider: "claude", model: "" })).toBeNull();
    expect(agentProvider({ provider: "", model: "opus" })).toBeNull();
  });
});

it("开始之前与新建之后都提醒可能要审批，以及在哪里批准", () => {
  for (const text of [startNote("claude/opus"), CREATED_TEXT]) expect(text).toContain("可能会等待审批，请在主工作区里批准");
  expect(startNote("claude/opus")).toContain("将使用 claude/opus");
});

describe("curateView", () => {
  it("指令、主书桌的 Workspace 与模型都有时可以新建 Agent，也可以复制", () => {
    expect(view()).toEqual({ canStart: true, canCopy: true, hint: null });
  });

  it("缺少任何一个时都不能新建 Agent，原因各不相同；只要有指令就能复制", () => {
    const missing = {
      provider: view({ provider: null }),
      workspace: view({ output: { ...ready, mainWorkspaceId: undefined } }),
      empty: view({ output: { ...ready, pending: 0, instruction: "" } }),
      omitted: view({ output: { mainWorkspaceId: "wks_1", detail: "待审条数读取失败：超时", warnings: [] } }),
    };
    expect(missing.provider).toEqual({ canStart: false, canCopy: true, hint: "未找到最近使用的模型，请复制指令，在主工作区新建 Agent 后粘贴" });
    expect(missing.workspace).toEqual({ canStart: false, canCopy: true, hint: "主工作区未在 Paseo 中打开，请先点「打开主工作区」" });
    expect(missing.empty).toEqual({ canStart: false, canCopy: false, hint: "没有手动暂存的知识，可以勾选包含自动暂存的知识" });
    expect(missing.omitted).toEqual({ canStart: false, canCopy: false, hint: "待审条数读取失败：超时" });
    expect(new Set(Object.values(missing).map(({ hint }) => hint)).size).toBe(4);
  });

  it("没有自动暂存的，或已经勾选时，不再建议勾选", () => {
    const empty = { ...ready, pending: 0, instruction: "" };
    expect(view({ output: { ...empty, autoPending: 0 } }).hint).toBe("没有待审核的知识");
    expect(view({ output: empty, includeAuto: true }).hint).toBe("没有待审核的知识");
  });

  it("指令省略而没有 detail 时，按 blockedReason 说明；都没有时也有说明", () => {
    const hints = [view({ output: { blockedReason: "registry_error", warnings: [] } }), view({ output: { warnings: [] } }), view({ output: null })];
    for (const { canStart, canCopy, hint } of hints) {
      expect([canStart, canCopy]).toEqual([false, false]);
      expect(hint).toMatch(/\S/);
    }
    expect(hints[0]?.hint).not.toBe(hints[1]?.hint);
  });

  it("重新读取期间与失败之后，不使用上一次的指令", () => {
    expect(view({ loading: true })).toEqual({ canStart: false, canCopy: false, hint: "正在读取" });
    expect(view({ error: "连接已断开" })).toEqual({ canStart: false, canCopy: false, hint: "连接已断开" });
    expect(view({ loading: true, error: "连接已断开" }).hint).toBe("正在读取");
  });
});
