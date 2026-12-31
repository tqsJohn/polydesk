// 实测 agents.list 对「Agent 空闲但有后台任务」报告什么（B1～B3），只作记录，不改变首版行为。
// 前提：已 source env.sh，私有 daemon 在运行并已安装探针；同一个 daemon 只能运行一次。
// 退出码：写出三项结果即为 0，不论 pass；脚本自身出错为 1。
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { callProbe, connect, requireEnv } from "./client.mjs";

const INTERVAL_MS = 250;
const root = requireEnv("PD_ROOT");
const evidenceDir = requireEnv("EVIDENCE_DIR");
const { client } = await connect(requireEnv("PD_PORT"));

const directory = path.join(root, "background");
await mkdir(directory);
const { id: workspaceId } = await callProbe(client, "probe.ws.create", { path: directory });

/** 新建 Agent，从创建返回起每 250 毫秒采样一次；失败时返回已有采样与原因 */
async function observe(durationMs, prompt) {
  const samples = [];
  try {
    const agentId = await callProbe(client, "probe.agent.create", { workspaceId, ...(prompt ? { prompt } : {}) });
    const createdAt = Date.now();
    while (Date.now() - createdAt < durationMs) {
      const startedAt = Date.now();
      const agents = await callProbe(client, "probe.agents.list");
      const agent = agents.find((entry) => entry.id === agentId);
      if (!agent) throw new Error("agents.list 中没有该 Agent");
      samples.push({ at: new Date(startedAt).toISOString(), sinceMs: startedAt - createdAt, agent });
      await sleep(Math.max(0, INTERVAL_MS - (Date.now() - startedAt)));
    }
    return { prompt, samples };
  } catch (error) {
    return { prompt, samples, error: error instanceof Error ? error.message : String(error) };
  }
}

const describe = ({ status, backgroundWork, waitingOn }) =>
  `status ${status}、backgroundWork ${JSON.stringify(backgroundWork)}、waitingOn ${waitingOn}`;
const busyCount = (sample) => sample.agent.backgroundWork?.count ?? 0;
const settled = (sample) => sample.agent.status === "idle" && busyCount(sample) === 0;

/** 合并连续相同的采样，写成「0.0s 状态 → 8.1s 状态」 */
function timeline(samples) {
  const changes = samples.filter((sample, i) => i === 0 || describe(sample.agent) !== describe(samples[i - 1].agent));
  return changes.map((sample) => `${(sample.sinceMs / 1000).toFixed(1)}s ${describe(sample.agent)}`).join(" → ");
}

const missing = (reason) => ({ actual: `未取得：${reason.replaceAll(root, "<PD_ROOT>")}`, pass: false });

const idle = await observe(3000);
const busy = await observe(30000, "start a background shell command for 8000ms");
const firstBusy = busy.samples.find((sample) => busyCount(sample) > 0);

const b1 = idle.error
  ? missing(idle.error)
  : { actual: `采样 3 秒，最后一次：${describe(idle.samples.at(-1).agent)}`, pass: settled(idle.samples.at(-1)) };
const b2 = busy.error
  ? missing(busy.error)
  : {
      actual: `采样 30 秒：${timeline(busy.samples)}`,
      pass: busy.samples.some((sample) => sample.agent.status === "idle" && busyCount(sample) === 1),
    };
function judgeB3() {
  if (busy.error) return missing(busy.error);
  if (!firstBusy) return missing("B2 没有报告后台任务");
  const last = busy.samples.at(-1);
  return { actual: `创建后 ${(last.sinceMs / 1000).toFixed(1)} 秒，最后一次：${describe(last.agent)}`, pass: settled(last) };
}

const results = [
  { id: "B1", expected: "没有后台任务的空闲 Agent：status 为 idle，backgroundWork 为 null 或 count 为 0", ...b1 },
  {
    id: "B2",
    expected: "空闲但有后台任务：至少一次采样 status 为 idle 且 backgroundWork.count 为 1",
    ...b2,
    note: "mock 的后台任务只是定时器，不是真的进程",
  },
  { id: "B3", expected: "后台任务结束：status 为 idle，且 count 归 0 或 backgroundWork 为 null", ...judgeB3() },
];
const limits = [
  "真实 provider 需要凭据，未测",
  "上报后台任务的 provider 有 claude、codex、opencode（v2）、omp、mock；其他 provider 不上报自己的后台任务，字段缺省，或 count 只含 daemon 加入的项，都不代表没有后台任务（源码阅读，未实测）",
  "backgroundWork.count 还包含 daemon 加入的心跳任务与变更请求监视，runningCount 不含心跳，与 count 相同时省略，清单只在 daemon 内存中（源码阅读，未实测）",
];

const { version } = client.getLastServerInfoMessage();
await client.close();
const output = (value) => `${JSON.stringify(value, null, 2)}\n`;
await writeFile(path.join(evidenceDir, "background-samples.json"), output({ version, workspaceId, directory, idle, busy }));
await writeFile(
  fileURLToPath(new URL("background-work.json", import.meta.url)),
  output({ version, provider: "mock", results, limits }),
);
for (const { id, actual, pass } of results) console.log(`${id} ${pass ? "符合预期" : "与预期不同"}：${actual}`);
