import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// 静态扫描编译边界（规格第 2 节）与禁用写法（第 6 节）。文件不存在时规则直接通过，后续新增的文件自动纳入。
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRIES = ["index.client.tsx", "index.server.ts"];

interface Source {
  file: string; // 仓库相对路径，正斜杠
  text: string;
  imports: string[]; // 仓内模块换算为以 / 开头的仓库路径，如 "/server/git/run"；其余是包名或 Node 模块
}

/** 取 import、export … from、import()、require() 与类型 import() 的模块名。 */
function moduleNames(file: string, text: string): string[] {
  const names: string[] = [];
  const add = (node: ts.Node | undefined): void => {
    if (node && ts.isStringLiteralLike(node)) names.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return names;
}

function parse(file: string, text: string): Source {
  const imports = moduleNames(file, text).map((name) =>
    name.startsWith(".") ? path.posix.join("/", path.posix.dirname(file), name) : name,
  );
  return { file, text, imports };
}

function readSources(): Source[] {
  const files = ENTRIES.filter((file) => existsSync(path.join(repoRoot, file)));
  for (const top of ["client", "server", "shared"]) {
    if (!existsSync(path.join(repoRoot, top))) continue;
    for (const name of readdirSync(path.join(repoRoot, top), { recursive: true, encoding: "utf8" })) {
      if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(path.posix.join(top, name.split(path.sep).join("/")));
    }
  }
  return files.sort().map((file) => parse(file, readFileSync(path.join(repoRoot, file), "utf8")));
}

const isClient = (file: string): boolean => file.startsWith("client/") || file === "index.client.tsx";
const isServer = (file: string): boolean => file.startsWith("server/") || file === "index.server.ts";
const isChildProcess = (name: string): boolean => /^(node:)?child_process$/.test(name);

/** 返回违反规则的 import 或文字；空数组即通过。 */
interface Rule { id: string; title: string; find(source: Source): string[] }

const importRule = (id: string, title: string, applies: (file: string) => boolean, forbidden: (name: string, file: string) => boolean): Rule => ({
  id,
  title,
  find: ({ file, imports }) => (applies(file) ? imports.filter((name) => forbidden(name, file)) : []),
});
const textRule = (id: string, title: string, applies: (file: string) => boolean, pattern: RegExp): Rule => ({
  id,
  title,
  find: ({ file, text }) => (applies(file) ? (text.match(new RegExp(pattern, "g")) ?? []) : []),
});

const RULES: Rule[] = [
  importRule("a", "客户端不 import Node 模块与 server/", isClient, (name) => isBuiltin(name) || name.startsWith("/server/")),
  importRule("b", "服务端不 import client/", isServer, (name) => name.startsWith("/client/")),
  importRule("c", "shared/ 只 import @getpaseo/plugin 与 zod", (file) => file.startsWith("shared/"), (name) => name !== "@getpaseo/plugin" && name !== "zod"),
  importRule("d", "子进程模块只在 server/git/run.ts 中 import", (file) => file !== "server/git/run.ts", isChildProcess),
  importRule(
    "e",
    "入口只 import client/、server/、shared/ 与包，Node 模块只许 index.server.ts",
    (file) => ENTRIES.includes(file),
    (name, file) => (isBuiltin(name) ? file !== "index.server.ts" : /^\/(?!(client|server|shared)\/)/.test(name)),
  ),
  importRule("f1", "registry 不 import git 与 desk-ops", (file) => file === "server/registry.ts", (name) => /^\/server\/(git\/|desk-ops)/.test(name)),
  importRule(
    "f2",
    "server/git/ 不 import registry、desk-ops、jobs、paseo",
    (file) => file.startsWith("server/git/"),
    (name) => /^\/server\/(registry|desk-ops|jobs|paseo)(\.|$)/.test(name),
  ),
  textRule("g", "window 与 document 只在 client/web.ts 中使用", (file) => file !== "client/web.ts", /\b(window|document)\./),
  textRule(
    "h",
    "颜色与字体只在 client/theme.ts 中定义",
    (file) => file !== "client/theme.ts",
    /#[0-9a-fA-F]{6}\b|Calibri|JhengHei|fontFamily:\s*["'`]/,
  ),
  textRule(
    "i",
    "递归删除只在 server/backup.ts 中使用",
    (file) => file !== "server/backup.ts",
    /\brm(dir)?(Sync)?\s*\([^;]*?\brecursive:\s*true/,
  ),
  textRule(
    "j",
    "不使用 0.22.5 才有的 API",
    () => true,
    /\bserver\.(dataDir|paseo)\b|\bcontext\.(account|origin)\b|\bpermissions\s*:/,
  ),
  textRule(
    "k",
    "job 的 fetch 失败与上次成功时间只由 JobProgress 说明，对话框不重复",
    (file) => /^client\/components\/\w+Dialog\.tsx$/.test(file),
    /\bfetchTimeText\b/,
  ),
];

describe("编译边界与禁用写法", () => {
  const sources = readSources();

  it("扫描到两个入口与现有源码", () => {
    expect(sources.map(({ file }) => file)).toEqual(expect.arrayContaining([...ENTRIES, "server/git/run.ts", "shared/rpc.ts"]));
  });

  it.each(RULES)("$id $title", (rule) => {
    const violations = sources.flatMap((source) => rule.find(source).map((found) => `${source.file}: ${found}`));
    expect(violations).toEqual([]);
  });

  // 规则本身能识别违规写法，否则上面的用例可能永远通过
  it.each<[string, string, string]>([
    ["a", "client/screens/A.tsx", 'import { join } from "node:path";'],
    ["a", "client/screens/A.tsx", 'const fs = require("fs");'],
    ["a", "client/screens/A.tsx", 'import type { Registry } from "../../server/types";'],
    ["a", "index.client.tsx", 'import "./server/types";'],
    ["b", "server/ops/list.ts", 'export { x } from "../../client/logic/x";'],
    ["b", "index.server.ts", 'const x = await import("./client/x");'],
    ["c", "shared/rpc.ts", 'import type { PaseoApi } from "@getpaseo/plugin/server";'],
    ["d", "server/git/repo.ts", 'import { execFile } from "node:child_process";'],
    ["d", "index.server.ts", 'import { exec } from "child_process";'],
    ["e", "index.server.ts", 'import config from "./vitest.config";'],
    ["e", "index.client.tsx", 'import path from "node:path";'],
    ["f1", "server/registry.ts", 'import { createGitRunner } from "./git/run";'],
    ["f1", "server/registry.ts", 'type Ops = import("./desk-ops").Ops;'],
    ["f2", "server/git/repo.ts", 'import { createRegistry } from "../registry";'],
    ["f2", "server/git/fetch.ts", 'import { createJobs } from "../jobs.js";'],
    ["g", "client/screens/A.tsx", "window.alert(1);"],
    ["h", "client/screens/A.tsx", 'const color = "#00558C";'],
    ["h", "client/screens/A.tsx", 'const style = { fontFamily: "Arial" };'],
    ["i", "server/ops/remove.ts", "await fs.rm(target, {\n  force: true,\n  recursive: true,\n});"],
    ["i", "server/ops/remove.ts", "rmSync(target, { recursive: true });"],
    ["j", "index.server.ts", "const dir = server.dataDir;"],
    ["j", "shared/rpc.ts", 'const rpc = { permissions: ["daemon.manage"] };'],
    ["k", "client/components/ResetDialog.tsx", "const text = `fetch 失败，上次成功时间：${fetchTimeText(lastFetchAt, new Date())}`;"],
  ])("规则 %s 能识别 %s 中的违规写法：%s", (id, file, text) => {
    const rule = RULES.find((item) => item.id === id);
    expect(rule?.find(parse(file, text))).not.toEqual([]);
  });

  it.each<[string, string]>([
    ["index.server.ts", 'import os from "node:os";\nimport { registerHandlers } from "./server/handlers";'],
    ["server/registry.ts", 'import type { Registry } from "./types";\nimport { rename } from "node:fs/promises";'],
    ["server/git/repo.ts", 'import type { GitRunner } from "../types";\nimport { realpathLoose } from "../paths";'],
    ["client/screens/A.tsx", 'import { View } from "react-native";\nconst style = { fontFamily: ui.fontFamily };'],
    ["server/ops/remove.ts", "await rm(file); await mkdir(dir, { recursive: true });"],
    ["server/paseo.ts", "const busy = agent.pendingPermissions.length > 0;"],
    ["client/components/JobProgress.tsx", "const text = fetchTimeText(lastFetchAt, new Date());"],
  ])("允许的写法不会误报：%s", (file, text) => {
    expect(RULES.flatMap((rule) => rule.find(parse(file, text)))).toEqual([]);
  });
});
