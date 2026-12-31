// 发布门槛：规格第 7 节首版的 36 条单测与 PITFALLS 中首版必测的 22 条，都要有对应编号的用例。
// 直接运行时只核对用例名；设置 POLYDESK_TEST_REPORT=<vitest JSON 报告> 时核对实际结果。两步命令：
//   npx vitest run --exclude test/integration/release-gate.test.ts --reporter=default --reporter=json --outputFile.json=<报告>
//   POLYDESK_TEST_REPORT=<报告> npx vitest run test/integration/release-gate.test.ts
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const self = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(self), "../..");
const reportPath = process.env.POLYDESK_TEST_REPORT;

const PITFALLS = [
  "P1a", "P1b", "P2a", "P2b", "P3a", "P3b", "P3c", "P3d", "P4a", "P4b", "P5a", "P6b1",
  "P7a", "P7b", "P7c", "P7d", "P7e", "P7f", "P7g", "P8", "P9a", "P9b",
];
const NEXT_BATCH = ["N-02", "N-03", "N-05"]; // 规格 L530、L531、L551

/** 规格第 7 节首版单测的编号，即所在行号；〔下一版〕与〔延后〕的不算。 */
function readSpecIds(): string[] {
  const lines = readFileSync(path.join(repoRoot, "doc/xuqiu.md"), "utf8").split("\n");
  const start = lines.findIndex((line) => line.includes("首版发布门槛"));
  const end = lines.findIndex((line, index) => index > start && line.includes("Step 3"));
  return lines.flatMap((line, index) => {
    const text = line.replace(/^\s*(?:[-*]\s+)?(?:\[[ x]\]\s*)?/, "").trim();
    const isInRange = start >= 0 && index > start && index < end;
    return isInRange && text !== "" && !text.startsWith("〔") ? [`T${index + 1}`] : [];
  });
}

interface TestCase { name: string; status: string }

/** 源码中 it、test、describe（含 .each）的名称。 */
function readTestNames(): TestCase[] {
  const isTestCall = (node: ts.Expression): boolean => {
    if (ts.isIdentifier(node)) return ["it", "test", "describe"].includes(node.text);
    if (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node)) return isTestCall(node.expression);
    return false;
  };
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isTestCall(node.expression)) {
      const [name] = node.arguments;
      if (name !== undefined && (ts.isStringLiteralLike(name) || ts.isTemplateExpression(name))) names.push(name.getText());
    }
    ts.forEachChild(node, visit);
  };
  for (const top of ["client", "server", "shared", "test"]) {
    for (const entry of readdirSync(path.join(repoRoot, top), { recursive: true, encoding: "utf8" })) {
      const file = path.join(repoRoot, top, entry);
      if (!entry.endsWith(".test.ts") || entry.includes("node_modules") || file === self) continue;
      visit(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true));
    }
  }
  return names.map((name) => ({ name, status: "未运行" }));
}

interface Report {
  numFailedTests: number;
  numPendingTests: number;
  numTodoTests: number;
  testResults: Array<{ assertionResults: Array<{ ancestorTitles: string[]; title: string; status: string }> }>;
}

const readResults = (report: Report): TestCase[] =>
  report.testResults.flatMap(({ assertionResults }) =>
    assertionResults.map(({ ancestorTitles, title, status }) => ({ name: [...ancestorTitles, title].join(" "), status })));

/** 返回不满足要求的编号与原因，一次列出全部。 */
function findProblems(ids: readonly string[], cases: readonly TestCase[], needsResult: boolean): string[] {
  return ids.flatMap((id) => {
    const pattern = new RegExp(`\\b${id}\\b`);
    const matched = cases.filter(({ name }) => pattern.test(name));
    if (matched.length === 0) return [`${id}：没有用例`];
    if (!needsResult) return [];
    return matched.filter(({ status }) => status !== "passed").map(({ name, status }) => `${id}：${status}「${name}」`);
  });
}

describe("发布门槛", () => {
  const report = reportPath === undefined ? null : (JSON.parse(readFileSync(reportPath, "utf8")) as Report);
  const cases = report === null ? readTestNames() : readResults(report);
  const needsResult = report !== null;

  it("规格的首版单测为 36 条，行号没有变化", () => {
    const ids = readSpecIds();
    expect({ count: ids.length, first: ids[0], last: ids.at(-1) }, "规格书行号已变化，需同步测试编号").toEqual({
      count: 36, first: "T456", last: "T492",
    });
  });

  it("首版 36 条单测都有通过的用例", () => {
    if (report !== null) expect(report).toMatchObject({ numFailedTests: 0, numPendingTests: 0, numTodoTests: 0 });
    expect(findProblems(readSpecIds(), cases, needsResult)).toEqual([]);
  });

  it("首版 22 个 PITFALLS 编号都有通过的用例", () => {
    expect(PITFALLS).toHaveLength(22);
    expect(findProblems(PITFALLS, cases, needsResult)).toEqual([]);
  });

  it("下一版第一批 N-02、N-03、N-05 都有通过的用例", () => {
    expect(findProblems(NEXT_BATCH, cases, needsResult)).toEqual([]);
  });

  it("核对规则本身能发现缺少、未通过与只是前缀相同的编号", () => {
    const sample = [{ name: "T456 a", status: "passed" }, { name: "T457 b", status: "passed" }, { name: "T457 c", status: "skipped" }];
    expect(findProblems(["T456"], sample, true)).toEqual([]);
    expect(findProblems(["T45", "T457", "T458"], sample, true)).toEqual(["T45：没有用例", "T457：skipped「T457 c」", "T458：没有用例"]);
  });
});
