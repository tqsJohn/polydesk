// 读取 evolve 中还没有审核的 Wiki 提案。只读条数，提案的查看、审核与写入都在主书桌用 evolve 进行。
// 提案存在执行命令的那个目录的 .evolve/closeout.db 中，没有写明主书桌时就留在书桌或子仓自己的库里，删除书桌之前要让用户知道。
import { stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { lstatOrNull } from "./desk-files";
import { runForEach } from "./desk-ops";
import type { Checked, DeskRecord, PoolConfig, ServerDeps } from "./types";

const DATABASE = path.join(".evolve", "closeout.db");
const LIMIT = 2; // 与 EvolveRunner 的名额一致

const changesSchema = z.array(z.object({ state: z.enum(["pending", "applying", "applied"]) }));
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function parseChanges(text: string): Checked<number> {
  try {
    return { ok: true, value: changesSchema.parse(JSON.parse(text)).filter(({ state }) => state !== "applied").length };
  } catch {
    return { ok: false, message: "evolve kb changes 的输出无法识别，可能是版本不兼容" };
  }
}

/** evolve 对不存在的目录也输出空清单，所以先自己确认；没有提案库的不启动进程，也不会替它建一个。 */
export async function countPending(deps: Pick<ServerDeps, "evolve">, root: string, deadline: number): Promise<Checked<number>> {
  try {
    if (!(await stat(root)).isDirectory()) return { ok: false, message: `不是目录：${root}` };
    if ((await lstatOrNull(path.join(root, DATABASE))) === null) return { ok: true, value: 0 };
  } catch (error) {
    return { ok: false, message: `无法检查 ${root}：${errorText(error)}` };
  }
  const { ok, stdout, message } = await deps.evolve.run(["kb", "changes", "--root", root], { cwd: root, deadline });
  return ok ? parseChanges(stdout) : { ok, message };
}

export interface StrayProposals { strays: Array<{ place: string; pending: number }>; failures: Array<{ place: string; message: string }> }

/** 没有提到主书桌的：各书桌的根目录与子仓，主书桌只看子仓。目录不在的略过。 */
export async function readStrays(deps: Pick<ServerDeps, "evolve">, pool: PoolConfig, desks: readonly DeskRecord[], deadline: number): Promise<StrayProposals> {
  const places = desks.flatMap(({ name }) => [
    ...(name === pool.mainDeskName ? [] : [name]),
    ...pool.repos.map((repo) => `${name}/${repo.name}`),
  ]);
  const found = await runForEach(places, LIMIT, async (place) => {
    const root = path.join(pool.rootDir, place);
    if ((await lstatOrNull(path.join(root, DATABASE)).catch(() => null)) === null) return null;
    return { place, counted: await countPending(deps, root, deadline) };
  });
  const result: StrayProposals = { strays: [], failures: [] };
  for (const item of found) {
    if (item === null) continue;
    const { place, counted } = item;
    if (!counted.ok) result.failures.push({ place, message: counted.message });
    else if (counted.value > 0) result.strays.push({ place, pending: counted.value });
  }
  return result;
}
