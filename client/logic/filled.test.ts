import { describe, expect, it } from "vitest";
import type { PoolSummary } from "../../shared/rpc";
import { openBranchFilled, poolFormFilled, startTaskFilled } from "./filled";
import { poolForm } from "./register-form";

describe("startTaskFilled", () => {
  const opened = { repos: ["backend", "frontend"] };
  const form = { ...opened, branchName: "" };

  it("与打开时相同、只有空白、改了又改回来都不算", () => {
    expect(startTaskFilled(form, opened)).toBe(false);
    expect(startTaskFilled({ ...form, branchName: "  " }, opened)).toBe(false);
    expect(startTaskFilled({ ...form, repos: ["frontend", "backend"] }, opened)).toBe(false);
  });

  it.each([
    ["分支名", { branchName: "feat/a" }],
    ["仓库的选择", { repos: ["frontend"] }],
    ["换成另一个仓库", { repos: ["frontend", "middleware"] }],
  ])("填过%s", (_title, fields) => {
    expect(startTaskFilled({ ...form, ...fields }, opened)).toBe(true);
  });
});

describe("openBranchFilled", () => {
  const opened = { branch: null, purpose: "develop" } as const;

  it("没有选过不算；选过任何一项都算", () => {
    expect(openBranchFilled(opened)).toBe(false);
    for (const fields of [{ branch: "feat/a" }, { purpose: "view" as const }]) expect(openBranchFilled({ ...opened, ...fields })).toBe(true);
  });
});

describe("poolFormFilled", () => {
  const saved: PoolSummary = {
    id: "pool-1", name: "测试系统", rootDir: "/data/pool", mainDeskName: "work1", deskPrefix: "work",
    repos: [{ name: "backend", defaultRef: "refs/remotes/origin/main" }],
    syncFiles: ["AGENTS.md"], copyIgnoredFiles: [], cacheDirNames: [], desks: [], quarantine: [], createdAt: "", updatedAt: "",
  };

  it.each<[string, PoolSummary | null]>([["添加项目", null], ["设置", saved]])("%s：打开时不算，改过任何一项都算", (_title, opened) => {
    const form = poolForm(opened);
    expect(poolFormFilled(form, opened, {})).toBe(false);
    for (const key of ["name", "rootDir", "deskPrefix", "syncFiles", "knowledgeSources"] as const) {
      expect(poolFormFilled({ ...form, [key]: `${form[key]}x` }, opened, {})).toBe(true);
    }
    expect(poolFormFilled({ ...form, knowledgeEngine: "maestro" }, opened, {})).toBe(true);
  });

  it("选过基准分支算，选回原来的不算", () => {
    expect(poolFormFilled(poolForm(saved), saved, { backend: "refs/remotes/origin/dev" })).toBe(true);
    expect(poolFormFilled(poolForm(saved), saved, { backend: "refs/remotes/origin/main" })).toBe(false);
    expect(poolFormFilled(poolForm(null), null, { backend: "refs/remotes/origin/main" })).toBe(true);
  });
});
