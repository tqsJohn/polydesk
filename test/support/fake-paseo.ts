// context.paseo 的内存实现，只含本插件用到的方法。open 的行为以 Paseo 0.22.4 私有 daemon 的实测为准，
// 以下为 test/private-daemon/open-behavior.json 中 actual 的原文（A 先创建、B 后创建，NEW 为新建）：
//   O1：归档后目录仍在，worktree 登记仍在；两次 open(work2/frontend) 返回 A、A；该目录的 Workspace：A
//   O2：两次 open 返回 A、A；未归档的 Workspace：A
//   O3：open 返回 B；未归档的 Workspace：B
//   O4：open 返回 NEW；未归档的 Workspace：NEW
//   O5：经 link5 登记，workspaceDirectory 为 link5；归档后 refresh(A) 返回 null；open(link5) 返回 A；再次归档后 open(real5) 返回 NEW
//   O6：open 返回 NEW
//   O7：并发 open 返回 A、A；该目录的 Workspace：A
//   O8：open 返回 报错「Directory not found: d8」
// 即：忽略后台 Workspace，路径只按字符串比较（与 server/paths.ts 的 comparePath 不同，这是有意为之），
// 先取最早创建的活动项，再取最早创建的已归档项；所属项目已移除或没有匹配时新建；目录不存在时报错。
// 新建时不带 projectId 的，归到以该目录为根的项目，没有则新建；移除项目会归档其中全部 Workspace（2026-12-27 私有 daemon 实测）。
// 与 daemon 的差别：list 不理会排序，按创建顺序返回；create 不检查目录是否存在；
// archive 把待审批的 Agent 与目录内的 Agent 也算作拦截条件。
import { statSync } from "node:fs";
import type { PaseoApi } from "../../server/types";

type Method = "projects.list" | "agents.list" | "workspaces.list" | "terminals.list" | "workspaces.open" | "workspaces.archive" | "workspaces.create";

export interface FakePaseo {
  api: PaseoApi;
  /** 登记一个活动的 Workspace；projectArchived 表示它归档之后所属项目已移除。services 为运行中的服务名。 */
  addWorkspace(directory: string, options?: { background?: boolean; projectArchived?: boolean; services?: string[]; projectId?: string }): string;
  projectOf(workspaceId: string): string;
  /** 与在侧栏移除项目相同：归档其中全部 Workspace，之后不能再归入。 */
  removeProject(projectId: string): void;
  addAgent(
    cwd: string,
    options: { status: "initializing" | "idle" | "running"; pendingPermissions?: number; background?: boolean },
  ): string;
  /** 没有同目录的活动 Workspace 时自动登记一个，与在子目录中打开终端时 Paseo 的行为相同。 */
  addTerminal(cwd: string, name?: string): string;
  archived(workspaceId: string): boolean;
  /** 插件的全部调用，按顺序。 */
  calls: Array<{ method: string; args: unknown[] }>;
  /** 接下来 times 次调用抛出 error。afterEffect 为 true 时先执行完操作再抛，模拟已生效但调用失败。 */
  fail(method: Method, error: Error, times?: number, options?: { afterEffect?: boolean }): void;
  /** 之后归档该 Workspace 都会被拦截。 */
  blockArchive(workspaceId: string): void;
  /** 每页最多返回的条数。 */
  pageSize: number;
}

type AgentsApi = PaseoApi["agents"];
type WorkspacesApi = PaseoApi["workspaces"];
type TerminalsApi = PaseoApi["terminals"];
type ProjectsApi = PaseoApi["projects"];
type AgentEntry = Awaited<ReturnType<AgentsApi["list"]>>["entries"][number];
type WorkspaceEntry = Awaited<ReturnType<WorkspacesApi["list"]>>["entries"][number];
type TerminalEntry = Awaited<ReturnType<TerminalsApi["list"]>>["entries"][number];
type WorkspaceHandle = Awaited<ReturnType<WorkspacesApi["open"]>>;
type ArchiveResult = Awaited<ReturnType<WorkspacesApi["archive"]>>;
interface ListOptions { includeBackground?: boolean; page?: { limit: number; cursor?: string } }

