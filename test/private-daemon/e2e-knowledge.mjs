// L534、L553 的私有环境部分：Wiki 复制到各书桌、从书桌提到主书桌、审核后同步、重置与拆除时的保管、拆除后重建。
// 前提与 e2e-pool.mjs 相同：私有 daemon 在运行，已执行 seed.sh 并安装插件，POOL_ROOT 还没有注册过；daemon 与本脚本的 PATH 中都要有 evolve。
// 不重启私有 daemon。evolve 只在 env.sh 的隔离环境中执行。
// 用法：PD_ROOT=<目录> node e2e-knowledge.mjs <端口> <POOL_ROOT>。结果以 JSON 写到标准输出，进度写到标准错误。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expand, isMain, isSettled, log, openSession, registerWorkspaces, runScript } from "./e2e-pool.mjs";

const DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const ALL_DESKS = ["work1", "work2", "work3"];
const MAIN_REPOS = ["frontend", "backend", "middleware"];
const BRANCH_REPOS = ["backend", "frontend"];
const BRANCH = "feat/e2e-knowledge";

// ---- evolve ----

/** 在隔离环境中执行，退出码非 0 时抛错。 */
function evolve(cwd, ...args) {
  const script = 'source "$1" && cd "$2" && shift 2 && exec evolve "$@"';
  return JSON.parse(execFileSync("bash", ["-c", script, "bash", path.join(DIRECTORY, "env.sh"), cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
  }));
}
/** 搜到的约束的标题。 */
const search = (cwd, keyword) => evolve(cwd, "search", keyword, "--mode", "context").constraints.map(({ title }) => title);
/** 相当于在 cwd 中工作的 Agent 提交一条约束，root 为写入的位置。返回提案的编号。 */
const propose = (cwd, root, title, content) =>
  evolve(cwd, "kb", "add", "--root", root, "--kind", "constraint", "--title", title, "--content", content, "--evidence", "e2e:1").id;
const approve = (root, id) => evolve(root, "kb", "apply", id, "--root", root);

// ---- 步骤 ----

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

