// 去掉任务功能之后的升级清理：启动时只删除自己生成的、没有改过的旧任务文件，其余保留并列出；数据文件中的旧任务记录一直不变。
// 前提与 e2e-pool.mjs 相同：私有 daemon 在运行，已执行 seed.sh 并安装插件，POOL_ROOT 还没有注册过。不需要 maestro。
// 会重启私有 daemon，并在它停止期间改写 PD_ROOT 中的插件数据。
// 用法：PD_ROOT=<目录> node e2e-legacy.mjs <端口> <POOL_ROOT>。结果以 JSON 写到标准输出，进度写到标准错误。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { requireEnv } from "./client.mjs";
import { confirmAndRun, runJob } from "./e2e-knowledge.mjs";
import { expand, isMain, log, openSession, registerWorkspaces, runScript } from "./e2e-pool.mjs";

const DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const DESKS = ["work1", "work2", "work3"];
const BRANCH = "feat/e2e-legacy";
const BOARD_FILE = "POLYDESK_BOARD.md";
const SLOT_FILE = ".polydesk-slot.json";
const BOARD_TEMPORARY = `${BOARD_FILE}.polydesk.tmp`;
const EDITED_COPY = "POLYDESK_BOARD.edited-20260101T000000000Z.md";

/** 旧版写入的任务，后三条依次为：状态不认识、缺少字段、类型不对。前两条分别占用随后要重置与删除的书桌。 */
const OLD_TASKS = [
  {
    id: "T-01", title: "登录页改版", status: "in_progress", assignedDesk: "work2", branch: "feat/login", repos: ["frontend", "backend"],
    notes: "先做手机版", followUpTodos: ["补充测试"], updatedAt: "2026-12-26T08:00:00.000Z",
  },
  { id: "T-02", title: "导出报表", status: "blocked", assignedDesk: "work3", repos: ["backend"], updatedAt: "2026-12-26T09:00:00.000Z" },
  { id: "T-03" },
  { id: "T-04", title: 4, status: "todo", repos: "middleware", updatedAt: null },
];

// ---- 旧文件 ----

const EMPTY_HASH = "0".repeat(64);
/** 旧文件的校验值：该处为 64 个 0 时全文的 sha256。在这里另写一份，不用服务端的，才能核对它的算法。 */
const seal = (blank) => blank.replace(EMPTY_HASH, createHash("sha256").update(blank).digest("hex"));

const renderBoard = (poolId) => seal(`<!-- polydesk-sha256:${EMPTY_HASH} -->
<!-- poolId: ${poolId} -->
# 任务清单：三仓系统

由 PolyDesk 生成，手动修改会被覆盖；请在 PolyDesk 的「任务」中修改。

## In Progress（进行中 — 禁止在其他工作区重复开发）

（无）
`);

const renderSlot = (poolId, deskName) => seal(`${JSON.stringify({
  contentHash: `polydesk-sha256:${EMPTY_HASH}`, poolId, deskName, isMain: deskName === "work1", boardPath: BOARD_FILE,
  currentTaskId: null, currentTaskTitle: null, activeBranch: null, activeRepos: [],
}, null, 2)}\n`);

/** 书桌根目录中的旧任务文件，含另存的副本与临时文件；目录不存在时抛错。 */
const legacyNames = (deskPath) => readdirSync(deskPath).filter((name) => /^(POLYDESK_BOARD|\.polydesk-slot)\./.test(name)).sort();

/** 放好旧文件，返回应当删除的与应当保留的；后者以绝对路径为键，值为内容。 */
function placeLegacyFiles(poolRoot, poolId) {
  const at = (desk, name) => path.join(poolRoot, desk, name);
  const removable = new Map([
    [at("work1", BOARD_FILE), renderBoard(poolId)],
    [at("work1", SLOT_FILE), renderSlot(poolId, "work1")],
    [at("work1", BOARD_TEMPORARY), "只写了一半"],
    [at("work2", SLOT_FILE), renderSlot(poolId, "work2")],
  ]);
  const kept = new Map([
    [at("work2", BOARD_FILE), `${renderBoard(poolId)}\n手工加的一行\n`],
    [at("work3", BOARD_FILE), renderBoard(randomUUID())],
    [at("work3", EDITED_COPY), "以前另存的副本\n"],
  ]);
  for (const [file, content] of [...removable, ...kept]) writeFileSync(file, content, { flag: "wx" });
  return { removable: [...removable.keys()], kept };
}

// ---- daemon 与插件数据 ----

/** 执行 start.sh 或 stop.sh，端口沿用 pd.env 中的。 */
function runDaemonScript(script, extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.PD_PORT;
  return execFileSync("bash", [path.join(DIRECTORY, script)], { env, encoding: "utf8" });
}

const registryFile = () => path.join(requireEnv("PD_ROOT"), "paseo-home/plugin-data/paseo-polydesk/registry.json");
const readRegistry = () => JSON.parse(readFileSync(registryFile(), "utf8"));

