import { defineRpc, defineSubscription, type RpcOutput } from "@getpaseo/plugin";
import { z } from "zod";

// ---- 枚举（规格 §5 共享类型，成员与顺序一致）----
export const blockedReasonSchema = z.enum([
  "main_desk", "dirty", "operation_in_progress", "check_failed", "active_agent",
  "head_changed", "submodule", "nested_repo", "branch_exists", "not_owner", "git_too_old",
  "desk_not_ready", "dir_exists", "registry_error", "desk_busy",
  "branch_missing", "branch_occupied", "branch_changed",
]);
export type BlockedReason = z.infer<typeof blockedReasonSchema>;

export const needsConfirmSchema = z.enum([
  "unpushed", "detached_commits", "terminals", "services",
  "stale_base", "ignored_files", "other_workspaces", "desks_exist",
]);
export type NeedsConfirm = z.infer<typeof needsConfirmSchema>;

export const deskHealthSchema = z.enum(["ok", "incomplete", "dir_missing", "remove_unfinished", "busy"]);
export type DeskHealth = z.infer<typeof deskHealthSchema>;

export const deskStateSchema = z.enum(["creating", "ready", "removing"]);
export type DeskState = z.infer<typeof deskStateSchema>;

export const jobKindSchema = z.enum(["expand", "fetch-all", "start-task", "reset", "remove", "collect", "index", "open-branch"]);
export type JobKind = z.infer<typeof jobKindSchema>;

export const knowledgeEngineSchema = z.enum(["none", "maestro", "evolve"]); // 缺失即 "none"；"evolve" 延后，注册时不接受
export type KnowledgeEngine = z.infer<typeof knowledgeEngineSchema>;

// ---- 共享对象 ----
export const repoConfigSchema = z.object({ name: z.string(), defaultRef: z.string() });
export type RepoConfig = z.infer<typeof repoConfigSchema>;

export const knowledgeSourceSchema = z.object({ name: z.string(), path: z.string() });
export type KnowledgeSource = z.infer<typeof knowledgeSourceSchema>;

export const jobStepSchema = z.object({
  desk: z.string(),
  repo: z.string().optional(), // 省略表示书桌级结果；同一书桌可有多条
  status: z.enum(["pending", "running", "done", "skipped", "failed"]),
  blockedReason: blockedReasonSchema.optional(),
  message: z.string().optional(),
  isNote: z.boolean().optional(), // 只是说明，不是执行结果，不计入完成数；desk 可能不在本次操作之内
});
export type JobStep = z.infer<typeof jobStepSchema>;

export const jobSnapshotSchema = z.object({
  jobId: z.string(),
  kind: jobKindSchema.optional(), // 只有 status 为 "lost" 时省略（契约细节 K-01）
  status: z.enum(["running", "succeeded", "failed", "lost"]),
  blockedReason: blockedReasonSchema.optional(),
  needsConfirm: z.array(needsConfirmSchema).optional(),
  lastFetchAt: z.string().optional(),
  steps: z.array(jobStepSchema),
});
export type JobSnapshot = z.infer<typeof jobSnapshotSchema>;

/** 对应挂载判定（规格第 4.1 节）：missing 既无登记也无目录，lost 有登记而目录不在，interrupted 挂载中断，unsupported 是不自动处理的其余组合。 */
export const repoStateSchema = z.object({
  repo: z.string(),
  state: z.enum(["ready", "missing", "lost", "interrupted", "unsupported", "check_failed"]),
  message: z.string().optional(), // unsupported 与 check_failed 的原因
});

export const deskSummarySchema = z.object({
  index: z.number().int(),
  name: z.string(),
  path: z.string(), // rootDir + name，服务端计算
  isMain: z.boolean(),
  state: deskStateSchema,
  health: deskHealthSchema,
  healthDetail: z.string().optional(), // health 不为 ok 时的原因（契约细节 K-02）
  repoStates: z.array(repoStateSchema).optional(), // 只在 health 为 incomplete 或 dir_missing 时给出
  activeJobId: z.string().optional(),
  paseoWorkspaceId: z.string().optional(),
  viewing: z.string().optional(), // 只看不改时正在查看的分支
});
export type DeskSummary = z.infer<typeof deskSummarySchema>;

