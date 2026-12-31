// L534、L553 的私有环境部分：知识共享、写回被拒绝、重置时收集并整理知识、拆除后重建。
// 前提与 e2e-pool.mjs 相同：私有 daemon 在运行，已执行 seed.sh 并安装插件，POOL_ROOT 还没有注册过；PATH 中要有 maestro。
// 不重启私有 daemon。maestro 只在 env.sh 的隔离环境中执行，结束时停止它启动的搜索进程。
// 用法：PD_ROOT=<目录> node e2e-knowledge.mjs <端口> <POOL_ROOT>。结果以 JSON 写到标准输出，进度写到标准错误。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expand, isMain, isSettled, log, openSession, registerWorkspaces, runScript } from "./e2e-pool.mjs";

const DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const ALL_DESKS = ["work1", "work2", "work3"];
const MAIN_REPOS = ["frontend", "backend", "middleware"];
const BRANCH_REPOS = ["backend", "frontend"];
const BRANCH = "feat/e2e-knowledge";
/** 待审条数依次为：重置 work2 后、再收集、整理完、再收集、拆除 work3 后、再收集。 */
const EXPECTED_PENDING = [2, 2, 0, 0, 1, 1];

// ---- maestro ----

/** 在隔离环境中执行，退出码非 0 时抛错。 */
function maestro(cwd, ...args) {
  const script = 'source "$1" && cd "$2" && shift 2 && exec maestro "$@"';
  return execFileSync("bash", ["-c", script, "bash", path.join(DIRECTORY, "env.sh"), cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
  });
}
const maestroJson = (cwd, ...args) => JSON.parse(maestro(cwd, ...args, "--json"));

/** 标题要含英文：全是中文时 maestro 用时间（精确到分钟）作文件名，同一分钟的第二条会失败。 */
const tipArgs = (title, keyword) => ["knowhow", "add", "--type", "tip", "--title", title, "--content", `${keyword} 的说明`, "--keywords", keyword];

/** 搜到的知识的标题，不含 Maestro 自带的模板。 */
const search = (cwd, keyword) =>
  maestroJson(cwd, "search", keyword).results.filter(({ source }) => source === "wiki").map(({ name }) => name);

/** 相当于在 cwd 中工作的 Agent 暂存一条知识。 */
function stageTip(cwd, sessionId, title, keyword) {
  const note = `.workflow/${sessionId}.md`;
  mkdirSync(path.join(cwd, ".workflow"), { recursive: true });
  writeFileSync(path.join(cwd, note), `${keyword} 的说明\n`);
  maestro(cwd, "workspace", "identity", "init");
  maestro(cwd, "session", "open", "e2e", "--id", sessionId, "--participant", "e2e", "--json");
  maestro(cwd, "knowledge", "stage", "--session", sessionId, "--content-file", note, "--evidence", `${note}:1`, "--type", "tip", "--json", "knowhow", "--", title);
}

/** 书桌、子仓、来源与隔离区中建过 .workflow 的目录。 */
function workflowDirs(poolRoot) {
  const childDirs = (dir) => readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => path.join(dir, name));
  const top = childDirs(poolRoot);
  return [...top, ...top.flatMap(childDirs)].filter((dir) => existsSync(path.join(dir, ".workflow")));
}

/** 搜索进程空闲 4 小时才退出，而且命令行中没有 PD_ROOT，stop.sh 认不出它，所以在这里按 pid 核对。 */
async function stopSearchDaemon(cwd) {
  const waitFor = async (isDone, message) => {
    for (const deadline = Date.now() + 10_000; !isDone(); await sleep(100)) assert.ok(Date.now() < deadline, `${message}：${cwd}`);
  };
  const workflowFile = (name) => path.join(cwd, ".workflow", name);
  await waitFor(() => !existsSync(workflowFile("search-daemon-spawning")), "搜索进程一直没有登记");
  const registered = existsSync(workflowFile("search-daemon.json")) ? JSON.parse(readFileSync(workflowFile("search-daemon.json"), "utf8")) : null;
  maestro(cwd, "search-daemon", "stop");
  if (registered) await waitFor(() => !existsSync(`/proc/${registered.pid}`), `搜索进程 ${registered.pid} 没有结束`);
  return registered?.pid;
}

/** 逐个停止，返回停止的 pid。不抛错，以免盖住正文中的错误，只把退出码设为 1。 */
async function stopSearchDaemons(poolRoot) {
  const stopped = [];
  for (const dir of workflowDirs(poolRoot)) {
    try {
      const pid = await stopSearchDaemon(dir);
      if (pid !== undefined) stopped.push(pid);
    } catch (error) {
      log(`没有停止搜索进程：${error}`);
      process.exitCode = 1;
    }
  }
  log(`已停止搜索进程：${stopped.join("、") || "无"}`);
}