function savedPool(registry, poolId) {
  const pool = registry.pools.find(({ id }) => id === poolId);
  assert.ok(pool, `数据文件中没有项目 ${poolId}`);
  return pool;
}

/** 只在 daemon 停止时调用，否则会被它的下一次写入覆盖。 */
function writeOldTasks(poolId) {
  const registry = readRegistry();
  savedPool(registry, poolId).tasks = OLD_TASKS;
  writeFileSync(registryFile(), `${JSON.stringify(registry, null, 2)}\n`);
}

const assertTasksUnchanged = (poolId, moment) =>
  assert.deepEqual(savedPool(readRegistry(), poolId).tasks, OLD_TASKS, `${moment}，数据文件中的旧任务记录有变化`);

// ---- 步骤 ----

/** 注册并建好 work2、work3，返回项目 ID。 */
async function preparePool(port, poolRoot) {
  const session = await openSession(port);
  try {
    const registered = await session.rpc("polydesk.pool.register", { name: "三仓系统", rootDir: poolRoot });
    assert.equal(registered.ok, true, JSON.stringify(registered));
    const poolId = registered.pool.id;
    await expand(session, poolId, 2, 3);
    const workspaces = await registerWorkspaces(session, poolId, ["work2", "work3"]);
    assert.deepEqual(workspaces.map(({ desk, status }) => [desk, status]), [["work2", "registered"], ["work3", "registered"]]);
    return poolId;
  } finally {
    await session.close();
  }
}

async function runLegacy(port, poolRoot) {
  log("a) 注册，建 work2、work3");
  const poolId = await preparePool(port, poolRoot);

  log("b) 停止 daemon，写入旧任务记录与旧文件，再启动");
  runDaemonScript("stop.sh", { PD_KEEP: "1" });
  writeOldTasks(poolId);
  const { removable, kept } = placeLegacyFiles(poolRoot, poolId);
  assert.match(runDaemonScript("start.sh"), new RegExp(`:${port}\\b`));

  const session = await openSession(port);
  try {
    /** 保留的文件都没有变，磁盘上也没有别的旧文件。removedDesk 已不由插件管理，其中的不再列出。返回 pool.list 列出的。 */
    const checkFiles = async (moment, removedDesk) => {
      for (const [file, content] of kept) assert.equal(readFileSync(file, "utf8"), content, `${moment}，${file} 有变化`);
      const found = DESKS.flatMap((desk) => legacyNames(path.join(poolRoot, desk)).map((name) => path.join(poolRoot, desk, name)));
      assert.deepEqual(found.sort(), [...kept.keys()].sort(), `${moment}，旧文件不符`);
      const pool = await session.findPool(poolRoot);
      const listed = [...kept.keys()].filter((file) => path.basename(path.dirname(file)) !== removedDesk);
      assert.deepEqual([...(pool.keptTaskFiles ?? [])].sort(), listed.sort(), `${moment}，pool.list 列出的旧文件不符`);
      for (const key of ["tasks", "editedCopies"]) assert.ok(!Object.hasOwn(pool, key), `${moment}，pool.list 仍有 ${key}`);
      return pool.keptTaskFiles;
    };

    log("c) 启动时的清理");
    for (const deadline = Date.now() + 15_000; removable.some((file) => existsSync(file)); await sleep(100)) {
      assert.ok(Date.now() < deadline, `启动后没有删除：${removable.filter((file) => existsSync(file)).join("、")}`);
    }
    const keptTaskFiles = await checkFiles("启动后");
    assertTasksUnchanged(poolId, "启动后");

    log("d) 在 work2 新建分支");
    const work2 = path.join(poolRoot, "work2");
    const started = await runJob(session, "polydesk.desk.start-task", {
      workspaceDir: work2, mode: "new", branchName: BRANCH, repos: ["frontend", "backend"],
    });
    assertTasksUnchanged(poolId, "新建分支后");
    await checkFiles("新建分支后");

    log("e) 重置 work2");
    const reset = await confirmAndRun(session, "polydesk.desk.reset", { workspaceDir: work2 });
    assertTasksUnchanged(poolId, "重置后");
    await checkFiles("重置后");

    log("f) 删除 work3，保留的旧文件仍在磁盘上");
    await runJob(session, "polydesk.desk.fetch-all", { workspaceDir: path.join(poolRoot, "work3") });
    const removed = await confirmAndRun(session, "polydesk.desk.remove", { poolId, deskName: "work3" });
    assertTasksUnchanged(poolId, "删除后");
    await checkFiles("删除后", "work3");
    const { desks } = await session.findPool(poolRoot);
    assert.deepEqual(desks.map(({ name, state, health }) => [name, state, health]), [["work1", "ready", "ok"], ["work2", "ready", "ok"]]);

    return { ok: true, poolId, keptTaskFiles, steps: { started: started.steps, reset: reset.steps, removed: removed.steps } };
  } finally {
    await session.close();
  }
}

if (isMain(import.meta.url)) await runScript(runLegacy);