interface Workspace {
  id: string;
  directory: string; // 登记时的原文
  background: boolean;
  projectId: string;
  projectArchived: boolean;
  archivedAt: string | null;
  archiveBlocked: boolean;
  services: Array<{ name: string; running: boolean }>;
}

const CREATED_AT = "2026-01-01T00:00:00.000Z";
const REQUEST_ID = "fake";

/** 只统一分隔符与结尾斜杠，不解析 symlink。 */
const normalize = (directory: string): string => directory.replaceAll("\\", "/").replace(/(?<=.)\/+$/, "");
const sameDirectory = (left: string, right: string): boolean => normalize(left) === normalize(right);
const isWithin = (root: string, target: string): boolean =>
  sameDirectory(root, target) || normalize(target).startsWith(`${normalize(root)}/`);

/** 访问没有实现的成员时抛错，避免插件用了新的 API 而测试仍然通过。 */
function only<T extends object>(name: string, implemented: Partial<T>): T {
  return new Proxy(implemented, {
    get(target, key, receiver) {
      // then 会被 await 读取，symbol 会被断言库读取
      if (key in target || key === "then" || typeof key === "symbol") return Reflect.get(target, key, receiver);
      throw new Error(`fake 未实现 ${name}${key}`);
    },
  }) as T;
}

function rejectOtherOptions(method: Method, options: object, supported: readonly string[]): void {
  const other = Object.keys(options).filter((key) => !supported.includes(key));
  if (other.length > 0) throw new Error(`fake 未实现 ${method} 的参数 ${other.join("、")}`);
}

function toWorkspaceEntry({ id, projectId, directory, background, services }: Workspace): WorkspaceEntry {
  return {
    id,
    workspaceDirectory: directory,
    background,
    projectId,
    projectDisplayName: directory,
    projectRootPath: directory,
    projectKind: "directory",
    workspaceKind: "directory",
    name: directory,
    archivingAt: null,
    status: "done",
    statusEnteredAt: null,
    activityAt: null,
    scripts: services.map(({ name, running }) => ({
      scriptName: name,
      type: "service",
      hostname: "localhost",
      port: null,
      proxyUrl: null,
      lifecycle: running ? "running" : "stopped",
      health: null,
      exitCode: null,
      terminalId: null,
    })),
  };
}