// ---- 步骤 ----

/** 主书桌与来源各有一份 .workflow。子仓中的 .workflow 写进 info/exclude，否则算未提交的改动，不能重置。 */
function prepare(poolRoot) {
  const main = path.join(poolRoot, "work1");
  const old = path.join(poolRoot, "old1");
  for (const dir of [main, old]) {
    mkdirSync(path.join(dir, ".workflow"), { recursive: true });
    writeFileSync(path.join(dir, ".workflow/state.json"), '{"version":"3.0","status":"idle","sessions":[]}');
    writeFileSync(path.join(dir, ".workflow/project.md"), `# ${path.basename(dir)}\n`);
  }
  maestro(main, ...tipArgs("main tip", "zebraquark"));
  maestro(old, ...tipArgs("old tip", "legacyphrase"));
  for (const repo of MAIN_REPOS) appendFileSync(path.join(main, repo, ".git/info/exclude"), ".workflow/\n");
  return old;
}

/** 启动 job 并等它成功，返回最终快照。 */
export async function runJob(session, method, input) {
  const { jobId, ...rest } = await session.rpc(method, input);
  assert.ok(jobId, `${method} 没有启动：${JSON.stringify(rest)}`);
  const snapshot = await session.watchJob(jobId, isSettled);
  assert.equal(snapshot.status, "succeeded", JSON.stringify(snapshot));
  return snapshot;
}

/** 先预检，再确认各仓的 HEAD 后执行；重置与拆除相同。 */
export async function confirmAndRun(session, method, input) {
  const checked = await session.rpc(method, input);
  assert.equal(checked.blockedReason, undefined, JSON.stringify(checked));
  return runJob(session, method, { ...input, confirmedHeads: checked.heads.map(({ repo, headSha }) => ({ repo, headSha })) });
}

/** 手动收集，每个来源都要收完。 */
async function collect(session, poolId) {
  const { steps } = await runJob(session, "polydesk.knowledge.collect", { poolId });
  assert.deepEqual(steps.filter(({ status }) => status !== "done"), [], "有来源没有收完");
  return steps.at(-1).message;
}

/** 等全部操作结束，含后台建立的代码索引：它与拆除、停止搜索进程同时进行时，结果不固定；期间搜索偶尔会报 database is locked。索引失败不影响这里的核对，只写出来。 */
async function waitForJobs(session, poolRoot) {
  for (;;) {
    const { runningJobIds = [] } = await session.findPool(poolRoot);
    if (runningJobIds.length === 0) return;
    for (const jobId of runningJobIds) {
      const snapshot = await session.watchJob(jobId, isSettled);
      if (snapshot.status !== "succeeded") log(`后台操作没有成功：${JSON.stringify(snapshot)}`);
    }
  }
}

