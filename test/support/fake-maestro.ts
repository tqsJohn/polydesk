// 假的 maestro 可执行脚本：只实现插件用到的命令，行为与输出照 0.5.91 的实测，状态存在 <cwd>/.workflow 中。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_MAESTROIGNORE } from "../../server/code-index";
import type { KnowledgeCandidate } from "../../server/knowledge-adapter";

type Behavior = "exit1" | "hang";
export interface FakeMaestro {
  path: string;
  /** 实际启动过的命令，按启动顺序。 */
  calls(): Promise<Array<{ cwd: string; args: string[] }>>;
  /** 之后参数（以空格连接）中含 match 的命令退出码为 1，或一直不结束；空字符串匹配全部命令。 */
  fail(match: string, behavior: Behavior): Promise<void>;
  /** 之后第一次执行参数中含 match 的命令时，先执行一次该 git 命令再响应，用来在收集途中制造新提交或删除目录。 */
  before(match: string, command: { cwd: string; args: string[] }): Promise<void>;
}

/** 放进脚本的部分，不能引用外面的变量。 */
const SCRIPT = String.raw`
const { execFileSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const cwd = process.cwd();
fs.appendFileSync(LOG, JSON.stringify({ cwd, args }) + "\n");

const line = args.join(" ");
for (const [index, { match, command }] of JSON.parse(fs.readFileSync(BEFORE, "utf8")).entries()) {
  const done = BEFORE + "." + index + ".done";
  if (!line.includes(match) || fs.existsSync(done)) continue;
  fs.writeFileSync(done, "");
  execFileSync("git", command.args, { cwd: command.cwd, stdio: "ignore" });
}
const rule = JSON.parse(fs.readFileSync(RULES, "utf8")).find(({ match }) => line.includes(match));
const workflow = path.join(cwd, ".workflow");
const readJson = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null);
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2));
const identityOf = (dir) => readJson(path.join(dir, ".workflow", "repository.json"));
const configFile = path.join(workflow, "config.json");
/** 与真实行为相同：config.json 不能解析时当作未链接，link 会用只含链接的内容覆盖它。 */
const readConfig = () => {
  try {
    return readJson(configFile);
  } catch {
    return null;
  }
};
const linksOf = () => readConfig()?.workspaces?.linked ?? [];
const fail = (message, code = 1) => {
  console.error(message);
  process.exit(code);
};

function initIdentity() {
  fs.mkdirSync(workflow, { recursive: true });
  const file = path.join(workflow, "repository.json");
  if (!fs.existsSync(file)) {
    writeJson(file, { schema_version: "repository-identity/1.0", repo_id: randomUUID(), repo_name: path.basename(cwd), created_at: new Date().toISOString() });
  }
  console.log("Repository identity initialized.\n  ID:      " + identityOf(cwd).repo_id);
}

function inspectLinks() {
  return linksOf().map((link) => {
    const target = path.resolve(cwd, link.path);
    const identity = fs.existsSync(target) ? identityOf(target) : null;
    const error = !fs.existsSync(target) ? "Repository path does not exist: " + target
      : !fs.existsSync(path.join(target, ".workflow")) ? "No .workflow directory found at " + target
      : link.repo_id && identity?.repo_id !== link.repo_id ? "Linked repository identity mismatch: cached " + link.repo_id : undefined;
    return {
      ...link, resolvedPath: error ? target : fs.realpathSync(target), workflowRoot: path.join(target, ".workflow"), valid: !error,
      identityPersisted: identity !== null, repoId: identity?.repo_id ?? null, repoName: identity?.repo_name ?? path.basename(target), error,
    };
  });
}

/** search、load 与 search-daemon 都先做这项检查；不通过时是未捕获的异常，原因之后有很长的堆栈。 */
function assertUniqueIdentities() {
  const seen = new Map();
  for (const { name, repoId } of [{ name: "current", repoId: identityOf(cwd)?.repo_id }, ...inspectLinks().filter(({ valid }) => valid)]) {
    if (!repoId) continue;
    if (seen.has(repoId)) {
      const reason = 'Duplicate repository identity advertised by "' + seen.get(repoId) + '" and "' + name + '": ' + repoId;
      const stack = Array.from({ length: 10 }, (_, index) => "    at Command._parseCommand (/opt/maestro-flow/node_modules/commander/lib/command.js:" + index + ":27)");
      fail(["file:///opt/maestro-flow/dist/src/repository/context.js:337", "            throw new Error(...);", "", "Error: " + reason, ...stack, "", "Node.js v22"].join("\n"));
    }
    seen.set(repoId, name);
  }
}

function link([target, , name, , share]) {
  if (!fs.existsSync(path.join(target, ".workflow"))) fail("Error: no .workflow/ directory found at " + target);
  const linked = linksOf();
  if (linked.some((item) => item.name === name)) fail('Error: workspace "' + name + '" is already linked. Use \'unlink\' first to replace.');
  const repoId = identityOf(target)?.repo_id;
  if (repoId && repoId === identityOf(cwd)?.repo_id) fail("Error: target has the same stable repository identity as the current repository.");
  linked.push({ name, path: target, share: share.split(","), write: [], ...(repoId ? { repo_id: repoId } : {}) });
  writeJson(configFile, { ...readConfig(), workspaces: { linked } });
  console.log('Linked workspace "' + name + '"');
}

function stopDaemon() {
  assertUniqueIdentities();
  const file = path.join(workflow, "search-daemon.json");
  const running = fs.existsSync(file);
  if (running) fs.unlinkSync(file);
  console.log(running ? "Search daemon stopped." : "No daemon running.");
}

// ---- Session 与知识 ----

const sessionsRoot = path.join(workflow, "sessions");
const sessionFile = (id, ...parts) => path.join(sessionsRoot, id, ...parts);
const hash = (value) => "KDC-" + createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const valueOf = (option) => (args.includes(option) ? args[args.indexOf(option) + 1] : undefined);
const respond = (operation, result) => console.log(JSON.stringify({
  schema_version: "run-response/1.2", operation, request_id: null, revision: null, replay: null, warnings: [],
  ok: true, exit_code: 0, disposition: "success", result, error: null,
}));
const readOr = (file, fallback) => {
  try {
    return readJson(file) ?? fallback;
  } catch {
    return fallback;
  }
};

/** 与真实行为相同：略过缺失、损坏与旧版的 session.json，不报错也没有警告（E-28）。 */
function listSessions() {
  const names = fs.existsSync(sessionsRoot) ? fs.readdirSync(sessionsRoot).sort() : [];
  const sessions = names.map((id) => readOr(sessionFile(id, "session.json"), null)).filter((session) => session?.schema_version === "session/3.0");
  respond("session-list", sessions.map(({ session_id, status, objective }) => ({ session_id, status, objective, active_run_ids: [] })));
}

function openSession(objective) {
  const id = valueOf("--id");
  if (!valueOf("--participant")) fail("error: required option '--actor <id>' not specified (or set MAESTRO_ACTOR)", 2);
  const saved = readJson(sessionFile(id, "session.json"));
  if (saved !== null && saved.objective !== objective) fail("Error: Session already exists: " + id);
  const session = saved ?? { schema_version: "session/3.0", session_id: id, objective, status: "open" };
  if (saved === null) {
    fs.mkdirSync(sessionFile(id), { recursive: true });
    writeJson(sessionFile(id, "session.json"), session);
  }
  respond("session-open", session);
}

/** 与真实行为相同：run.json 缺失或损坏的 Run 不报错地略过；session.json 缺失时报错，损坏时照样读取。 */
function review(id) {
  if (!fs.existsSync(sessionFile(id, "session.json"))) fail("Error: Session not found: " + id);
  const runsRoot = sessionFile(id, "runs");
  const runs = (fs.existsSync(runsRoot) ? fs.readdirSync(runsRoot) : []).filter((run) => readOr(path.join(runsRoot, run, "run.json"), {}).run_id === run);
  const files = runs.map((run) => path.join(runsRoot, run, "knowledge-delta.json")).filter((file) => fs.existsSync(file));
  const read = (file) => {
    try {
      return readJson(file)?.candidates ?? [];
    } catch (error) {
      return fail("Error: Invalid JSON at " + file + ": " + error.message);
    }
  };
  const candidates = [...files, sessionFile(id, "knowledge-delta.json")].flatMap(read);
  console.log(JSON.stringify({
    schema_version: "session-knowledge-summary/1.0", session_id: id, run_count: runs.length, ledger_count: files.length, candidates,
  }, null, 2));
}

function stage() {
  const id = valueOf("--session");
  const evidence = valueOf("--evidence");
  const [target, , title] = args.slice(-3);
  const session = readOr(sessionFile(id, "session.json"), null);
  if (session === null) fail("Error: Session not found: " + id);
  if (session.status !== "open") fail("Error: Session " + id + " is " + session.status + " and cannot mutate knowledge sidecars");
  const contentFile = path.join(cwd, valueOf("--content-file"));
  if (!fs.existsSync(contentFile)) fail("Error: ENOENT: no such file or directory, open '" + contentFile + "'");
  const content = fs.readFileSync(contentFile, "utf8").trim();
  const keywords = (valueOf("--keywords") ?? "").split(",").filter(Boolean).sort();
  const category = valueOf("--category") ?? (target === "spec" ? "learning" : null);
  const repoId = identityOf(cwd)?.repo_id;
  // 没有仓库标识时类型与关键词都丢失，候选 ID 只由目标与正文算出（E-29e）
  const payload = repoId ? { kind: target, ...(target === "knowhow" ? { type: valueOf("--type") ?? "tip" } : {}), title, content, category, keywords } : null;
  const candidateId = hash(payload ? [repoId, payload] : [target, content]);
  const file = sessionFile(id, "knowledge-delta.json");
  const delta = readJson(file) ?? { schema_version: "session-knowledge-delta/1.1", session_id: id, candidates: [] };
  const refs = ["session:" + id, evidence];
  const existing = delta.candidates.find((candidate) => candidate.candidate_id === candidateId);
  if (existing && existing.evidence_refs.join() !== refs.join()) fail("Error: Candidate " + candidateId + " cannot change its immutable content or evidence binding");
  if (existing) existing.occurrences += 1;
  else {
    delta.candidates.push({
      candidate_id: candidateId, ...(payload ? { payload } : {}), target, action: "propose", title, content, category,
      source_kind: "manual", evidence_refs: refs, occurrences: 1, status: "pending", promoted_id: null,
    });
  }
  writeJson(file, delta);
  console.log(JSON.stringify({ session_id: id, candidate_id: candidateId, origin: "session", signal_recorded: 0 }, null, 2));
}

// ---- 代码索引 ----

/** 与真实行为相同：没有写明项目目录时，用外层最近的 Git 仓库。 */
function projectRoot() {
  if (process.env.MAESTRO_PROJECT_ROOT) return process.env.MAESTRO_PROJECT_ROOT;
  for (let dir = cwd; dir !== path.dirname(dir); dir = path.dirname(dir)) if (fs.existsSync(path.join(dir, ".git"))) return dir;
  return cwd;
}
const kgDir = () => path.join(projectRoot(), ".workflow", "kg");

function lockKg() {
  fs.mkdirSync(kgDir(), { recursive: true });
  fs.writeFileSync(path.join(kgDir(), "maestro.db.lock"), JSON.stringify({ token: randomUUID(), pid: process.pid, createdAt: Date.now() }), { flag: "wx" });
}

function writeIgnoreFile() {
  const file = path.join(projectRoot(), ".maestroignore");
  if (!fs.existsSync(file)) fs.writeFileSync(file, IGNORE);
}

function syncKg() {
  if (fs.existsSync(path.join(kgDir(), "maestro.db.lock"))) fail("Error: Timed out acquiring MaestroGraph lock: " + path.join(kgDir(), "maestro.db.lock"));
  lockKg();
  writeIgnoreFile();
  fs.writeFileSync(path.join(kgDir(), "maestro.db"), "索引");
  fs.unlinkSync(path.join(kgDir(), "maestro.db.lock"));
  console.log("✓ Synced 1 files");
}

function main() {
  if (line === "kg sync") return syncKg();
  if (line === "--version") return console.log("0.5.91");
  if (line === "workspace identity init") return initIdentity();
  if (line === "workspace list --json") return console.log(JSON.stringify(inspectLinks(), null, 2));
  if (line.startsWith("workspace link ")) return link(args.slice(2));
  if (line === "search-daemon stop") return stopDaemon();
  if (line === "session list --json") return listSessions();
  if (line.startsWith("session open ")) return openSession(args[2]);
  if (line.startsWith("knowledge review ")) return review(args[2]);
  if (line.startsWith("knowledge stage ")) return stage();
  fail("error: unknown command: " + line, 2);
}

if (rule?.behavior === "hang" && line === "kg sync") {
  lockKg();
  writeIgnoreFile();
}
if (rule?.behavior === "hang") setInterval(() => undefined, 1000);
else if (rule?.behavior === "exit1") fail("模拟失败");
else main();
`;

