import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRegistry, RegistryUnavailableError } from "./registry";
import type { PoolConfig, RegistryFile } from "./types";

let root: string;
let filePath: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-registry-")));
  filePath = path.join(root, "data", "registry.json");
});
afterEach(() => rm(root, { recursive: true, force: true }));

const NOW = "2026-12-24T09:00:00.000Z";
const OLD = "2026-01-01T00:00:00.000Z";

function pool(id: string): PoolConfig {
  return {
    id, name: "配置", rootDir: "/srv/pool", mainDeskName: "work1", deskPrefix: "work",
    repos: [{ name: "frontend", defaultRef: "refs/remotes/origin/main" }],
    syncFiles: ["AGENTS.md"], copyIgnoredFiles: [], cacheDirNames: ["node_modules"],
    desks: [{ index: 1, name: "work1", state: "ready" }],
    createdAt: OLD, updatedAt: OLD,
  };
}
const registryFile = (...pools: PoolConfig[]): RegistryFile => ({ schemaVersion: 1, registryId: "registry-a", pools });

async function writeRaw(content: string | Buffer): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
}
const readSaved = async (): Promise<RegistryFile> => JSON.parse(await readFile(filePath, "utf8")) as RegistryFile;
const sha256 = async (file: string): Promise<string> => createHash("sha256").update(await readFile(file)).digest("hex");

async function load() {
  const registry = createRegistry({ filePath, now: () => new Date(NOW), newRegistryId: () => "registry-new" });
  await registry.load();
  return registry;
}

describe("createRegistry：不可读时不覆盖", () => {
  it("T491 文件不存在时视为空数据，load 之后仍不存在文件", async () => {
    const registry = await load();
    expect(registry.error()).toBeNull();
    expect(registry.read()).toEqual({ schemaVersion: 1, registryId: "registry-new", pools: [] });
    expect(await readdir(root)).toEqual([]);
  });

  /** 断言写入被拒绝、原因正确、目录中只有原文件且内容不变。 */
  async function expectUntouched(message: string, evidence = filePath): Promise<void> {
    const before = await sha256(evidence);
    const registry = await load();
    expect(registry.error()).toEqual({ path: filePath, message: expect.stringContaining(message) });
    expect(registry.read()).toEqual({ schemaVersion: 1, registryId: "", pools: [] });
    let called = false;
    const attempt = registry.mutate(() => {
      called = true;
    });
    await expect(attempt).rejects.toBeInstanceOf(RegistryUnavailableError);
    await expect(attempt).rejects.toThrow(filePath);
    await expect(attempt).rejects.toThrow(message);
    expect(called).toBe(false);
    expect(await sha256(evidence)).toBe(before);
    expect(await readdir(path.dirname(filePath))).toEqual(["registry.json"]);
  }

  it("T491 不是合法 JSON 时拒绝写入，原文件不变", async () => {
    await writeRaw('{ "schemaVersion": 1, "pools": [');
    await expectUntouched("内容不是合法 JSON：");
  });

  it("T491 不是 UTF-8 时拒绝写入，原文件不变", async () => {
    const [head, tail] = JSON.stringify(registryFile(pool("pool-1"))).split("配置");
    await writeRaw(Buffer.concat([Buffer.from(head), Buffer.from([0xc5, 0xe4, 0xd6, 0xc3]), Buffer.from(tail)])); // 「配置」的 GBK 编码
    await expectUntouched("内容不是合法 JSON：");
  });

  it("T491 不符合 schema 时拒绝写入，原文件不变，原因含首个问题的路径", async () => {
    await writeRaw(JSON.stringify({ ...registryFile(), pools: [{ ...pool("pool-1"), rootDir: 1 }] }));
    await expectUntouched("不符合 schema：pools.0.rootDir ");
  });

  it("T491 schemaVersion 为 2 时拒绝写入，原文件不变", async () => {
    await writeRaw(JSON.stringify({ ...registryFile(), schemaVersion: 2 }));
    await expectUntouched("schemaVersion 为 2，高于当前支持的 1，请升级插件");
  });

  it("T491 没有读取权限时拒绝写入，原文件不变", async () => {
    if (process.getuid?.() === 0) {
      // root 不受权限位限制，改用同样读不了的目录
      await mkdir(filePath, { recursive: true });
      await writeFile(path.join(filePath, "content"), "用户数据");
      await expectUntouched("无法读取：EISDIR", path.join(filePath, "content"));
      return;
    }
    await writeRaw(JSON.stringify(registryFile(pool("pool-1"))));
    const before = await sha256(filePath);
    await chmod(filePath, 0o000);
    const registry = await load();
    expect(registry.error()).toEqual({ path: filePath, message: "无法读取：EACCES" });
    await expect(registry.mutate(() => undefined)).rejects.toBeInstanceOf(RegistryUnavailableError);
    expect((await stat(filePath)).mode & 0o777).toBe(0o000);
    await chmod(filePath, 0o600);
    expect(await sha256(filePath)).toBe(before);
    expect(await readdir(path.dirname(filePath))).toEqual(["registry.json"]);
  });

  it("T491 悬空的 symlink 不算文件不存在，拒绝写入，链接保留", async () => {
    await mkdir(path.dirname(filePath), { recursive: true });
    await symlink(path.join(root, "unmounted", "registry.json"), filePath);
    const registry = await load();
    expect(registry.error()?.message).toBe("无法读取：ENOENT（悬空的 symlink）");
    await expect(registry.mutate(() => undefined)).rejects.toBeInstanceOf(RegistryUnavailableError);
    expect(await readdir(path.dirname(filePath), { withFileTypes: true })).toEqual([
      expect.objectContaining({ name: "registry.json" }),
    ]);
    await expect(readFile(filePath)).rejects.toThrow("ENOENT");
  });
});