export const poolSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  rootDir: z.string(),
  mainDeskName: z.string(),
  deskPrefix: z.string(),
  repos: z.array(repoConfigSchema),
  syncFiles: z.array(z.string()),
  copyIgnoredFiles: z.array(z.string()),
  cacheDirNames: z.array(z.string()),
  knowledgeEngine: knowledgeEngineSchema.optional(),
  knowledgeSources: z.array(knowledgeSourceSchema).optional(),
  desks: z.array(deskSummarySchema),
  quarantine: z.array(z.object({ path: z.string(), createdAt: z.string() })),
  keptTaskFiles: z.array(z.string()).optional(), // 旧版的任务文件中没有自动删除的，绝对路径；没有时省略
  runningJobIds: z.array(z.string()).optional(), // 还没有结束的操作；页面刷新后据此重新显示进度
  failedIndexJobId: z.string().optional(), // 最近一次没有全部成功的建立代码索引：它在后台执行，可能在页面读到之前就已失败。之后有成功的就省略
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PoolSummary = z.infer<typeof poolSummarySchema>;

export const discoveredRepoSchema = z.object({
  name: z.string(),
  defaultRef: z.string().optional(), // 探测或已保存的主干；探测不到时省略
  candidateRefs: z.array(z.string()), // 供用户选择的 ref 全名（契约细节 K-05）
  hasSubmodules: z.boolean(), // 含已初始化的 submodule
});
export type DiscoveredRepo = z.infer<typeof discoveredRepoSchema>;

export const repoGitStatusSchema = z.object({
  repo: z.string(),
  check: z.enum(["ok", "failed"]), // failed 时界面显示「检查失败」，其余字段省略
  checkMessage: z.string().optional(),
  headSha: z.string().optional(),
  branch: z.string().optional(), // 具名分支短名；detached 时省略
  dirtyFiles: z.number().int().optional(),
  upstream: z.enum(["tracking", "none", "gone"]).optional(), // detached 时省略
  ahead: z.number().int().optional(), // 仅 upstream 为 tracking
  behind: z.number().int().optional(), // 相对 upstream；没有可用 upstream 或 detached 时相对 defaultRef（契约细节 K-06）
  behindBase: z.number().int().optional(), // 总是相对 defaultRef；defaultRef 不能解析或没有读到时省略
  detachedCommits: z.number().int().optional(),
  unpushedCommits: z.number().int().optional(), // 不在任何远端分支中的提交，与 upstream 无关
  operations: z.array(z.enum(["rebase", "merge", "cherry-pick", "revert", "bisect"])).optional(),
});
export type RepoGitStatus = z.infer<typeof repoGitStatusSchema>;

export const confirmedHeadSchema = z.object({ repo: z.string(), headSha: z.string() });
export const headInfoSchema = z.object({
  repo: z.string(), headSha: z.string(), unpushed: z.boolean(), detachedCommits: z.number().int(),
  // 只用于显示：unpushed 看的是 upstream，提交都在别的远端分支中时也为 true。含义同 repoGitStatusSchema
  unpushedCommits: z.number().int().optional(),
  upstream: z.enum(["tracking", "none", "gone"]).optional(), // detached 时省略
});
export type HeadInfo = z.infer<typeof headInfoSchema>;
export const blockedRepoSchema = z.object({ repo: z.string(), reason: blockedReasonSchema, message: z.string() });
export type BlockedRepo = z.infer<typeof blockedRepoSchema>;
export const terminalInfoSchema = z.object({ id: z.string(), name: z.string(), cwd: z.string() });
export const serviceInfoSchema = z.object({ scriptName: z.string(), workspaceId: z.string(), directory: z.string() });
export const registryErrorSchema = z.object({ path: z.string(), message: z.string() });

// ---- RPC ----
export const listPoolsRpc = defineRpc({
  name: "polydesk.pool.list",
  input: z.object({}),
  output: z.object({
    pools: z.array(poolSummarySchema),
    backups: z.array(z.object({ poolId: z.string(), desk: z.string(), path: z.string(), expiresAt: z.string() })),
    registryError: registryErrorSchema.optional(),
  }),
});