export async function createFakeMaestro(root: string): Promise<FakeMaestro> {
  const file = path.join(root, "fake-maestro");
  const [log, rules, before] = [`${file}.calls.jsonl`, `${file}.rules.json`, `${file}.before.json`];
  const failures: Array<{ match: string; behavior: Behavior }> = [];
  const preludes: Array<{ match: string; command: { cwd: string; args: string[] } }> = [];
  await Promise.all([writeFile(rules, "[]"), writeFile(before, "[]")]);
  const constants = Object.entries({ LOG: log, RULES: rules, BEFORE: before, IGNORE: DEFAULT_MAESTROIGNORE }).map(([name, value]) => `const ${name} = ${JSON.stringify(value)};\n`);
  await writeFile(file, `#!${process.execPath}\n${constants.join("")}${SCRIPT}`, { mode: 0o755 });
  return {
    path: file,
    async calls() {
      if (!existsSync(log)) return [];
      return (await readFile(log, "utf8")).split("\n").filter(Boolean).map((text) => JSON.parse(text) as { cwd: string; args: string[] });
    },
    async fail(match, behavior) {
      failures.unshift({ match, behavior }); // 后设的优先
      await writeFile(rules, JSON.stringify(failures));
    },
    async before(match, command) {
      preludes.push({ match, command });
      await writeFile(before, JSON.stringify(preludes));
    },
  };
}