describe("createRegistry：写入", () => {
  it("T491 各层的未知字段在 mutate 之后仍在", async () => {
    const extended = {
      ...registryFile(),
      future: { a: 1 },
      pools: [{
        ...pool("pool-1"),
        tasks: [{ id: "t1" }],
        repos: [{ name: "frontend", defaultRef: "refs/heads/main", alias: "fe" }],
        desks: [{
          index: 2, name: "work2", state: "ready", color: "blue",
          startTask: { branch: "b", note: "n", starts: [{ repo: "frontend", sha: "abc", extra: true }] },
        }],
      }],
    };
    await writeRaw(JSON.stringify(extended));
    const registry = await load();
    await registry.mutate((draft) => void (draft.pools[0].name = "新名称"));
    expect(await readSaved()).toEqual({ ...extended, pools: [{ ...extended.pools[0], name: "新名称", updatedAt: NOW }] });
  });

  it("没有任务与知识设置的旧文件可读，写回后不增加字段", async () => {
    await writeRaw(JSON.stringify(registryFile(pool("pool-1"))));
    const registry = await load();
    expect(registry.error()).toBeNull();
    await registry.mutate((draft) => void (draft.pools[0].name = "新名称"));
    expect(await readSaved()).toEqual(registryFile({ ...pool("pool-1"), name: "新名称", updatedAt: NOW }));
    expect((await readSaved()).pools[0]).not.toHaveProperty("tasks");
  });

  it("旧版的任务与知识设置写回后仍在，其中的未知字段也保留", async () => {
    const source = { kind: "maestro-issue", workspace: "/srv/pool/work1", issueId: "ISS-1", extra: 1 };
    const task = {
      id: "T-01", title: "登录", status: "in_progress", assignedDesk: "work1", branch: "feat/a", repos: ["frontend"], notes: "备注",
      source, followUpTodos: ["后续"], updatedAt: OLD, repoMergeStates: [{ repo: "frontend", state: "merged" }],
    };
    const extended = {
      ...registryFile(),
      pools: [{ ...pool("pool-1"), knowledgeEngine: "maestro", knowledgeSources: [{ name: "old", path: "/srv/old", note: "n" }], tasks: [task] }],
    };
    await writeRaw(JSON.stringify(extended));
    const registry = await load();
    expect(registry.error()).toBeNull();
    await registry.mutate((draft) => {
      const [saved] = (draft.pools[0] as unknown as { tasks: Array<{ title: string }> }).tasks;
      saved.title = "登录页";
    });
    expect(await readSaved()).toEqual({ ...extended, pools: [{ ...extended.pools[0], tasks: [{ ...task, title: "登录页" }], updatedAt: NOW }] });
  });

  it.each<[string, unknown]>([
    ["任务状态", [{ id: "T-01", status: "paused" }]],
    ["任务的仓库", [{ id: "T-01", repos: "frontend" }]],
    ["整个 tasks", "不是数组"],
  ])("旧版的%s不合法时不影响读取，写回后逐字段不变", async (_title, tasks) => {
    const extended = { ...registryFile(), pools: [{ ...pool("pool-1"), tasks }] };
    await writeRaw(JSON.stringify(extended));
    const registry = await load();
    expect(registry.error()).toBeNull();
    await registry.mutate((draft) => void (draft.pools[0].name = "新名称"));
    expect(await readSaved()).toEqual({ ...extended, pools: [{ ...extended.pools[0], name: "新名称", updatedAt: NOW }] });
  });

  it("知识引擎不合法时整个文件不可读，原因含路径", async () => {
    await writeRaw(JSON.stringify({ ...registryFile(), pools: [{ ...pool("pool-1"), knowledgeEngine: "other" }] }));
    expect((await load()).error()?.message).toContain("不符合 schema：pools.0.knowledgeEngine ");
  });

  it.each([
    ["合法", [{ name: "old", path: "/srv/old" }]],
    ["不合法", "不是数组"],
  ])("旧版的 maestro 设置能读取，知识来源%s时都原样保留，写回后逐字段不变", async (_title, knowledgeSources) => {
    const extended = { ...registryFile(), pools: [{ ...pool("pool-1"), knowledgeEngine: "maestro", knowledgeSources }] };
    await writeRaw(JSON.stringify(extended));
    const registry = await load();
    expect(registry.error()).toBeNull();
    await registry.mutate((draft) => void (draft.pools[0].name = "新名称"));
    expect(await readSaved()).toEqual({ ...extended, pools: [{ ...extended.pools[0], name: "新名称", updatedAt: NOW }] });
  });

  it("T491 并发 20 次 mutate 全部生效", async () => {
    const registry = await load();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        registry.mutate((draft) => {
          draft.pools.push(pool(`pool-${index}`));
          return draft.pools.length;
        }),
      ),
    );
    expect(results).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    expect((await readSaved()).pools.map(({ id }) => id)).toEqual(Array.from({ length: 20 }, (_, index) => `pool-${index}`));
    expect(await readdir(path.dirname(filePath))).toEqual(["registry.json"]);
  });

  it("T491 rename 失败时内存不变，不留下 .tmp，之后可以再次写入", async () => {
    await writeRaw(JSON.stringify(registryFile(pool("pool-1"))));
    const registry = await load();
    const before = registry.read();
    await rm(filePath);
    await mkdir(filePath);
    await expect(registry.mutate((draft) => void draft.pools.push(pool("pool-2")))).rejects.toThrow("rename");
    expect(registry.read()).toEqual(before);
    expect(registry.error()).toBeNull();
    expect(await readdir(path.dirname(filePath))).toEqual(["registry.json"]);
    await rm(filePath, { recursive: true });
    await registry.mutate((draft) => void draft.pools.push(pool("pool-3")));
    expect((await readSaved()).pools.map(({ id }) => id)).toEqual(["pool-1", "pool-3"]);
  });

  it("回调抛错、返回 Promise 或改出不合法的内容时，内存与文件都不变", async () => {
    await writeRaw(JSON.stringify(registryFile(pool("pool-1"))));
    const registry = await load();
    const before = { memory: registry.read(), sha: await sha256(filePath) };
    await expect(
      registry.mutate((draft) => {
        draft.pools = [];
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(registry.mutate(async (draft) => void (draft.pools = []))).rejects.toThrow("必须同步");
    await expect(registry.mutate((draft) => void (draft.pools[0].desks[0].index = Number.NaN))).rejects.toThrow(
      "不符合 schema：pools.0.desks.0.index",
    );
    expect(registry.read()).toEqual(before.memory);
    expect(await sha256(filePath)).toBe(before.sha);
    expect(await readdir(path.dirname(filePath))).toEqual(["registry.json"]);
  });

  it("没有改动也写一次文件，registryId 由此落盘；重新加载得到相同内容", async () => {
    const registry = await load();
    await registry.mutate(() => undefined);
    expect(await readSaved()).toEqual({ schemaVersion: 1, registryId: "registry-new", pools: [] });
    const reloaded = createRegistry({ filePath, newRegistryId: () => "不应使用" });
    await reloaded.load();
    expect(reloaded.read()).toEqual(registry.read());
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(filePath))).mode & 0o777).toBe(0o700);
  });

  it("viewing 可以没有，写入后原样读回，类型不对时不可读", async () => {
    await writeRaw(JSON.stringify(registryFile(pool("pool-1"))));
    const registry = await load();
    expect(registry.read().pools[0].desks[0]).not.toHaveProperty("viewing");
    await registry.mutate((draft) => void (draft.pools[0].desks[0].viewing = "feat/a"));
    expect((await load()).read()).toMatchObject({ schemaVersion: 1, pools: [{ desks: [{ viewing: "feat/a" }] }] });
    const saved = registry.read();
    await writeRaw(JSON.stringify(saved).replace('"viewing":"feat/a"', '"viewing":1'));
    expect((await load()).error()).not.toBeNull();
  });

  it("只更新有改动的池的 updatedAt", async () => {
    await writeRaw(JSON.stringify(registryFile(pool("pool-1"), pool("pool-2"))));
    const registry = await load();
    await registry.mutate((draft) => {
      draft.pools[1].desks[0].paseoWorkspaceId = "ws-1";
      draft.pools.push(pool("pool-3"));
    });
    expect(registry.read().pools.map(({ updatedAt }) => updatedAt)).toEqual([OLD, NOW, NOW]);
  });

  it("read 返回深拷贝，草稿在 mutate 之后再改也不影响内存", async () => {
    const registry = await load();
    const leaked = await registry.mutate((draft) => {
      draft.pools.push(pool("pool-1"));
      return draft;
    });
    leaked.pools[0].name = "改动草稿";
    registry.read().pools[0].name = "改动副本";
    expect(registry.read().pools[0].name).toBe("配置");
  });

  it("load 完成之前 read、error 与 mutate 都抛错", async () => {
    const registry = createRegistry({ filePath });
    expect(() => registry.read()).toThrow("registry 尚未加载");
    expect(() => registry.error()).toThrow("registry 尚未加载");
    await expect(registry.mutate(() => undefined)).rejects.toThrow("registry 尚未加载");
    const loading = registry.load();
    await expect(registry.mutate(() => undefined)).rejects.toThrow("registry 尚未加载");
    await loading;
    expect(registry.read().registryId).toMatch(/^[0-9a-f-]{36}$/);
  });
});
