// 实测 workspaces.open 的 8 种情形（O1～O8），结论写入 open-behavior.json，原始记录写入 EVIDENCE_DIR。
// 前提：已 source env.sh，私有 daemon 在运行并已安装探针，已运行 seed.sh --desk work2；同一个 daemon 只能运行一次。
// 退出码：0 = O1 通过；3 = O1 不通过；1 = 脚本自身出错。其余编号与预期不同时只记录。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rmdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { callProbe, connect, requireEnv } from "./client.mjs";

const run = promisify(execFile);
const root = requireEnv("PD_ROOT");
const evidenceDir = requireEnv("EVIDENCE_DIR");
const { client } = await connect(requireEnv("PD_PORT"));

const errorText = (error) => (error instanceof Error ? error.message : String(error));

/** 一个场景的目录、调用记录与 ID 代号（A、B、NEW） */
function createScene(id) {
  const dir = path.join(root, "open", id);
  const calls = [];
  const names = new Map();

  async function record(method, input, work) {
    const entry = { at: new Date().toISOString(), method, input };
    calls.push(entry);
    try {
      entry.value = await work();
      return entry.value;
    } catch (error) {
      entry.error = errorText(error);
      throw error;
    }
  }
  const call = (method, input) => record(method, input, () => callProbe(client, method, input));

  function nameOf(workspaceId) {
    if (!names.has(workspaceId)) {
      const count = [...names.values()].filter((name) => name.startsWith("NEW")).length;
      names.set(workspaceId, count === 0 ? "NEW" : `NEW${count + 1}`);
    }
    return names.get(workspaceId);
  }

  return {
    dir,
    calls,
    names,
    record,
    list: () => call("probe.ws.list", {}),
    async create(name, input) {
      const { id: workspaceId } = await call("probe.ws.create", input);
      names.set(workspaceId, name);
      return workspaceId;
    },
    async archive(workspaceId) {
      const result = await call("probe.ws.archive", { workspaceId });
      if (!result.archivedAt) throw new Error(`归档没有生效：${JSON.stringify(result)}`);
    },
    /** 报错也是要记录的实测结果，所以不抛出 */
    async open(cwd) {
      try {
        const { id: workspaceId } = await call("probe.ws.open", { cwd });
        return { id: workspaceId, text: nameOf(workspaceId) };
      } catch (error) {
        return { id: null, text: `报错「${errorText(error)}」` };
      }
    },
    async refresh(workspaceId) {
      try {
        const workspace = await call("probe.ws.refresh", { workspaceId });
        return { found: workspace !== null, text: workspace ? `目录 ${workspace.workspaceDirectory}` : "null" };
      } catch (error) {
        return { found: false, text: `报错「${errorText(error)}」` };
      }
    },
    /** probe.ws.list 只返回未归档的 Workspace */
    async activeAt(directory) {
      const entries = await this.list();
      return entries
        .filter((entry) => entry.workspaceDirectory === directory)
        .map((entry) => nameOf(entry.id))
        .sort()
        .join("、");
    },
    /** 去掉机器路径与 ID，结果才能提交 */
    tidy(text) {
      let result = text.replaceAll(`${dir}/`, "").replaceAll(`${root}/pool/`, "").replaceAll(root, "<PD_ROOT>");
      for (const [workspaceId, name] of names) result = result.replaceAll(workspaceId, name);
      return result;
    },
  };
}

const results = [];
const evidence = [];
let scriptFailed = false;

async function scenario(id, expected, work) {
  const scene = createScene(id);
  let outcome;
  try {
    await mkdir(scene.dir, { recursive: true });
    outcome = await work(scene);
  } catch (error) {
    scriptFailed = true;
    outcome = { actual: `脚本出错：${errorText(error)}`, pass: false };
  }
  const { actual, pass, note, facts } = outcome;
  results.push({ id, expected, actual: scene.tidy(actual), pass, ...(note ? { note: scene.tidy(note) } : {}) });
  evidence.push({ id, pass, actual, note, facts, names: Object.fromEntries(scene.names), calls: scene.calls });
  console.log(`${id} ${pass ? "符合预期" : "与预期不同"}：${scene.tidy(actual)}`);
}

