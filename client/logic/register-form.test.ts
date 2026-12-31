import { describe, expect, it } from "vitest";
import { type PoolSummary, registerPoolRpc } from "../../shared/rpc";
import { blockedText } from "./messages";
import { addedText, closesAfterSubmit, formProblem, orderRefs, poolForm, registerLeftover, toRegisterInput, wrongField } from "./register-form";

const saved = (fields: Partial<PoolSummary> = {}): PoolSummary => ({
  id: "pool-1", name: "测试系统", rootDir: "/data/pool", mainDeskName: "work1", deskPrefix: "work", repos: [],
  syncFiles: [], copyIgnoredFiles: [], cacheDirNames: [], desks: [], quarantine: [], createdAt: "", updatedAt: "", ...fields,
});
const base = { name: "测试系统", rootDir: "/data/pool" };

describe("知识引擎", () => {
  it("没有设置过的按不使用显示，其余照原样", () => {
    expect(poolForm(null).knowledgeEngine).toBe("none");
    expect(poolForm(saved()).knowledgeEngine).toBe("none");
    for (const knowledgeEngine of ["evolve", "maestro"] as const) expect(poolForm(saved({ knowledgeEngine })).knowledgeEngine).toBe(knowledgeEngine);
  });

  it("只在与已保存的不同时提交", () => {
    const pool = saved({ knowledgeEngine: "evolve" });
    expect(toRegisterInput(poolForm(pool), pool, {})).toEqual(base);
    expect(toRegisterInput({ ...poolForm(pool), knowledgeEngine: "none" }, pool, {})).toEqual({ ...base, knowledgeEngine: "none" });
    expect(toRegisterInput({ ...poolForm(null), ...base, knowledgeEngine: "evolve" }, null, {})).toEqual({ ...base, knowledgeEngine: "evolve" });
  });

  it("旧版的 maestro：没有重新选择时不提交，不妨碍修改其他设置", () => {
    const pool = saved({ knowledgeEngine: "maestro" });
    const form = poolForm(pool);
    expect(toRegisterInput({ ...form, deskPrefix: "desk" }, pool, {})).toEqual({ ...base, deskPrefix: "desk" });
    for (const knowledgeEngine of ["none", "evolve"] as const) expect(toRegisterInput({ ...form, knowledgeEngine }, pool, {})).toEqual({ ...base, knowledgeEngine });
  });
});

describe("closesAfterSubmit", () => {
  const output = { warnings: [], needsDefaultRef: [] };

  it("新注册的系统可以启用 Evolve 时停留，保存设置时照常关闭", () => {
    expect(closesAfterSubmit(true, { ...output, wikiDetected: true })).toBe(false);
    expect(closesAfterSubmit(false, { ...output, wikiDetected: true })).toBe(true);
    expect(closesAfterSubmit(true, output)).toBe(true);
    expect(closesAfterSubmit(true, { ...output, wikiDetected: false })).toBe(true);
    // 重复添加同一目录：填写的内容已覆盖原来的设置，要停留说明；修改设置时总是 existed
    expect(closesAfterSubmit(true, { ...output, existed: true })).toBe(false);
    expect(closesAfterSubmit(false, { ...output, existed: true })).toBe(true);
  });

  it("有警告或没有选主干的子仓时都停留", () => {
    for (const isNew of [true, false]) {
      expect(closesAfterSubmit(isNew, { ...output, warnings: ["x"] })).toBe(false);
      expect(closesAfterSubmit(isNew, { ...output, needsDefaultRef: ["local"] })).toBe(false);
    }
  });
});

it("重复添加同一目录时写明已更新设置；旧版插件不返回 existed，按新添加写", () => {
  expect(addedText(true)).toBe("项目已存在，已更新设置");
  for (const existed of [false, undefined]) expect(addedText(existed)).toBe("项目已添加");
});