export const registerPoolRpc = defineRpc({
  name: "polydesk.pool.register",
  input: z.object({
    name: z.string().min(1),
    rootDir: z.string().min(1),
    mainDeskName: z.string().optional(),
    deskPrefix: z.string().optional(),
    syncFiles: z.array(z.string()).optional(),
    copyIgnoredFiles: z.array(z.string()).optional(),
    cacheDirNames: z.array(z.string()).optional(),
    repos: z.array(repoConfigSchema).optional(),
    knowledgeEngine: knowledgeEngineSchema.exclude(["evolve"]).optional(),
    knowledgeSources: z.array(knowledgeSourceSchema).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    pool: poolSummarySchema.optional(),
    existed: z.boolean().optional(), // 之前已添加，这次是更新设置
    discoveredRepos: z.array(discoveredRepoSchema),
    needsDefaultRef: z.array(z.string()),
    maestroDetected: z.boolean().optional(), // 主书桌已有 .workflow/
    blockedReason: blockedReasonSchema.optional(),
    warnings: z.array(z.string()),
  }),
});

export const unregisterPoolRpc = defineRpc({
  name: "polydesk.pool.unregister",
  input: z.object({ poolId: z.string(), confirmedDeskNames: z.array(z.string()).optional() }),
  output: z.object({
    ok: z.boolean(),
    blockedReason: blockedReasonSchema.optional(),
    needsConfirm: z.array(needsConfirmSchema).optional(),
    desks: z.array(z.string()).optional(),
    activeJobId: z.string().optional(),
  }),
});

export const takeoverPoolRpc = defineRpc({
  name: "polydesk.pool.takeover",
  input: z.object({ rootDir: z.string().min(1) }),
  output: z.object({
    ok: z.boolean(),
    blockedReason: blockedReasonSchema.optional(),
    previousRegistryId: z.string().optional(),
  }),
});

export const expandPoolRpc = defineRpc({
  name: "polydesk.pool.expand",
  input: z.object({
    poolId: z.string(),
    startIndex: z.number().int().min(2), // 1 固定是主书桌（契约细节 K-04）
    endIndex: z.number().int().min(2),
    syncTemplates: z.boolean().optional(), // 默认 true
    forceOverwriteTemplates: z.boolean().optional(), // 默认 false
    confirmStaleBase: z.boolean().optional(),
  }),
  output: z.object({
    jobId: z.string().optional(),
    blockedReason: blockedReasonSchema.optional(),
    needsDefaultRef: z.array(z.string()).optional(),
  }),
});

export const registerWorkspacesRpc = defineRpc({
  name: "polydesk.pool.register-workspaces",
  input: z.object({ poolId: z.string() }),
  output: z.object({
    blockedReason: blockedReasonSchema.optional(),
    results: z.array(z.object({
      desk: z.string(),
      workspaceId: z.string().optional(),
      status: z.enum(["registered", "existing", "restored", "skipped", "error"]),
      message: z.string().optional(),
    })),
  }),
});

export const deskStatusRpc = defineRpc({
  name: "polydesk.desk.status",
  input: z.object({ workspaceDir: z.string().min(1) }),
  output: z.object({
    isManaged: z.boolean(),
    isMain: z.boolean(),
    poolId: z.string().optional(),
    deskName: z.string().optional(),
    deskState: deskStateSchema.optional(),
    health: deskHealthSchema.optional(),
    healthDetail: z.string().optional(),
    activeJobId: z.string().optional(),
    lastFetchAt: z.string().optional(),
    viewing: z.string().optional(), // 只看不改时正在查看的分支
    knowledgeStatus: z.object({ linked: z.boolean(), detail: z.string().optional() }).optional(), // 读取失败时省略，原因在 warnings 中
    repos: z.array(repoGitStatusSchema),
    warnings: z.array(z.string()),
    registryError: registryErrorSchema.optional(),
  }),
});

/** 全部系统中 health 为 ok 的书桌的逐仓状态，与 pool.list 分开：先显示列表，再补上这些。 */
export const poolGitStatusRpc = defineRpc({
  name: "polydesk.pool.git-status",
  input: z.object({}),
  output: z.object({
    pools: z.array(z.object({
      poolId: z.string(),
      desks: z.array(z.object({ name: z.string(), repos: z.array(repoGitStatusSchema) })),
    })),
  }),
});

export const fetchAllRpc = defineRpc({
  name: "polydesk.desk.fetch-all",
  input: z.object({ workspaceDir: z.string().min(1) }),
  output: z.object({
    jobId: z.string().optional(),
    blockedReason: blockedReasonSchema.optional(),
    activeJobId: z.string().optional(),
  }),
});

export const startTaskRpc = defineRpc({
  name: "polydesk.desk.start-task",
  input: z.object({
    workspaceDir: z.string().min(1),
    mode: z.literal("new"),
    branchName: z.string().min(1),
    repos: z.array(z.string()).min(1),
    confirmStaleBase: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    jobId: z.string().optional(),
    blockedReason: blockedReasonSchema.optional(),
    activeJobId: z.string().optional(),
    blockedRepos: z.array(blockedRepoSchema).optional(),
  }),
});