/** 等全部操作结束，含后台建立的代码索引。索引失败不影响这里的核对，只写出来。 */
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
  // 子仓中的 .evolve 写进 info/exclude，否则算未提交的改动，不能重置
  for (const repo of MAIN_REPOS) appendFileSync(path.join(work1, repo, ".git/info/exclude"), ".evolve/\n");
  approve(work1, propose(work1, work1, "Main rule", "zebraquark gateways are limited"));
  const session = await openSession(port);
  try {
    log("a) 启用 Evolve，建 work2、work3，都能搜到主书桌的 Wiki");
    const registered = await session.rpc("polydesk.pool.register", { name: "三仓系统", rootDir: poolRoot, knowledgeEngine: "evolve" });
    assert.equal(registered.ok, true, JSON.stringify(registered));
    const poolId = registered.pool.id;
    const inbox = () => session.rpc("polydesk.knowledge.inbox", { poolId });
    await expand(session, poolId, 2, 3);
    const workspaces = await registerWorkspaces(session, poolId, ["work2", "work3"]);
    assert.deepEqual(workspaces.map(({ desk, status }) => [desk, status]), [["work2", "registered"], ["work3", "registered"]]);
    await waitForJobs(session, poolRoot);
    for (const dir of [work2, work3]) {
      assert.deepEqual(search(dir, "zebraquark"), ["Main rule"]);
      assert.ok(existsSync(path.join(dir, ".codegraph/codegraph.db")), `${dir} 没有代码索引`);
    }
    assert.deepEqual(await inbox(), { pending: 0, strays: [], outdated: [], command: `evolve kb ui --root ${work1}`, warnings: [] });

    log("b) 在 work2 新建分支");
    await runJob(session, "polydesk.desk.start-task", { workspaceDir: work2, mode: "new", branchName: BRANCH, repos: BRANCH_REPOS });
    const reposOnBranch = async () => {
      const { repos } = await session.rpc("polydesk.desk.status", { workspaceDir: work2 });
      return repos.filter(({ branch }) => branch === BRANCH).map(({ repo }) => repo).sort();
    };
    assert.deepEqual(await reposOnBranch(), BRANCH_REPOS);

    log("c) 从 work2 提到主书桌，批准后同步，work3 能搜到");
    const proposal = propose(work2, work1, "Desk rule", "yakfusion needs a lock");
    assert.equal((await inbox()).pending, 1);
    approve(work1, proposal);
    assert.deepEqual(await inbox().then(({ pending, outdated }) => ({ pending, outdated })), { pending: 0, outdated: ["work2", "work3"] });
    const synced = await session.rpc("polydesk.knowledge.sync-wiki", { poolId });
    assert.deepEqual(synced, { synced: ["work2", "work3"], warnings: [] });
    assert.ok(search(work3, "yakfusion").includes("Desk rule"));
    const status = await session.rpc("polydesk.desk.status", { workspaceDir: work3 });
    assert.deepEqual(status.wikiStatus, { synced: true });

    log("d) 重置 work2：本工作区的经验还在，自己改过的 wiki/ 移到待清理目录");
    evolve(work2, "kb", "add", "--kind", "episodic", "quokkaroot tip", "--session", "e2e");
    const [entry] = readdirSync(path.join(work2, "wiki/entries"));
    writeFileSync(path.join(work2, "wiki/entries", entry), "自己改的");
    await waitForJobs(session, poolRoot);
    const reset = await confirmAndRun(session, "polydesk.desk.reset", { workspaceDir: work2 });
    assert.deepEqual(await reposOnBranch(), []);
    assert.equal(readFileSync(path.join(work2, "wiki/entries", entry), "utf8"), readFileSync(path.join(work1, "wiki/entries", entry), "utf8"));
    assert.equal(evolve(work2, "search", "quokkaroot", "--mode", "context").episodic.length, 1);

    log("e) 拆除 work3，同一编号重建");
    propose(work3, work3, "Stray rule", "quokkathree");
    propose(path.join(work3, "frontend"), path.join(work3, "frontend"), "Stray repo rule", "quokkafront");
    assert.deepEqual((await inbox()).strays, [{ place: "work3", pending: 1 }, { place: "work3/frontend", pending: 1 }]);
    await runJob(session, "polydesk.desk.fetch-all", { workspaceDir: work3 });
    await waitForJobs(session, poolRoot);
    const checked = await session.rpc("polydesk.desk.remove", { poolId, deskName: "work3" });
    assert.match(checked.pendingNote, /work3 中有 1 条.*work3\/frontend 中有 1 条/);
    const removed = await confirmAndRun(session, "polydesk.desk.remove", {
      poolId, deskName: "work3", confirmedIgnoredDirs: checked.ignoredDirs.filter(({ isCache }) => !isCache).map((dir) => dir.path),
    });
    assert.ok(!existsSync(work3), "work3 的目录还在");
    const quarantine = readdirSync(path.join(poolRoot, ".polydesk-quarantine")).sort();
    assert.deepEqual(quarantine.map((name) => name.replace(/-\d{8}T\d{9}Z$/, "")), ["work2-wiki", "work3-frontend-knowledge", "work3-knowledge"]);
    for (const name of quarantine.slice(1)) {
      const kept = path.join(poolRoot, ".polydesk-quarantine", name);
      assert.equal(evolve(poolRoot, "kb", "changes", "--root", kept).length, 1, `${name} 中的提案没有保留`);
    }
    await expand(session, poolId, 3, 3);
    assert.deepEqual((await registerWorkspaces(session, poolId, ["work3"])).map(({ status: result }) => result), ["registered"]);
    await waitForJobs(session, poolRoot);
    assert.ok(search(work3, "zebraquark").includes("Main rule"));
    const { desks } = await session.findPool(poolRoot);
    assert.deepEqual(desks.map(({ name, state, health }) => [name, state, health]), ALL_DESKS.map((name) => [name, "ready", "ok"]));
    return { ok: true, poolId, quarantine, reset: reset.steps, removed: removed.steps };
  } finally {
    await session.close();
  }
}

if (isMain(import.meta.url)) await runScript(runSteps);