async function runSteps(port, poolRoot) {
  const [work1, work2, work3] = ALL_DESKS.map((name) => path.join(poolRoot, name));
  const old = prepare(poolRoot);
  const session = await openSession(port);
  try {
    log("a) 开启 Maestro，建 work2、work3，知识共享");
    const registered = await session.rpc("polydesk.pool.register", {
      name: "三仓系统", rootDir: poolRoot, knowledgeEngine: "maestro", knowledgeSources: [{ name: "old1", path: old }],
    });
    assert.equal(registered.ok, true, JSON.stringify(registered));
    const poolId = registered.pool.id;
    await expand(session, poolId, 2, 3);
    const workspaces = await registerWorkspaces(session, poolId, ["work2", "work3"]);
    assert.deepEqual(workspaces.map(({ desk, status }) => [desk, status]), [["work2", "registered"], ["work3", "registered"]]);
    await waitForJobs(session, poolRoot);
    assert.deepEqual(search(work2, "zebraquark"), ["main tip"]);
    assert.deepEqual(search(work2, "legacyphrase"), ["old tip"]);
    maestro(work1, ...tipArgs("later tip", "yakfusion"));
    assert.deepEqual(search(work2, "yakfusion"), ["later tip"], "主书桌新增的知识没有立即搜到");

    log("b) 在 work2 新建分支");
    await runJob(session, "polydesk.desk.start-task", { workspaceDir: work2, mode: "new", branchName: BRANCH, repos: BRANCH_REPOS });
    const reposOnBranch = async () => {
      const { repos } = await session.rpc("polydesk.desk.status", { workspaceDir: work2 });
      return repos.filter(({ branch }) => branch === BRANCH).map(({ repo }) => repo).sort();
    };
    assert.deepEqual(await reposOnBranch(), BRANCH_REPOS);

    log("c) 从 work2 写回主书桌被拒绝");
    assert.throws(
      () => maestro(work2, ...tipArgs("written back", "wombatdrive"), "--repo", "main"),
      ({ status, stdout, stderr }) => status > 0 && `${stdout}${stderr}`.includes("does not grant write capability"),
    );
    for (const dir of [work1, work3]) {
      assert.deepEqual(search(dir, "zebraquark"), ["main tip"]); // 先确认搜索正常，下面搜不到才有意义
      assert.deepEqual(search(dir, "wombatdrive"), []);
    }

    const pending = [];
    const checkPending = async (moment) => {
      const inbox = await session.rpc("polydesk.knowledge.inbox", { poolId });
      const expected = EXPECTED_PENDING[pending.length];
      assert.equal(inbox.pending, expected, `${moment}，待审应为 ${expected} 条，实际为 ${inbox.pending ?? inbox.detail}`);
      pending.push(inbox.pending);
      return inbox;
    };

    log("d) 重置 work2 时收集知识，在主书桌整理");
    stageTip(work2, "e2e-root", "root tip", "quokkaroot");
    stageTip(path.join(work2, "frontend"), "e2e-frontend", "frontend tip", "quokkafront");
    const reset = await confirmAndRun(session, "polydesk.desk.reset", { workspaceDir: work2 });
    assert.ok(reset.steps.some(({ message }) => message === "已收集 2 条知识，待审 2 条，自动暂存 0 条"), JSON.stringify(reset.steps));
    assert.deepEqual(await reposOnBranch(), []);
    await checkPending("重置 work2 后");
    const collected = [await collect(session, poolId)];
    const { instruction } = await checkPending("再次收集后");

    const [, inboxId] = /maestro knowledge review (\S+) --refresh --json/.exec(instruction);
    const review = (...options) => maestroJson(work1, "knowledge", "review", inboxId, ...options).candidates;
    const candidates = Object.fromEntries(review("--refresh").map(({ title, candidate_id: id }) => [title, id]));
    assert.deepEqual(Object.keys(candidates).sort(), ["frontend tip", "root tip"]);
    maestro(work1, "knowledge", "promote", inboxId, "--candidate", candidates["root tip"]);
    assert.equal(review().find(({ title }) => title === "root tip").status, "promoted");
    appendFileSync(path.join(work1, ".workflow/polydesk-inbox/dismissed.txt"), `${candidates["frontend tip"]}\n`);
    await checkPending("一条入库、一条写进 dismissed.txt 后");
    await waitForJobs(session, poolRoot);
    assert.deepEqual(search(work3, "quokkaroot"), ["root tip"]);
    assert.deepEqual(search(work3, "quokkafront"), []);
    collected.push(await collect(session, poolId));
    await checkPending("整理完再收集后");

    log("e) 拆除 work3，同一编号重建");
    stageTip(work3, "e2e-work3", "work3 tip", "quokkathree");
    await runJob(session, "polydesk.desk.fetch-all", { workspaceDir: work3 });
    await waitForJobs(session, poolRoot);
    const removed = await confirmAndRun(session, "polydesk.desk.remove", { poolId, deskName: "work3" });
    assert.ok(!existsSync(work3), "work3 的目录还在");
    const quarantine = readdirSync(path.join(poolRoot, ".polydesk-quarantine"));
    assert.equal(quarantine.length, 1, `隔离区的内容不符：${quarantine}`);
    assert.match(quarantine[0], /^work3-\.workflow-\d{8}T\d{9}Z$/);
    assert.ok(existsSync(path.join(poolRoot, ".polydesk-quarantine", quarantine[0], ".workflow/sessions/e2e-work3")));
    await checkPending("拆除 work3 后");
    collected.push(await collect(session, poolId));
    await checkPending("从隔离区再收集后");
    assert.deepEqual(pending, EXPECTED_PENDING);
    await expand(session, poolId, 3, 3);
    assert.deepEqual((await registerWorkspaces(session, poolId, ["work3"])).map(({ status }) => status), ["registered"]);
    await waitForJobs(session, poolRoot);
    assert.deepEqual(search(work3, "zebraquark"), ["main tip"]);
    const { desks } = await session.findPool(poolRoot);
    assert.deepEqual(desks.map(({ name, state, health }) => [name, state, health]), ALL_DESKS.map((name) => [name, "ready", "ok"]));
    await waitForJobs(session, poolRoot);
    return { ok: true, poolId, pending, collected, quarantine, removed: removed.steps };
  } finally {
    await session.close();
  }
}

async function runKnowledge(port, poolRoot) {
  try {
    return await runSteps(port, poolRoot);
  } finally {
    await stopSearchDaemons(poolRoot);
  }
}

if (isMain(import.meta.url)) await runScript(runKnowledge);
