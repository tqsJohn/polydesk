// 私有 daemon 的测试客户端。先 source env.sh（取得 PASEO_SDK_ROOT），用法：
//   node client.mjs <端口> rpc <插件 id> <方法> '<JSON 输入>'
//   node client.mjs <端口> workspaces | agents
//   node client.mjs <端口> remove-project <projectId> [--force]
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

export async function connect(portText) {
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`端口无效：${portText}`);
  if (port === 6767) throw new Error("拒绝连接日常 daemon 的端口 6767");

  const clientRoot = path.join(requireEnv("PASEO_SDK_ROOT"), "client");
  const load = (file) => import(pathToFileURL(path.join(clientRoot, file)).href);
  const { createHostClient } = await load("dist/node/index.js");
  const { createPaseoApi } = await load("dist/index.js");
  const { version } = JSON.parse(readFileSync(path.join(clientRoot, "package.json"), "utf8"));

  const client = createHostClient(`127.0.0.1:${port}`, {
    clientId: `polydesk-test-${process.pid}`,
    clientType: "cli",
    appVersion: version,
    reconnect: { enabled: false },
  });
  await client.connect();
  return { client, paseo: createPaseoApi(client) };
}

/** 调用探针插件；探针返回 ok: false 时抛出其中的错误 */
export async function callProbe(client, method, input = {}) {
  const result = await client.invokePluginRpc("polydesk-probe", method, input);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

async function listAll(source) {
  const entries = [];
  let cursor;
  do {
    const result = await source.list({ includeBackground: true, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    entries.push(...result.entries);
    cursor = result.pageInfo.nextCursor;
  } while (cursor);
  return entries;
}

const commands = {
  rpc: ({ client }, [pluginId, method, input = "{}"]) => client.invokePluginRpc(pluginId, method, JSON.parse(input)),
  workspaces: ({ paseo }) => listAll(paseo.workspaces),
  agents: ({ paseo }) => listAll(paseo.agents),
  "remove-project": ({ client }, [projectId, flag]) => client.removeProject(projectId, { force: flag === "--force" }),
};

async function main([port, command, ...args]) {
  if (!Object.hasOwn(commands, command ?? "")) {
    throw new Error("用法：client.mjs <端口> rpc <插件 id> <方法> '<JSON>' | workspaces | agents | remove-project <projectId> [--force]");
  }
  const connection = await connect(port);
  try {
    console.log(JSON.stringify(await commands[command](connection, args), null, 2));
  } finally {
    await connection.client.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
