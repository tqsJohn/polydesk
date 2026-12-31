// 插件调用 Paseo API 的唯一位置：分页、后台项、路径规则、超时与报错只在这里处理。
import { comparePath } from "./paths";
import type { Checked, DeskActivity, PaseoApi, PathRelation } from "./types";

type AgentInfo = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
type TerminalInfo = Awaited<ReturnType<PaseoApi["terminals"]["list"]>>["entries"][number];
type WorkspaceInfo = Awaited<ReturnType<typeof listWorkspaces>>[number];
interface Page<T> { entries: T[]; pageInfo: { nextCursor: string | null } }

const QUERY_TIMEOUT_MS = 8_000;
const PAGE_LIMIT = 200;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 只用于查询。改动类调用不得自行超时：daemon 仍会把操作做完，插件却以为没有生效，或拿不到新 Workspace 的 ID。 */
async function query<T>(label: "Agent" | "工作区" | "终端" | "项目", load: (expired: AbortSignal) => Promise<T>): Promise<T> {
  const expired = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`超过 ${QUERY_TIMEOUT_MS / 1000} 秒没有返回`);
      reject(error);
      expired.abort(error);
    }, QUERY_TIMEOUT_MS);
  });
  try {
    return await Promise.race([load(expired.signal), timeout]);
  } catch (error) {
    throw new Error(`查询 Paseo 失败（${label}）：${messageOf(error)}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

async function collectPages<T>(
  expired: AbortSignal,
  fetchPage: (page: { limit: number; cursor?: string }) => Promise<Page<T>>,
): Promise<T[]> {
  const entries: T[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page: Page<T> = await fetchPage({ limit: PAGE_LIMIT, ...(cursor === null ? {} : { cursor }) });
    entries.push(...page.entries);
    const next = page.pageInfo.nextCursor;
    if (next === null) return entries;
    if (next === cursor) throw new Error("下一页的 cursor 与上一页相同");
    expired.throwIfAborted();
    cursor = next;
  }
}

// 两个分页查询都指定不随活动变化的排序。默认按最近活动倒序：取两页之间开始活动的项会移到已经取过的前一页，从而漏掉
function listAgents(paseo: PaseoApi): Promise<AgentInfo[]> {
  return query("Agent", async (expired) => {
    const entries = await collectPages(expired, (page) =>
      paseo.agents.list({ includeBackground: true, sort: [{ key: "created_at", direction: "asc" }], page }),
    );
    return entries.map(({ agent }) => agent);
  });
}

/** 列出全部未归档的 Workspace，含后台的。查询失败或缺少目录信息时抛错。 */
export async function listWorkspaces(paseo: PaseoApi): Promise<
  Array<{ id: string; projectId: string | null; workspaceDirectory: string; background: boolean; scripts: Array<{ scriptName: string; lifecycle: string }> }>
> {
  const entries = await query("工作区", (expired) =>
    collectPages(expired, (page) =>
      paseo.workspaces.list({ includeBackground: true, sort: [{ key: "project_id", direction: "asc" }], page }),
    ),
  );
  return entries.map(({ id, projectId, workspaceDirectory, background, scripts }) => {
    // 目录缺失时 SDK 给出空字符串，当作路径解析会得到插件进程的当前目录
    if (!workspaceDirectory) throw new Error(`Paseo 工作区 ${id} 没有目录信息`);
    return {
      id,
      projectId,
      workspaceDirectory,
      background: background ?? false,
      scripts: (scripts ?? []).map(({ scriptName, lifecycle }) => ({ scriptName, lifecycle })),
    };
  });
}

/** 不带条件：子仓目录中打开的终端属于另一个 Workspace，按 Workspace 或目录过滤会漏掉。 */
async function listTerminals(paseo: PaseoApi): Promise<TerminalInfo[]> {
  return (await query("终端", () => paseo.terminals.list())).entries;
}

async function relationTo(deskPath: string, owner: string, directory: string): Promise<PathRelation> {
  const relation = await comparePath(deskPath, directory);
  if (!relation.ok) throw new Error(`无法解析${owner}的目录：${relation.message}`);
  return relation.value;
}

async function filterAsync<T>(items: readonly T[], test: (item: T) => Promise<boolean>): Promise<T[]> {
  const kept = await Promise.all(items.map(test));
  return items.filter((_, index) => kept[index]);
}

// 空闲但有后台任务的 Agent 不算活动（用户决定，见 K-07）
const isActive = (agent: AgentInfo): boolean =>
  agent.status === "running" || agent.status === "initializing" || agent.pendingPermissions.length > 0;

async function collectActivity(paseo: PaseoApi, deskPath: string): Promise<DeskActivity> {
  const [agents, workspaces, terminals] = await Promise.all([listAgents(paseo), listWorkspaces(paseo), listTerminals(paseo)]);

  const relations = await Promise.all(
    workspaces.map(({ id, workspaceDirectory }) => relationTo(deskPath, ` Workspace ${id} `, workspaceDirectory)),
  );
  const matched = workspaces.flatMap((workspace: WorkspaceInfo, index) => {
    const relation = relations[index];
    return relation === "outside" ? [] : [{ ...workspace, relation }];
  });
  const matchedIds = new Set(matched.map(({ id }) => id));

  // 只解析活动 Agent 的目录：历史 Agent 的目录解析不了，不应让书桌一直无法操作
  const activeAgents = await filterAsync(agents.filter(isActive), async ({ id, cwd, workspaceId }) => {
    const relation = await relationTo(deskPath, ` Agent ${id} `, cwd);
    return relation !== "outside" || (workspaceId !== undefined && matchedIds.has(workspaceId));
  });
  const deskTerminals = await filterAsync(
    terminals,
    async ({ name, cwd }) => (await relationTo(deskPath, `终端 ${name} `, cwd)) !== "outside",
  );

  return {
    activeAgents: activeAgents.map(({ id, title, cwd }) => ({ agentId: id, title, cwd })),
    terminals: deskTerminals.map(({ id, name, cwd }) => ({ id, name, cwd })),
    services: matched.flatMap(({ id, workspaceDirectory, scripts }) =>
      scripts
        .filter(({ lifecycle }) => lifecycle === "running")
        .map(({ scriptName }) => ({ scriptName, workspaceId: id, directory: workspaceDirectory })),
    ),
    workspaces: matched.map(({ id, workspaceDirectory, relation, background }) => ({
      workspaceId: id,
      directory: workspaceDirectory,
      relation,
      background,
    })),
  };
}

/** 属于该书桌的 Agent、终端、服务与 Workspace。任一查询失败或路径无法解析即 ok: false，不得当作没有活动。 */
export async function readDeskActivity(paseo: PaseoApi, deskPath: string): Promise<Checked<DeskActivity>> {
  try {
    return { ok: true, value: await collectActivity(paseo, deskPath) };
  } catch (error) {
    return { ok: false, message: messageOf(error) };
  }
}

/** 归档没有成功时不抛错；uncertain 为 true 表示归档可能已经生效。 */
export async function archiveWorkspace(
  paseo: PaseoApi,
  workspaceId: string,
): Promise<{ workspaceId: string; archivedAt: string | null; message?: string; uncertain?: true }> {
  try {
    const { archivedAt, error, warnings = [] } = await paseo.workspaces.archive(workspaceId, {});
    if (archivedAt !== null) return { workspaceId, archivedAt };
    // 带 warnings 的是归档之前被拦截，没有任何改动；只有 error 的是归档途中出错，可能已经改动了一部分
    if (warnings.length > 0) return { workspaceId, archivedAt, message: warnings.map(({ message }) => message).join("；") };
    return error ? { workspaceId, archivedAt, message: error, uncertain: true } : { workspaceId, archivedAt };
  } catch (error) {
    return { workspaceId, archivedAt: null, message: messageOf(error), uncertain: true };
  }
}

type OpenedWorkspace = { workspaceId: string; projectId: string | null };

async function openedFrom(request: () => Promise<{ id: string; projectId: string | null }>): Promise<Checked<OpenedWorkspace>> {
  try {
    const { id, projectId } = await request();
    return id ? { ok: true, value: { workspaceId: id, projectId } } : { ok: false, message: "Paseo 未返回工作区 ID" };
  } catch (error) {
    return { ok: false, message: messageOf(error) };
  }
}

/** 恢复或打开目录的 Workspace，返回的 ID 可能与登记的不同；只由 reopenDirectory 调用，由它更新登记。 */
export function openWorkspace(paseo: PaseoApi, directory: string): Promise<Checked<OpenedWorkspace>> {
  return openedFrom(() => paseo.workspaces.open(directory));
}

/** 对同一目录会重复登记，只用于没有活动 Workspace 的书桌。不带 projectId 时 Paseo 会为该目录另建一个项目，侧栏多出一组。 */
export function createWorkspace(paseo: PaseoApi, directory: string, projectId: string): Promise<Checked<OpenedWorkspace>> {
  return openedFrom(() => paseo.workspaces.create({ source: { kind: "directory", path: directory, projectId } }));
}

/** 项目被用户移除后不在其中。 */
export async function hasProject(paseo: PaseoApi, projectId: string): Promise<Checked<boolean>> {
  try {
    const { projects } = await query("项目", () => paseo.projects.list());
    return { ok: true, value: projects.some((project) => project.projectId === projectId) };
  } catch (error) {
    return { ok: false, message: messageOf(error) };
  }
}

/** 以该目录为根的 Paseo 项目，没有时新建。 */
export async function ensureProject(paseo: PaseoApi, rootDir: string): Promise<Checked<string>> {
  try {
    const { projects } = await query("项目", () => paseo.projects.list());
    for (const { projectId, projectRootPath } of projects) {
      const relation = await comparePath(rootDir, projectRootPath);
      if (relation.ok && relation.value === "equal") return { ok: true, value: projectId };
    }
    // SDK 不能直接建项目，只能登记根目录，由 Paseo 一并建出项目。后台 Workspace 不在侧栏与归档列表中显示
    const { id, projectId } = await paseo.workspaces.create({ source: { kind: "directory", path: rootDir }, background: true });
    if (!projectId) return { ok: false, message: "Paseo 未返回项目 ID" };
    // 没有归档成功也不影响使用：项目已经建好，留下的后台 Workspace 不属于任何书桌
    await archiveWorkspace(paseo, id);
    return { ok: true, value: projectId };
  } catch (error) {
    return { ok: false, message: messageOf(error) };
  }
}
