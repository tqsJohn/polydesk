// T517：挂载子仓期间强制结束 daemon，重启后进度为 lost、书桌残缺且没有注册 Workspace，续做后恢复正常。
// 前提：已对同一个 PD_ROOT 执行 e2e-pool.mjs，还没有 work4。会重启私有 daemon。
// 用法：PD_ROOT=<目录> node e2e-restart.mjs <端口> <POOL_ROOT>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expand, isMain, log, openSession, registerWorkspaces, runScript } from "./e2e-pool.mjs";

const DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const DESK = "work4";
const REPOS = ["frontend", "backend", "middleware"];
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/** 让 backend 每检出一个文件都要等 30 秒，挂载因此停在中途；返回的函数撤销设置。 */
export function slowCheckout(poolRoot) {
  const mainRepo = path.join(poolRoot, "work1/backend");
  const attributes = path.join(mainRepo, ".git/info/attributes");
  git(mainRepo, "config", "filter.slow.smudge", "sleep 30; cat");
  mkdirSync(path.dirname(attributes), { recursive: true });
  writeFileSync(attributes, "* filter=slow\n", { flag: "wx" }); // 已存在时报错，不覆盖
  return () => {
    git(mainRepo, "config", "--remove-section", "filter.slow");
    rmSync(attributes);
  };
}

function listProcesses() {
  const output = execFileSync("ps", ["-ww", "-eo", "pid=,ppid=,pgid=,args="], { encoding: "utf8" });
  return output.split("\n").flatMap((line) => {
    const [, pid, ppid, pgid, args] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s(.*)$/.exec(line) ?? [];
    return pid === undefined ? [] : [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), args }];
  });
}

/**
 * 已停在检出阶段的 git worktree add，即同一进程组中有 slowCheckout 的 sleep；没有启动过滤器的很快就会结束，不必处理。
 * 不含本脚本与它的祖先，它们的命令行可能写有同样的文字。
 */
export function findStalledAdds(poolRoot) {
  const processes = listProcesses();
  const own = new Set();
  for (let pid = process.pid; pid > 1 && !own.has(pid); pid = processes.find((item) => item.pid === pid)?.ppid ?? 0) own.add(pid);
  const stalled = new Set(processes.filter(({ args }) => args === "sleep 30").map(({ pgid }) => pgid));
  return processes.filter(({ pid, pgid, args }) =>
    !own.has(pid) && stalled.has(pgid) && path.basename(args.split(" ")[0]) === "git" && args.includes("worktree add") && args.includes(poolRoot));
}

/** 全部子孙进程的 pid，不含 excludedGroups 中的。 */
function descendants(rootPid, excludedGroups) {
  const processes = listProcesses().filter(({ pgid }) => !excludedGroups.has(pgid));
  const found = new Set([rootPid]);
  for (let size = 0; size !== found.size; ) {
    size = found.size;
    for (const { pid, ppid } of processes) if (found.has(ppid)) found.add(pid);
  }
  return found;
}

async function waitUntilGone(pids) {
  for (const deadline = Date.now() + 15_000; listProcesses().some(({ pid }) => pids.has(pid)); await sleep(50)) {
    assert.ok(Date.now() < deadline, "daemon 的进程没有全部结束");
  }
}

/** 发信号前重读命令行：pid 可能已被复用。 */
function killGroup({ pid, pgid }, mustInclude) {
  const now = listProcesses().find((item) => item.pid === pid);
  assert.ok(now && now.pgid === pgid && now.args.includes(mustInclude), `进程 ${pid} 不是预期的进程：${now?.args}`);
  log(`SIGKILL 进程组 ${pgid}：${now.args}`);
  process.kill(-pgid, "SIGKILL");
}

