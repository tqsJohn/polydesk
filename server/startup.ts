// 插件启动时的清理：到期的备份与冗余的 rescue ref；再删除旧版生成的任务文件。不联网，不改 registry，不继续未完成的建桌与拆除。
import { cleanExpiredBackups } from "./backup";
import { guardWrite } from "./desk-ops";
import { cleanLegacyFiles } from "./legacy-files";
import { sweepRescueRefs } from "./ops/rescue";
import type { PoolConfig, ServerDeps } from "./types";

/** 某一步失败只写日志，不影响后面的步骤；没有清理的下次启动再试。 */
async function attempt(title: string, step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (error) {
    console.warn(`[polydesk] ${title}失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

async function cleanRescueRefs(deps: ServerDeps, pool: PoolConfig): Promise<void> {
  if ((await guardWrite(deps, pool)) !== null) return;
  const { failures } = await sweepRescueRefs(deps, pool, { deleteRedundant: true });
  if (failures.length > 0) throw new Error(failures.map(({ repo, message }) => `${repo}：${message}`).join("；"));
}

async function cleanLegacy(deps: ServerDeps, pool: PoolConfig): Promise<void> {
  if ((await guardWrite(deps, pool)) !== null) return;
  const failures = await cleanLegacyFiles(pool);
  if (failures.length > 0) throw new Error(failures.join("；"));
}

export async function runStartupCleanup(deps: ServerDeps): Promise<void> {
  // 读不到 registry 时不知道哪些内容还在使用，备份也不清理
  if (deps.registry.error() !== null) return;
  await attempt("清理到期的备份", () => cleanExpiredBackups(deps.dataDir, deps.now()));
  for (const pool of deps.registry.read().pools) {
    await attempt(`清理项目「${pool.name}」的可恢复的提交`, () => cleanRescueRefs(deps, pool));
  }
  for (const pool of deps.registry.read().pools) {
    await attempt(`清理项目「${pool.name}」的旧版任务文件`, () => cleanLegacy(deps, pool));
  }
}