// ---- 直接写入经验记录 ----

const EMPTY_LEDGER = { candidates: [] as Array<Record<string, unknown>> };
type Ledger = typeof EMPTY_LEDGER;
const ledgerFile = (dir: string, sessionId: string, runId?: string): string =>
  path.join(dir, ".workflow", "sessions", sessionId, ...(runId === undefined ? [] : ["runs", runId]), "knowledge-delta.json");
const readLedger = async (file: string): Promise<Ledger> => (existsSync(file) ? (JSON.parse(await readFile(file, "utf8")) as Ledger) : EMPTY_LEDGER);

/** 相当于在 dir 中暂存一条经验，Session 与 Run 不存在时一并建立。省略的字段为一条手动暂存、待审的 tip。返回候选 ID。 */
export async function seedCandidate(dir: string, sessionId: string, candidate: Partial<KnowledgeCandidate>, options: { runId?: string } = {}): Promise<string> {
  const seed: Omit<KnowledgeCandidate, "id"> = {
    target: "knowhow", title: "知识", content: "正文", category: null, type: "tip", keywords: [], sourceKind: "manual", action: "propose",
    status: "pending", evidenceRefs: [`session:${sessionId}`], ...candidate,
  };
  const { target, title, content, category, type, keywords } = seed;
  const id = candidate.id ?? `KDC-${createHash("sha256").update(JSON.stringify([dir, target, title, content, category, type, keywords])).digest("hex").slice(0, 16)}`;
  const file = ledgerFile(dir, sessionId, options.runId);
  await mkdir(path.dirname(file), { recursive: true });
  const sessionFile = path.join(dir, ".workflow", "sessions", sessionId, "session.json");
  if (!existsSync(sessionFile)) {
    await writeFile(sessionFile, JSON.stringify({ schema_version: "session/3.0", session_id: sessionId, objective: "需求", status: "open" }));
  }
  if (options.runId !== undefined) await writeFile(path.join(path.dirname(file), "run.json"), JSON.stringify({ schema_version: "run/3.0", run_id: options.runId }));
  const { candidates } = await readLedger(file);
  const saved = {
    candidate_id: id, payload: { kind: target, ...(target === "knowhow" ? { type } : {}), title, content, category, keywords },
    target, action: seed.action, title, content, category, source_kind: seed.sourceKind, evidence_refs: seed.evidenceRefs, occurrences: 1,
    status: seed.status, promoted_id: null,
  };
  await writeFile(file, JSON.stringify({ candidates: [...candidates, saved] }, null, 2));
  return id;
}

/** 模拟整理之后的状态：入库、--as related 与 --as supersede 为 promoted；--as duplicate 与 --as conflict 为 rejected，没有入库（E-29c）。 */
export async function setStatus(dir: string, sessionId: string, candidateId: string, status: "promoted" | "rejected"): Promise<void> {
  const runs = path.join(dir, ".workflow", "sessions", sessionId, "runs");
  const runIds = existsSync(runs) ? await readdir(runs) : [];
  for (const file of [undefined, ...runIds].map((runId) => ledgerFile(dir, sessionId, runId)).filter((name) => existsSync(name))) {
    const ledger = await readLedger(file);
    const found = ledger.candidates.find(({ candidate_id }) => candidate_id === candidateId);
    if (!found) continue;
    Object.assign(found, { status, promoted_id: status === "promoted" ? `${found.target}-${candidateId}` : null });
    await writeFile(file, JSON.stringify(ledger, null, 2));
    return;
  }
  throw new Error(`${sessionId} 中没有候选 ${candidateId}`);
}