async function interrupt(session, poolRoot, poolId) {
  const restoreCheckout = slowCheckout(poolRoot);
  try {
    const { jobId } = await session.rpc("polydesk.pool.expand", { poolId, startIndex: 4, endIndex: 4 });
    assert.ok(jobId, "扩容没有启动");
    await session.watchJob(jobId, ({ steps }) =>
      steps.some(({ desk, repo, status }) => desk === DESK && repo === "backend" && status === "running"));
    // step 先变为 running，git 随后才启动
    let adds = [];
    for (const deadline = Date.now() + 15_000; adds.length === 0 && Date.now() < deadline; await sleep(100)) adds = findStalledAdds(poolRoot);
    assert.ok(adds.length > 0, "没有找到停在检出阶段的 git worktree add");

    const root = process.env.PD_ROOT;
    const daemonPid = Number(readFileSync(path.join(root, "daemon.pid"), "utf8"));
    const daemon = listProcesses().find(({ pid }) => pid === daemonPid);
    assert.ok(daemon, `daemon 进程 ${daemonPid} 不存在`);
    // daemon 的 worker 与插件不在这个进程组中，稍后才自行退出。等它们退出后再结束 git，
    // 否则插件会按普通的失败处理完这个 job。git 也在自己的进程组中，不会随 daemon 结束
    const daemonPids = descendants(daemonPid, new Set(adds.map(({ pgid }) => pgid)));
    killGroup(daemon, root);
    await waitUntilGone(daemonPids);
    for (const add of adds) killGroup(add, poolRoot);
    return { jobId, killed: [daemon, ...adds].map(({ pid, args }) => ({ pid, args })) };
  } finally {
    restoreCheckout();
  }
}

async function restartDaemon(port) {
  const env = { ...process.env };
  delete env.PD_PORT; // 沿用 pd.env 中的端口
  const output = execFileSync("bash", [path.join(DIRECTORY, "start.sh")], { env, encoding: "utf8" });
  assert.match(output, new RegExp(`:${port}\\b`));
}

async function runRestart(port, poolRoot) {
  let session = await openSession(port);
  try {
    const { id: poolId, desks } = await session.findPool(poolRoot);
    assert.ok(!desks.some(({ name }) => name === DESK), `${DESK} 已存在，不能测试中断`);

    log("a～c) 挂载 backend 期间结束 git 与 daemon");
    const { jobId, killed } = await interrupt(session, poolRoot, poolId);
    await session.close().catch(() => undefined); // 连接已随 daemon 断开

    log("d) 重新启动");
    await restartDaemon(port);
    session = await openSession(port);

    log("e) 旧 job 为 lost，书桌残缺");
    const lost = await session.watchJob(jobId, () => true);
    assert.deepEqual(lost, { jobId, status: "lost", steps: [] });
    const interrupted = (await session.findPool(poolRoot)).desks.find(({ name }) => name === DESK);
    assert.equal(interrupted.state, "creating");
    assert.equal(interrupted.health, "incomplete");
    assert.equal(interrupted.paseoWorkspaceId, undefined);

    log("f) 续做");
    const resumed = await expand(session, poolId, 4, 4);
    const [workspace] = await registerWorkspaces(session, poolId, [DESK]);
    assert.equal(workspace.status, "registered");
    const recovered = (await session.findPool(poolRoot)).desks.find(({ name }) => name === DESK);
    assert.equal(recovered.state, "ready");
    assert.equal(recovered.health, "ok");
    for (const file of ["AGENTS.md", "paseo.json", "frontend/.env.local"]) assert.ok(existsSync(path.join(poolRoot, DESK, file)), `缺少 ${file}`);
    for (const repo of REPOS) assert.equal(git(path.join(poolRoot, DESK, repo), "status", "--porcelain"), "");
    const quarantine = readdirSync(path.join(poolRoot, ".polydesk-quarantine"));
    assert.ok(quarantine.some((name) => /^work4-backend-\d{8}T\d{9}Z$/.test(name)), `隔离区中没有 backend 的残留：${quarantine}`);
    return { ok: true, killed, lost, interrupted, resumed, workspace, recovered, quarantine };
  } finally {
    await session.close().catch(() => undefined);
  }
}

if (isMain(import.meta.url)) await runScript(runRestart);