/** 各仓可以打开的分支，不含基准分支。只读本机的记录，不联网。 */
export const listBranchesRpc = defineRpc({
  name: "polydesk.desk.list-branches",
  input: z.object({ workspaceDir: z.string().min(1) }),
  output: z.object({
    blockedReason: blockedReasonSchema.optional(),
    lastFetchAt: z.string().optional(),
    repos: z.array(z.object({
      repo: z.string(),
      checkMessage: z.string().optional(), // 读取失败的原因，此时 branches 为空，不表示没有分支
      remote: z.string().optional(), // 基准是本地分支时省略，此时只列出本地分支
      branches: z.array(z.object({
        name: z.string(),
        committedAt: z.string(),
        occupiedByDesk: z.string().optional(), // 已在本项目的另一个工作区打开
        occupiedPath: z.string().optional(), // 已在别处打开；不属于任何工作区时只有它
      })),
    })),
  }),
});
export type BranchRepo = RpcOutput<typeof listBranchesRpc>["repos"][number];

/** 打开之后各仓的结果。ahead、behind 是本地分支相对远端同名分支的，behindBase 是该分支相对基准分支的。 */
export const openBranchRepoSchema = z.object({
  repo: z.string(),
  // stay 不改动；switch 切到本地分支；forward 先快进再切换；create 从远端建立本地分支；view 只看不改；base 切到基准分支最新
  action: z.enum(["stay", "switch", "forward", "create", "view", "base"]),
  hasBranch: z.boolean(), // 为 false 时该仓没有这个分支，或它就是该仓的基准分支
  ref: z.string(), // 将要切到的位置，如 origin/feat/a
  behindBase: z.number().int().optional(),
  ahead: z.number().int().optional(),
  behind: z.number().int().optional(),
});
export type OpenBranchRepo = z.infer<typeof openBranchRepoSchema>;

export const openBranchRpc = defineRpc({
  name: "polydesk.desk.open-branch",
  input: z.object({
    workspaceDir: z.string().min(1),
    branchName: z.string().min(1),
    purpose: z.enum(["develop", "view"]), // 继续开发，或只看不改
    expectedRepos: z.array(z.string()).optional(), // 用户确认过的、有该分支的仓库；省略表示只检查，不改动
    confirmStaleBase: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    jobId: z.string().optional(),
    blockedReason: blockedReasonSchema.optional(),
    activeJobId: z.string().optional(),
    blockedRepos: z.array(blockedRepoSchema).optional(),
    repos: z.array(openBranchRepoSchema).optional(), // 没有被拦下的仓库
  }),
});

export const resetDeskRpc = defineRpc({
  name: "polydesk.desk.reset",
  input: z.object({
    workspaceDir: z.string().min(1),
    confirmedHeads: z.array(confirmedHeadSchema).optional(), // 省略 = 只做预检
    confirmedTerminalIds: z.array(z.string()).optional(),
    confirmedServiceNames: z.array(z.string()).optional(),
    confirmStaleBase: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    jobId: z.string().optional(),
    blockedReason: blockedReasonSchema.optional(),
    message: z.string().optional(), // blockedReason 为 check_failed 时必填，给出具体原因
    activeJobId: z.string().optional(),
    needsConfirm: z.array(needsConfirmSchema).optional(),
    blockedRepos: z.array(blockedRepoSchema),
    heads: z.array(headInfoSchema),
    terminals: z.array(terminalInfoSchema),
    services: z.array(serviceInfoSchema),
  }),
});