export function createFakePaseo(): FakePaseo {
  // 数组顺序即创建顺序
  const workspaces: Workspace[] = [];
  const projects: Array<{ id: string; rootPath: string }> = [];
  const agents: AgentEntry["agent"][] = [];
  const terminals: TerminalEntry[] = [];
  const faults: Array<{ method: Method; error: Error; remaining: number; afterEffect: boolean }> = [];
  let lastId = 0;
  const nextId = (prefix: string): string => `${prefix}-${++lastId}`;

  const find = (workspaceId: string): Workspace | undefined => workspaces.find(({ id }) => id === workspaceId);
  const mustFind = (workspaceId: string): Workspace => {
    const workspace = find(workspaceId);
    if (!workspace) throw new Error(`fake 中没有 Workspace ${workspaceId}`);
    return workspace;
  };
  /** 该目录的非后台 Workspace，按创建顺序。 */
  const publicAt = (directory: string): Workspace[] =>
    workspaces.filter((workspace) => !workspace.background && sameDirectory(workspace.directory, directory));

  const fake: FakePaseo = {
    api: only<PaseoApi>("", {
      agents: only<AgentsApi>("agents.", {
        list: (async (options: ListOptions = {}) =>
          call("agents.list", [options], () => {
            rejectOtherOptions("agents.list", options, ["includeBackground", "sort", "page"]);
            const visible = agents.filter(({ background }) => options.includeBackground || !background);
            const { entries, ...rest } = paginate(visible, options.page);
            return { ...rest, entries: entries.map((agent): AgentEntry => ({ agent, project: null })) };
          })) as AgentsApi["list"],
      }),
      workspaces: only<WorkspacesApi>("workspaces.", {
        list: (async (options: ListOptions = {}) =>
          call("workspaces.list", [options], () => {
            rejectOtherOptions("workspaces.list", options, ["includeBackground", "sort", "page"]);
            const visible = workspaces.filter(
              ({ archivedAt, background }) => archivedAt === null && (options.includeBackground || !background),
            );
            const { entries, ...rest } = paginate(visible, options.page);
            return { ...rest, entries: entries.map(toWorkspaceEntry) };
          })) as WorkspacesApi["list"],
        open: async (input) => call("workspaces.open", [input], () => open(typeof input === "string" ? input : input.cwd)),
        create: async (options) =>
          call("workspaces.create", [options], () => {
            rejectOtherOptions("workspaces.create", options, ["source", "background"]);
            if (options.source.kind !== "directory") throw new Error(`fake 未实现 source.kind 为 ${options.source.kind} 的 create`);
            return toHandle(mustFind(fake.addWorkspace(options.source.path, { background: options.background, projectId: options.source.projectId })));
          }),
        archive: async (workspace, options) =>
          call("workspaces.archive", [workspace, options], () => archive(typeof workspace === "string" ? workspace : workspace.id)),
      }),
      projects: only<ProjectsApi>("projects.", {
        list: async (options = {}) =>
          call("projects.list", [options], () => {
            rejectOtherOptions("projects.list", options, []);
            return {
              requestId: REQUEST_ID,
              projects: projects.map(({ id, rootPath }) => ({
                projectId: id, projectDisplayName: rootPath, projectRootPath: rootPath, projectKind: "non_git" as const,
              })),
            };
          }),
      }),
      terminals: only<TerminalsApi>("terminals.", {
        list: async (options = {}) =>
          call("terminals.list", [options], () => {
            rejectOtherOptions("terminals.list", options, []);
            return { requestId: REQUEST_ID, entries: terminals.map((terminal) => ({ ...terminal })) };
          }),
      }),
    }),
    addWorkspace(directory, options = {}) {
      const id = nextId("ws");
      workspaces.push({
        id,
        directory,
        projectId: projectFor(directory, options.projectId),
        background: options.background ?? false,
        projectArchived: options.projectArchived ?? false,
        archivedAt: null,
        archiveBlocked: false,
        services: (options.services ?? []).map((name) => ({ name, running: true })),
      });
      return id;
    },
    addAgent(cwd, options) {
      const id = nextId("agent");
      agents.push({
        id,
        provider: "mock",
        cwd,
        workspaceId: workspaces.find(({ archivedAt, directory }) => archivedAt === null && sameDirectory(directory, cwd))?.id,
        model: null,
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        lastUserMessageAt: null,
        status: options.status,
        background: options.background ?? false,
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: false,
          supportsMcpServers: false,
          supportsReasoningStream: false,
          supportsToolInvocations: true,
        },
        currentModeId: null,
        availableModes: [],
        pendingPermissions: Array.from({ length: options.pendingPermissions ?? 0 }, (_, index) => ({
          id: `${id}-permission-${index + 1}`,
          provider: "mock",
          name: "mock",
          kind: "tool",
        })),
        persistence: null,
        title: `Agent ${id}`,
        labels: {},
      });
      return id;
    },
    addTerminal(cwd, name = "Terminal") {
      const id = nextId("term");
      const workspaceId = publicAt(cwd).find(({ archivedAt }) => archivedAt === null)?.id ?? fake.addWorkspace(cwd);
      terminals.push({ id, workspaceId, cwd, name });
      return id;
    },
    projectOf: (workspaceId) => mustFind(workspaceId).projectId,
    removeProject(projectId) {
      for (const workspace of workspaces) if (workspace.projectId === projectId) workspace.archivedAt ??= new Date().toISOString();
      projects.splice(projects.findIndex(({ id }) => id === projectId), 1);
    },
    archived: (workspaceId) => mustFind(workspaceId).archivedAt !== null,
    calls: [],
    fail(method, error, times = 1, options = {}) {
      faults.push({ method, error, remaining: times, afterEffect: options.afterEffect ?? false });
    },
    blockArchive(workspaceId) {
      mustFind(workspaceId).archiveBlocked = true;
    },
    pageSize: 200,
  };

  function call<T>(method: Method, args: unknown[], effect: () => T): T {
    fake.calls.push({ method, args });
    const fault = faults.find((item) => item.method === method && item.remaining > 0);
    if (!fault) return effect();
    fault.remaining -= 1;
    if (fault.afterEffect) effect();
    throw fault.error;
  }

  function paginate<T>(items: readonly T[], page: ListOptions["page"]) {
    const start = Number(page?.cursor ?? 0);
    const end = start + Math.min(page?.limit ?? fake.pageSize, fake.pageSize);
    const hasMore = end < items.length;
    return {
      requestId: REQUEST_ID,
      entries: items.slice(start, end),
      pageInfo: { nextCursor: hasMore ? String(end) : null, prevCursor: page?.cursor ?? null, hasMore },
    };
  }

  const hasProject = (projectId: string): boolean => projects.some(({ id }) => id === projectId);

  function projectFor(rootPath: string, projectId?: string): string {
    if (projectId !== undefined) {
      if (!hasProject(projectId)) throw new Error(`Unknown project: ${projectId}`);
      return projectId;
    }
    const existing = projects.find((project) => sameDirectory(project.rootPath, rootPath));
    if (existing) return existing.id;
    const id = nextId("project");
    projects.push({ id, rootPath });
    return id;
  }

  const toHandle = ({ id, projectId, directory }: Workspace): WorkspaceHandle =>
    only<WorkspaceHandle>("Workspace.", { id, projectId, directory });

  function open(cwd: string): WorkspaceHandle {
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Directory not found: ${cwd}`);
    const candidates = publicAt(cwd);
    const active = candidates.find(({ archivedAt }) => archivedAt === null);
    if (active) return toHandle(active);
    const [earliest] = candidates;
    if (!earliest || earliest.projectArchived || !hasProject(earliest.projectId)) return toHandle(mustFind(fake.addWorkspace(cwd)));
    earliest.archivedAt = null;
    return toHandle(earliest);
  }

  function archive(workspaceId: string): ArchiveResult {
    const result = { requestId: REQUEST_ID, workspaceId };
    const workspace = find(workspaceId);
    if (!workspace) return { ...result, archivedAt: null, error: `Workspace not found: ${workspaceId}` };
    const busy = agents.filter(
      (agent) =>
        (agent.status === "running" || agent.status === "initializing" || agent.pendingPermissions.length > 0) &&
        (agent.workspaceId === workspaceId || isWithin(workspace.directory, agent.cwd)),
    );
    if (workspace.archiveBlocked || busy.length > 0) {
      const count = Math.max(busy.length, 1);
      const message = count === 1 ? "1 agent is still running and will be stopped." : `${count} agents are still running and will be stopped.`;
      return { ...result, archivedAt: null, error: message, warnings: [{ code: "agents.running", params: { count }, message }] };
    }
    workspace.archivedAt ??= new Date().toISOString();
    for (const service of workspace.services) service.running = false;
    for (let index = terminals.length - 1; index >= 0; index -= 1) {
      if (terminals[index].workspaceId === workspaceId) terminals.splice(index, 1);
    }
    return { ...result, archivedAt: workspace.archivedAt, error: null };
  }

  return fake;
}
