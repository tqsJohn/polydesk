// T516 的私有环境部分：注册、建两张书桌、注册 Workspace，再重跑一次。
// 前提：私有 daemon 在运行，已执行 seed.sh 并安装插件，POOL_ROOT 还没有注册过。
// 用法：PD_ROOT=<目录> node e2e-pool.mjs <端口> <POOL_ROOT>。结果以 JSON 写到标准输出，进度写到标准错误。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, requireEnv } from "./client.mjs";

const PLUGIN = "paseo-polydesk";
const DIRECTORY = path.dirname(fileURLToPath(import.meta.url));

export const log = (message) => console.error(message);

/** 经 env.sh 取得 SDK 位置并核对端口，与其他脚本用同一套检查。 */
export function loadEnv(portText) {
  requireEnv("PD_ROOT");
  const script = 'source "$1" && printf "%s\\n%s\\n" "$PD_PORT" "$PASEO_SDK_ROOT"';
  const [port, sdkRoot] = execFileSync("bash", ["-c", script, "bash", path.join(DIRECTORY, "env.sh")], { encoding: "utf8" }).split("\n");
  assert.equal(portText, port, `端口与 PD_ROOT 中记录的 ${port} 不同`);
  process.env.PASEO_SDK_ROOT = sdkRoot;
}

/** daemon 开始监听之后，插件加载完成之前会返回 503；只对它重试。 */
async function connectReady(port) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      return await connect(port);
    } catch (error) {
      if (!String(error).includes("503") || Date.now() > deadline) throw error;
      await sleep(200);
    }
  }
}

export async function openSession(port) {
  const { client, paseo } = await connectReady(port);
  const rpc = (method, input = {}) => client.invokePluginRpc(PLUGIN, method, input);
  return {
    rpc,
    close: () => client.close(),
    async listWorkspaces() {
      return (await paseo.workspaces.list({ includeBackground: true, page: { limit: 200 } })).entries;
    },
    async findPool(rootDir) {
      const pool = (await rpc("polydesk.pool.list")).pools.find((item) => item.rootDir === rootDir);
      assert.ok(pool, `没有注册书桌池：${rootDir}`);
      return pool;
    },
    /** 返回第一个使 accept 为真的快照。 */
    watchJob(jobId, accept, timeoutMs = 60_000) {
      const subscription = client.observePluginRpc(PLUGIN, "polydesk.job.watch", { jobId });
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待 job ${jobId} 超过 ${timeoutMs} 毫秒`)), timeoutMs);
        subscription.subscribe({
          snapshot() {}, // 只含订阅 ID，job 的快照都经 update 推送
          update({ type, payload }) {
            if (type === "plugin.rpc.closed") reject(new Error(`订阅已关闭：${payload.error ?? "没有说明"}`));
            if (type === "plugin.rpc.event" && accept(payload.event)) {
              clearTimeout(timer);
              resolve(payload.event);
            }
          },
          error: reject,
        });
      }).finally(() => subscription.release());
    },
  };
}

export const isSettled = ({ status }) => status !== "running";

/** 扩容到结束，返回最终快照。 */
export async function expand(session, poolId, startIndex, endIndex) {
  const { jobId, ...rest } = await session.rpc("polydesk.pool.expand", { poolId, startIndex, endIndex });
  assert.ok(jobId, `扩容没有启动：${JSON.stringify(rest)}`);
  const snapshot = await session.watchJob(jobId, isSettled);
  assert.equal(snapshot.status, "succeeded", JSON.stringify(snapshot));
  return snapshot;
}

export async function registerWorkspaces(session, poolId, deskNames) {
  const { blockedReason, results } = await session.rpc("polydesk.pool.register-workspaces", { poolId });
  assert.equal(blockedReason, undefined);
  return results.filter(({ desk }) => deskNames.includes(desk));
}

export const isMain = (url) => Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(url);

/** 成功时输出 JSON；失败时退出码为 1。 */
export async function runScript(body) {
  try {
    const [port, poolRoot] = process.argv.slice(2);
    if (!port || !poolRoot) throw new Error("用法：PD_ROOT=<目录> node <脚本> <端口> <POOL_ROOT>");
    loadEnv(port);
    console.log(JSON.stringify(await body(port, path.resolve(poolRoot)), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  }
}

// ---- T516 ----

const DESKS = ["work2", "work3"];

async function runPool(port, poolRoot) {
  const session = await openSession(port);
  try {
    log("a) 注册");
    const registered = await session.rpc("polydesk.pool.register", {
      name: "三仓系统", rootDir: poolRoot, copyIgnoredFiles: ["frontend/.env.local"],
    });
    assert.equal(registered.ok, true, JSON.stringify(registered));
    const trunks = Object.fromEntries(registered.pool.repos.map(({ name, defaultRef }) => [name, defaultRef]));
    assert.deepEqual(trunks, {
      frontend: "refs/remotes/origin/main", backend: "refs/remotes/origin/master", middleware: "refs/remotes/origin/main",
    });
    const poolId = registered.pool.id;

    /** b) 扩容；c) 注册 Workspace；d) 核对文件。重跑时步骤相同。 */
    async function build(expectedStatus) {
      const job = await expand(session, poolId, 2, 3);
      const results = await registerWorkspaces(session, poolId, DESKS);
      assert.deepEqual(results.map(({ desk, status }) => [desk, status]), DESKS.map((desk) => [desk, expectedStatus]));
      const entries = await session.listWorkspaces();
      const workspaces = Object.fromEntries(DESKS.map((desk) => {
        const found = entries.filter(({ workspaceDirectory }) => workspaceDirectory === path.join(poolRoot, desk));
        assert.equal(found.length, 1, `${desk} 应当只有 1 个 Workspace，实际有 ${found.length} 个`);
        assert.equal(found[0].id, results.find((item) => item.desk === desk).workspaceId);
        return [desk, found[0].id];
      }));
      const ours = entries.filter(({ workspaceDirectory }) => path.dirname(workspaceDirectory) === poolRoot);
      assert.deepEqual(ours.map(({ workspaceDirectory }) => path.basename(workspaceDirectory)).sort(), ["work1", ...DESKS]);
      assert.equal(new Set(ours.map(({ projectId }) => projectId)).size, 1, "全部书桌应当在同一个 Paseo 项目中");
      return { job, workspaces };
    }
    log("b、c) 建 work2、work3 并注册 Workspace");
    const first = await build("registered");

    log("d) 核对本地配置与模板");
    const source = readFileSync(path.join(poolRoot, "work1/frontend/.env.local"));
    for (const desk of DESKS) {
      assert.ok(source.equals(readFileSync(path.join(poolRoot, desk, "frontend/.env.local"))), `${desk} 的 .env.local 与主书桌不同`);
      for (const file of ["AGENTS.md", "paseo.json"]) assert.ok(existsSync(path.join(poolRoot, desk, file)), `${desk} 缺少 ${file}`);
    }

    log("e) 重跑");
    const second = await build("existing");
    assert.deepEqual(second.workspaces, first.workspaces);
    const { desks } = await session.findPool(poolRoot);
    assert.deepEqual(desks.map(({ name, state, health }) => [name, state, health]), ["work1", ...DESKS].map((name) => [name, "ready", "ok"]));
    return { ok: true, poolId, trunks, first, second, desks };
  } finally {
    await session.close();
  }
}

if (isMain(import.meta.url)) await runScript(runPool);