export const removeDeskRpc = defineRpc({
  name: "polydesk.desk.remove",
  input: z.object({
    poolId: z.string(),
    deskName: z.string(),
    confirmedHeads: z.array(confirmedHeadSchema).optional(), // 省略 = 只做预检
    confirmedTerminalIds: z.array(z.string()).optional(),
    confirmedServiceNames: z.array(z.string()).optional(),
    confirmedIgnoredFiles: z.array(z.string()).optional(), // "<repo>/<相对路径>"，正斜杠
    confirmedIgnoredDirs: z.array(z.string()).optional(), // 同上，不带结尾斜杠
    /** 其中预检给出 mark 的。执行时 mark 不同或没有给出的，按没有确认处理；整个省略时不核对。 */
    confirmedDirMarks: z.array(z.object({ path: z.string(), mark: z.string() })).optional(),
    /** 其中预检写明 isMoved 的。执行时会删除而不是移走的，按没有确认处理；省略时不核对。 */
    confirmedMovedDirs: z.array(z.string()).optional(),
    confirmedWorkspaceIds: z.array(z.string()).optional(),
    confirmStaleBase: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    jobId: z.string().optional(),
    blockedReason: blockedReasonSchema.optional(),
    message: z.string().optional(), // blockedReason 为 check_failed，或归档中止时必填，给出具体原因
    activeJobId: z.string().optional(),
    needsConfirm: z.array(needsConfirmSchema).optional(),
    lastFetchAt: z.string().optional(),
    blockedRepos: z.array(blockedRepoSchema),
    heads: z.array(headInfoSchema),
    terminals: z.array(terminalInfoSchema),
    services: z.array(serviceInfoSchema),
    ignoredFiles: z.array(z.string()),
    // 缓存目录不统计大小，sizeBytes 为 null（契约细节 K-03）
    // isMoved 为 true 时改名移入隔离区，不删除；省略即会删除
    // mark 随目录中有哪些文件而变，不随文件内容变化；缓存与移走的目录省略
    ignoredDirs: z.array(z.object({
      path: z.string(), sizeBytes: z.number().nullable(), isCache: z.boolean(), isMoved: z.boolean().optional(), mark: z.string().optional(),
    })),
    movesWorkflow: z.boolean().optional(), // 为 true 时先收集经验，并把书桌根目录的 .workflow 移入隔离区；省略即留在原处
    otherWorkspaces: z.array(z.object({ workspaceId: z.string(), directory: z.string() })),
    archived: z.array(z.object({ workspaceId: z.string(), archivedAt: z.string().nullable() })),
  }),
});

export const listRescueRpc = defineRpc({
  name: "polydesk.rescue.list",
  input: z.object({ poolId: z.string() }),
  output: z.object({
    blockedReason: blockedReasonSchema.optional(),
    items: z.array(z.object({
      repo: z.string(), ref: z.string(), sha: z.string(), desk: z.string(), createdAt: z.string(), subject: z.string(),
    })),
  }),
});

export const resolveRescueRpc = defineRpc({
  name: "polydesk.rescue.resolve",
  input: z.object({
    poolId: z.string(),
    repo: z.string(),
    ref: z.string(),
    sha: z.string(),
    action: z.enum(["restore", "delete"]),
    branchName: z.string().optional(), // action 为 "restore" 时必填
  }),
  output: z.object({
    ok: z.boolean(),
    blockedReason: blockedReasonSchema.optional(),
    branch: z.string().optional(),
  }),
});

// 经验回流：待审条数读取失败或不可用时省略 pending、autoPending 与 instruction，由 detail 或 blockedReason 说明，不返回 0
export const knowledgeInboxRpc = defineRpc({
  name: "polydesk.knowledge.inbox",
  input: z.object({ poolId: z.string(), includeAuto: z.boolean().optional() }),
  output: z.object({
    pending: z.number().int().optional(), // 手动暂存的
    autoPending: z.number().int().optional(), // 任务结束时自动暂存的，不含手动一类已有的
    instruction: z.string().optional(), // 没有待审候选时为空字符串
    mainWorkspaceId: z.string().optional(),
    blockedReason: blockedReasonSchema.optional(),
    detail: z.string().optional(),
    warnings: z.array(z.string()),
  }),
});

export const knowledgeCollectRpc = defineRpc({
  name: "polydesk.knowledge.collect",
  input: z.object({ poolId: z.string() }),
  output: z.object({
    jobId: z.string().optional(), // 已有运行中的手动收集时为它的 jobId
    blockedReason: blockedReasonSchema.optional(),
    detail: z.string().optional(),
    warnings: z.array(z.string()),
  }),
});

/** 用户关闭了这些进度卡。失败的建立代码索引不再由 polydesk.pool.list 列出，其余的不受影响。 */
export const dismissJobsRpc = defineRpc({
  name: "polydesk.job.dismiss",
  input: z.object({ jobIds: z.array(z.string()) }),
  output: z.object({}),
});

// ---- 1 个订阅 ----
export const jobWatchSubscription = defineSubscription({
  name: "polydesk.job.watch",
  input: z.object({ jobId: z.string(), attempt: z.number().int().optional() }),
  event: jobSnapshotSchema,
});