async function makeDirectory(scene, name) {
  const directory = path.join(scene.dir, name);
  await mkdir(directory);
  return directory;
}

/** 登记一个子仓目录的 Workspace，要求 workspaceKind 为 worktree */
async function createWorktreeWorkspace(scene) {
  const desk = path.join(root, "pool/work2");
  const frontend = path.join(desk, "frontend");
  const created = await scene.create("A", { path: frontend });
  const kindOf = async (workspaceId) => (await scene.list()).find((entry) => entry.id === workspaceId)?.workspaceKind;
  if ((await kindOf(created)) === "worktree") return { repo: "frontend", directory: frontend, id: created };

  // frontend 已有手动登记的 Workspace，会干扰 open 的结果，所以换一个没有登记过的子仓让 Paseo 自动登记
  scene.names.clear();
  const directory = path.join(desk, "backend");
  const args = ["--home", requireEnv("PASEO_HOME"), "terminal", "create", "--cwd", directory, "--json"];
  const { workspaceId } = await scene.record("paseo terminal create", { args }, async () =>
    JSON.parse((await run(requireEnv("PASEO_BIN"), args)).stdout),
  );
  scene.names.set(workspaceId, "A");
  const kind = await kindOf(workspaceId);
  if (kind !== "worktree") throw new Error(`子仓目录的 workspaceKind 为 ${kind}，不是 worktree`);
  return { repo: "backend", directory, id: workspaceId };
}

await scenario("O1", "归档后子仓目录与 worktree 登记都在；两次 open 都返回 A，该目录只有一个 Workspace", async (scene) => {
  const { repo, directory, id } = await createWorktreeWorkspace(scene);
  const recorded = (await scene.list()).find((entry) => entry.id === id).workspaceDirectory;
  await scene.archive(id);
  const directoryExists = existsSync(directory);
  const { stdout } = await run("git", ["-C", path.join(root, "pool/work1", repo), "worktree", "list", "--porcelain"]);
  const registered = stdout.split("\n").includes(`worktree ${directory}`);
  const first = await scene.open(recorded);
  const second = await scene.open(recorded);
  const active = await scene.activeAt(recorded);
  return {
    actual: `归档后目录${directoryExists ? "仍在" : "已不在"}，worktree 登记${registered ? "仍在" : "已不在"}；两次 open(${recorded}) 返回 ${first.text}、${second.text}；该目录的 Workspace：${active}`,
    pass: directoryExists && registered && first.id === id && second.id === id && active === "A",
    facts: { directory, workspaceId: id, directoryExistsAfterArchive: directoryExists, worktreeRegisteredAfterArchive: registered, worktreeList: stdout, openedIds: [first.id, second.id] },
  };
});

await scenario("O2", "A、B 都已归档时，两次 open 都返回最早创建的 A，B 仍为归档", async (scene) => {
  const directory = await makeDirectory(scene, "d2");
  const a = await scene.create("A", { path: directory });
  await sleep(50);
  const b = await scene.create("B", { path: directory });
  await scene.archive(a);
  await scene.archive(b);
  const first = await scene.open(directory);
  const second = await scene.open(directory);
  const active = await scene.activeAt(directory);
  return {
    actual: `两次 open 返回 ${first.text}、${second.text}；未归档的 Workspace：${active}`,
    pass: first.id === a && second.id === a && active === "A",
  };
});

await scenario("O3", "A 已归档、B 活动时，open 返回 B，A 仍为归档", async (scene) => {
  const directory = await makeDirectory(scene, "d3");
  const a = await scene.create("A", { path: directory });
  await sleep(50);
  const b = await scene.create("B", { path: directory });
  await scene.archive(a);
  const opened = await scene.open(directory);
  const active = await scene.activeAt(directory);
  return {
    actual: `open 返回 ${opened.text}；未归档的 Workspace：${active}`,
    pass: opened.id === b && active === "B",
  };
});