describe("orderRefs", () => {
  const refs = [
    "refs/heads/dev", "refs/heads/main", "refs/remotes/origin/a", "refs/remotes/origin/dev", "refs/remotes/origin/feature/dev",
    "refs/remotes/origin/main", "refs/remotes/upstream/dev", "refs/remotes/upstream/master",
  ];
  const common = ["refs/remotes/origin/dev", "refs/remotes/upstream/dev", "refs/remotes/origin/main", "refs/remotes/upstream/master"];
  // 本地分支与 feature/dev 不算
  const rest = ["refs/heads/dev", "refs/heads/main", "refs/remotes/origin/a", "refs/remotes/origin/feature/dev"];

  it("没有当前值时，各远端的 dev 在前，其次 main、master，其余顺序不变", () => {
    expect(orderRefs(refs, undefined)).toEqual([...common, ...rest]);
  });

  it("当前值在最前，只出现一次；已经不在列表中的不加进来", () => {
    expect(orderRefs(refs, "refs/remotes/origin/a")).toEqual(["refs/remotes/origin/a", ...common, ...rest.filter((ref) => ref !== "refs/remotes/origin/a")]);
    expect(orderRefs(refs, "refs/remotes/origin/main")).toEqual(["refs/remotes/origin/main", ...common.filter((ref) => ref !== "refs/remotes/origin/main"), ...rest]);
    expect(orderRefs(refs, "refs/remotes/origin/gone")).toEqual([...common, ...rest]);
  });

  it("远端名含 / 的分不出分支名，留在原来的位置", () => {
    expect(orderRefs(["refs/remotes/a", "refs/remotes/team/up/dev", "refs/remotes/origin/main"], undefined))
      .toEqual(["refs/remotes/origin/main", "refs/remotes/a", "refs/remotes/team/up/dev"]);
  });
});

describe("registerLeftover", () => {
  const output = { ok: true, warnings: [], needsDefaultRef: [] };

  it("已经保存而没有要留意的，不提示", () => {
    expect(registerLeftover(output, "设置已保存")).toBeNull();
  });

  it("归属无法确认的可以手动接管，其余的拒绝是没有完成", () => {
    expect(registerLeftover({ ...output, ok: false, blockedReason: "not_owner" }, "设置已保存")).toMatchObject({ kind: "decide", text: blockedText("not_owner") });
    expect(registerLeftover({ ...output, ok: false, blockedReason: "registry_error" }, "设置已保存")).toMatchObject({ kind: "failed", text: blockedText("registry_error") });
  });

  it("要选基准分支或有提醒时写明，已经保存的先说明已保存", () => {
    const needsDefaultRef = ["docs", "tools"];
    expect(registerLeftover({ ...output, ok: false, needsDefaultRef, warnings: ["提醒"] }, "设置已保存")).toEqual({ kind: "decide", text: "以下仓库未设置基准分支：docs、tools", lines: ["提醒"] });
    expect(registerLeftover({ ...output, needsDefaultRef, warnings: ["提醒"] }, "设置已保存")).toEqual({ kind: "decide", text: "设置已保存，但有需要留意的内容", lines: ["以下仓库未设置基准分支：docs、tools", "提醒"] });
  });
});

describe("wrongField", () => {
  it("提交前就能发现的问题都指出是哪一项", () => {
    const form = poolForm(saved());
    const wrongOf = (fields: Partial<typeof form>) => wrongField(formProblem({ ...form, ...fields }, saved()) ?? "");
    expect([wrongOf({ name: " " }), wrongOf({ rootDir: "" }), wrongOf({ deskPrefix: "" })])
      .toEqual(["name", "rootDir", "deskPrefix"]);
  });

  it("与输入框无关的不指出", () => {
    expect([blockedText("not_owner"), "与 Paseo 的连接已断开，恢复后请重试", "备份路径的值「x」无效：不能为空"].map(wrongField)).toEqual([null, null, null]);
  });
});
