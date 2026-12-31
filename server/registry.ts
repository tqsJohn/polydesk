// 唯一的业务数据来源。文件不可读时只报告原因，不覆盖、不重建、不改名（规格第 3.4 节）。
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { deskStateSchema, knowledgeEngineSchema } from "../shared/rpc";
import { createKeyedQueue } from "./locks";
import type { Checked, Registry, RegistryFile } from "./types";

export const DEFAULT_SYNC_FILES: readonly string[] = ["AGENTS.md", "paseo.json"];
export const DEFAULT_CACHE_DIR_NAMES: readonly string[] = [
  "node_modules", "target", "build", "dist", ".gradle", ".next", ".nuxt", ".venv", "__pycache__", ".pytest_cache", ".turbo", ".cache",
];

export class RegistryUnavailableError extends Error {
  constructor(filePath: string, reason: string) {
    super(`插件数据文件无法读取（${filePath}）：${reason}`);
    this.name = "RegistryUnavailableError";
  }
}

const SCHEMA_VERSION = 1;
const QUEUE_KEY = "registry";

// 全部用 looseObject：以后的版本会新增可选字段，当前版本读写时须原样保留
const deskSchema = z.looseObject({
  index: z.number().int(),
  name: z.string(),
  state: deskStateSchema,
  paseoWorkspaceId: z.string().optional(),
  paseoProjectId: z.string().optional(),
  startTask: z
    .looseObject({ branch: z.string(), starts: z.array(z.looseObject({ repo: z.string(), sha: z.string() })) })
    .optional(),
  viewing: z.string().optional(),
  archivedDirs: z.array(z.string()).optional(),
});
// `tasks` 键属于 1.7.0 及以前版本的任务功能，用户的数据文件中可能还有：当作未知字段原样读写，不核对其中的内容，也不得重新使用这个名称。
const poolSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  rootDir: z.string(),
  mainDeskName: z.string(),
  deskPrefix: z.string(),
  repos: z.array(z.looseObject({ name: z.string(), defaultRef: z.string() })),
  syncFiles: z.array(z.string()),
  copyIgnoredFiles: z.array(z.string()),
  cacheDirNames: z.array(z.string()),
  knowledgeEngine: knowledgeEngineSchema.optional(),
  knowledgeSources: z.array(z.looseObject({ name: z.string(), path: z.string() })).optional(),
  desks: z.array(deskSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const registrySchema: z.ZodType<RegistryFile> = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  registryId: z.string().min(1),
  pools: z.array(poolSchema),
});

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? String(error);

function checkFile(raw: unknown): Checked<RegistryFile> {
  const version = (raw as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (typeof version === "number" && version > SCHEMA_VERSION) {
    return { ok: false, message: `schemaVersion 为 ${version}，高于当前支持的 ${SCHEMA_VERSION}，请升级插件` };
  }
  const parsed = registrySchema.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issue = parsed.error.issues[0];
  return { ok: false, message: `不符合 schema：${issue.path.join(".") || "（根）"} ${issue.message}` };
}

async function readRegistry(filePath: string, newRegistryId: () => string): Promise<Checked<RegistryFile>> {
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return { ok: false, message: `无法读取：${errorCode(error)}` };
    // 悬空的 symlink 也报 ENOENT，多半是数据所在的磁盘没有挂载，当成空数据会在写入时换掉这个链接
    const dangling = await lstat(filePath).then(() => true, () => false);
    if (dangling) return { ok: false, message: "无法读取：ENOENT（悬空的 symlink）" };
    return { ok: true, value: { schemaVersion: SCHEMA_VERSION, registryId: newRegistryId(), pools: [] } };
  }
  let raw: unknown;
  try {
    // fatal：默认的解码会把不是 UTF-8 的字节换成 U+FFFD，下次写入就改坏了原内容
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    return { ok: false, message: `内容不是合法 JSON：${(error as Error).message}` };
  }
  return checkFile(raw);
}

async function writeAtomic(filePath: string, text: string): Promise<void> {
  const temporary = `${filePath}.tmp`;
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    const handle = await open(temporary, "w", 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, filePath);
  } catch (error) {
    // 清理失败不能盖过写入失败的原因；留下的 .tmp 下次写入时会被覆盖
    await rm(temporary, { force: true }).catch((cleanup: unknown) => console.warn(`无法删除 ${temporary}：${errorCode(cleanup)}`));
    throw error;
  }
}

/** updatedAt 由这里统一维护，调用方不用自己改。 */
function touchChangedPools(before: RegistryFile, draft: RegistryFile, updatedAt: string): void {
  const previous = new Map(before.pools.map((pool) => [pool.id, JSON.stringify(pool)]));
  for (const pool of draft.pools) {
    if (previous.get(pool.id) !== JSON.stringify(pool)) pool.updatedAt = updatedAt;
  }
}

export function createRegistry(options: { filePath: string; now?: () => Date; newRegistryId?: () => string }): Registry {
  const { filePath, now = () => new Date(), newRegistryId = randomUUID } = options;
  const queue = createKeyedQueue();
  let state: Checked<RegistryFile> | null = null;

  const loaded = (): Checked<RegistryFile> => {
    if (!state) throw new Error("registry 尚未加载");
    return state;
  };

  return {
    async load() {
      state = await readRegistry(filePath, newRegistryId);
    },
    error() {
      const current = loaded();
      return current.ok ? null : { path: filePath, message: current.message };
    },
    read() {
      const current = loaded();
      return current.ok ? structuredClone(current.value) : { schemaVersion: SCHEMA_VERSION, registryId: "", pools: [] };
    },
    async mutate(fn) {
      loaded();
      return queue.run(QUEUE_KEY, async () => {
        const current = loaded();
        if (!current.ok) throw new RegistryUnavailableError(filePath, current.message);
        const draft = structuredClone(current.value);
        const result = fn(draft);
        if (result instanceof Promise) throw new Error("registry.mutate 的回调必须同步执行，不能返回 Promise");
        touchChangedPools(current.value, draft, now().toISOString());
        // 校验并保留的是即将落盘的文本，内存副本因此总与重新加载的结果相同
        const text = `${JSON.stringify(draft, null, 2)}\n`;
        const next = checkFile(JSON.parse(text));
        if (!next.ok) throw new Error(`插件数据未保存，修改后的内容${next.message}`);
        await writeAtomic(filePath, text);
        state = next;
        return result;
      });
    },
  };
}