await scenario("O4", "目录只有后台 Workspace A 且已归档时，open 新建一个，不返回 A", async (scene) => {
  const directory = await makeDirectory(scene, "d4");
  const a = await scene.create("A", { path: directory, background: true });
  await scene.archive(a);
  const opened = await scene.open(directory);
  const active = await scene.activeAt(directory);
  return {
    actual: `open 返回 ${opened.text}；未归档的 Workspace：${active}`,
    pass: opened.id !== null && opened.id !== a,
  };
});

await scenario("O5", "目录经 symlink 登记，归档后用 workspaceDirectory 原文 open 返回 A", async (scene) => {
  const real = await makeDirectory(scene, "real5");
  const link = path.join(scene.dir, "link5");
  await symlink(real, link);
  const a = await scene.create("A", { path: link });
  const recorded = (await scene.list()).find((entry) => entry.id === a).workspaceDirectory;
  const other = recorded === link ? real : link;
  await scene.archive(a);
  const refreshed = await scene.refresh(a);
  const original = await scene.open(recorded);
  if (original.id) await scene.archive(original.id);
  const alternative = await scene.open(other);
  const lost = !refreshed.found && alternative.id !== a;
  return {
    actual: `经 link5 登记，workspaceDirectory 为 ${recorded}；归档后 refresh(A) 返回 ${refreshed.text}；open(${recorded}) 返回 ${original.text}；再次归档后 open(${other}) 返回 ${alternative.text}`,
    pass: original.id === a,
    ...(lost
      ? {
          note: "open 只按字符串比较路径，且归档后无法用 refresh 取得原文：总目录经 symlink 注册、又复用了以真实路径登记的 Workspace 时，用户自行归档后 open(书桌目录) 会新建，取不回同一 ID（影响 TASK-010）",
        }
      : {}),
    facts: { recorded, other, refreshed, original, alternative },
  };
});

await scenario("O6", "A 归档且项目也被移除后，open 不报错，返回新 ID", async (scene) => {
  const directory = await makeDirectory(scene, "d6");
  const a = await scene.create("A", { path: directory });
  const { projectId } = (await scene.list()).find((entry) => entry.id === a);
  await scene.archive(a);
  await scene.record("removeProject", { projectId, force: true }, () => client.removeProject(projectId, { force: true }));
  const opened = await scene.open(directory);
  return { actual: `open 返回 ${opened.text}`, pass: opened.id !== null && opened.id !== a };
});

await scenario("O7", "两个并发的 open 都返回 A，该目录只有一个 Workspace", async (scene) => {
  const directory = await makeDirectory(scene, "d7");
  const a = await scene.create("A", { path: directory });
  await scene.archive(a);
  const [first, second] = await Promise.all([scene.open(directory), scene.open(directory)]);
  const active = await scene.activeAt(directory);
  return {
    actual: `并发 open 返回 ${first.text}、${second.text}；该目录的 Workspace：${active}`,
    pass: first.id === a && second.id === a && active === "A",
  };
});

await scenario("O8", "目录已从磁盘删除时，open 报错或新建都可以", async (scene) => {
  const directory = await makeDirectory(scene, "d8");
  const a = await scene.create("A", { path: directory });
  await scene.archive(a);
  await rmdir(directory);
  const opened = await scene.open(directory);
  return {
    actual: `open 返回 ${opened.text}`,
    pass: opened.id !== a,
    note: "调用方一律先判断目录存在，不依赖此结果",
  };
});

const { version } = client.getLastServerInfoMessage();
await client.close();
const output = (value) => `${JSON.stringify(value, null, 2)}\n`;
await writeFile(path.join(evidenceDir, "workspaces-open.json"), output({ version, results: evidence }));
await writeFile(fileURLToPath(new URL("open-behavior.json", import.meta.url)), output({ version, results }));

const passed = results.find((result) => result.id === "O1").pass;
process.exitCode = scriptFailed ? 1 : passed ? 0 : 3;
