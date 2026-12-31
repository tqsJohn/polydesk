// 建桌、扩容、补挂新子仓、续做与重建。逐仓逻辑只有一套，区别只在每个子仓的挂载判定不同。
//
// fetch 与主干检查通过之前，不写任何书桌的 state，也不建目录。
// 新书桌在写入 creating 之前没有记录，注销看不到它的锁，可能先完成；所以每次写入都重新查找书桌池，找不到就中止。
import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { MAX_EXPAND_DESKS } from "../../shared/limits";
import type { BlockedReason, expandPoolRpc, JobStep, RepoConfig } from "../../shared/rpc";
import { createBackup } from "../backup";
import { utcStamp } from "../data-dir";
import { copyIgnoredFile, detachStaleMount, overwriteTemplate, syncTemplate } from "../desk-files";
import { deskContext, fetchBeforeJob, guardWrite, runForEach } from "../desk-ops";
import { OPERATION_NAMES, readDeskMounts } from "../health";
import { adapterFor } from "../knowledge-adapter";
import { deskKey } from "../locks";
import { findAlias } from "../safety";
import type {
  DeskLease, DeskLockHolder, DeskRecord, JobControl, MountState, PaseoApi, PoolConfig, RegistryFile, ServerDeps,
} from "../types";
import { assertCopyIgnoredPath, InputError } from "../validate";
import { discoverRepos } from "./register";

type ExpandInput = RpcInput<typeof expandPoolRpc>;

const MOUNT_LIMIT = 3;
const MOUNTED = "已创建";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const mainRepoPath = (pool: PoolConfig, repo: string): string => path.join(pool.rootDir, pool.mainDeskName, repo);

/** 读取与写入都用它：写入时找不到也抛错，不能把已注销的池写回去。 */
function findPool({ pools }: RegistryFile, poolId: string): PoolConfig {
  const pool = pools.find(({ id }) => id === poolId);
  if (!pool) throw new InputError("项目不存在，可能已被删除，请刷新页面");
  return pool;
}

// ---- 启动之前 ----

interface NewRepos { added: RepoConfig[]; needsDefaultRef: string[]; warnings: string[] }

/** 探测不到主干时由用户选择，不使用当前 HEAD。 */
async function findNewRepos(deps: ServerDeps, pool: PoolConfig): Promise<NewRepos> {
  const saved = pool.repos.map(({ name }) => name);
  const { names, warnings } = await discoverRepos(deps, path.join(pool.rootDir, pool.mainDeskName), saved);
  const unknown = names.filter((name) => !saved.includes(name));
  const probed = await Promise.all(unknown.map(async (name) => ({ name, defaultRef: await deps.repo.probeDefaultRef(mainRepoPath(pool, name)) })));
  return {
    added: probed.flatMap(({ name, defaultRef }) => (defaultRef === null ? [] : [{ name, defaultRef }])),
    needsDefaultRef: probed.filter(({ defaultRef }) => defaultRef === null).map(({ name }) => name),
    warnings,
  };
}

/** record 为 null 的是新书桌。 */
interface DeskPlan { index: number; name: string; path: string; record: DeskRecord | null }

/** 已有编号沿用记录中的名称，前缀改名只影响新编号。 */
function planDesks(pool: PoolConfig, startIndex: number, endIndex: number): { plans: DeskPlan[]; rejected: Array<{ desk: string; message: string }> } {
  const plans: DeskPlan[] = [];
  const rejected: Array<{ desk: string; message: string }> = [];
  for (let index = startIndex; index <= endIndex; index += 1) {
    const record = pool.desks.find((desk) => desk.index === index) ?? null;
    const name = record?.name ?? `${pool.deskPrefix}${index}`;
    const owner = pool.desks.find((desk) => desk.name === name && desk.index !== index);
    if (owner) rejected.push({ desk: name, message: `名称 ${name} 已被编号 ${owner.index} 的工作区使用，请换用其他前缀` });
    else plans.push({ index, name, path: path.join(pool.rootDir, name), record });
  }
  return { plans, rejected };
}

const busyText = ({ operation }: DeskLockHolder): string => `工作区正在执行「${OPERATION_NAMES[operation]}」，结束后重试即可`;

/** 整个函数不得有 await：并发的相同请求要看到带 jobId 的占用者，才会返回同一个 job。 */
function startExpand(deps: ServerDeps, input: ExpandInput, { added, warnings }: NewRepos): { jobId: string } {
  const pool = findPool(deps.registry.read(), input.poolId);
  const { plans, rejected } = planDesks(pool, input.startIndex, input.endIndex);
  const syncTemplates = input.syncTemplates ?? true;
  const forceOverwrite = input.forceOverwriteTemplates ?? false;
  const signature = JSON.stringify([syncTemplates, forceOverwrite]);

  const holders = plans.map(({ name }) => deps.deskLocks.holder(deskKey(pool.id, name)));
  const running = holders[0]?.jobId;
  if (running !== undefined && holders.every((holder) => holder?.operation === "expand" && holder.jobId === running && holder.signature === signature)) {
    return { jobId: running };
  }

  const acquired: DeskPlan[] = [];
  const leases: DeskLease[] = [];
  const steps: JobStep[] = [];
  for (const [position, plan] of plans.entries()) {
    const holder = holders[position];
    const isRemoving = plan.record?.state === "removing";
    const lease = isRemoving ? null : deps.deskLocks.tryAcquire(deskKey(pool.id, plan.name), { operation: "expand", signature });
    if (lease === null) {
      steps.push({ desk: plan.name, status: "skipped", message: holder === null ? "删除未完成，请继续删除" : busyText(holder) });
      continue;
    }
    leases.push(lease);
    acquired.push(plan);
    steps.push(...pool.repos.map(({ name }): JobStep => ({ desk: plan.name, repo: name, status: "pending" })));
  }
  steps.push(...rejected.map(({ desk, message }): JobStep => ({ desk, status: "failed", blockedReason: "dir_exists", message })));

  const jobId = deps.jobs.start({
    kind: "expand",
    poolId: pool.id,
    steps,
    leases,
    run: (job) =>
      runExpand({ deps, job, pool, stamp: utcStamp(deps.now()), syncTemplates, forceOverwrite }, acquired, {
        added,
        warnings,
        confirmStaleBase: input.confirmStaleBase === true,
      }),
  });
  return { jobId };
}

export async function expandPool(
  deps: ServerDeps,
  _paseo: PaseoApi,
  input: RpcInput<typeof expandPoolRpc>,
): Promise<RpcOutput<typeof expandPoolRpc>> {
  if (deps.registry.error() !== null) return { blockedReason: "registry_error" };
  const pool = findPool(deps.registry.read(), input.poolId);
  if (input.endIndex < input.startIndex) throw new InputError("结束编号不能小于起始编号");
  if (input.endIndex - input.startIndex >= MAX_EXPAND_DESKS) throw new InputError(`单次最多 ${MAX_EXPAND_DESKS} 个工作区，请分批新建`);
  const blockedReason = await guardWrite(deps, pool);
  if (blockedReason !== null) return { blockedReason };

  const found = await findNewRepos(deps, pool);
  if (found.needsDefaultRef.length > 0) return { needsDefaultRef: found.needsDefaultRef };
  if (found.added.length > 0) {
    await deps.registry.mutate((draft) => {
      const { repos } = findPool(draft, pool.id);
      repos.push(...found.added.filter(({ name }) => !repos.some((repo) => repo.name === name)));
    });
  }
  return startExpand(deps, input, found);
}

// ---- job ----

interface ExpandRun {
  deps: ServerDeps;
  job: JobControl;
  pool: PoolConfig;
  /** 本次 job 的 rescue ref、隔离区与备份共用。 */
  stamp: string;
  syncTemplates: boolean;
  forceOverwrite: boolean;
  /** maestro 找不到或超时的原因。记下之后，本次 job 的其余书桌不再逐张等待。 */
  maestroIssue?: string;
}
interface DeskBlock { blockedReason: BlockedReason; message: string }

/** 书桌级说明，不属于某个子仓。 */
const noteOn = ({ job }: ExpandRun, { name: desk }: DeskPlan) =>
  (status: JobStep["status"], message: string): void => job.addDeskStep({ desk, status, message });

async function runExpand(
  run: ExpandRun,
  plans: readonly DeskPlan[],
  { added, warnings, confirmStaleBase }: Pick<NewRepos, "added" | "warnings"> & { confirmStaleBase: boolean },
): Promise<void> {
  const { deps, job, pool } = run;
  // expand 的输出没有放这些说明的字段，写在第一张书桌上
  const note = plans.length > 0 ? noteOn(run, plans[0]) : (_status: JobStep["status"], message: string): void => console.warn(message);
  for (const message of warnings) note("skipped", message);
  for (const message of await submoduleNotes(run, added)) note("done", message);

  const active: DeskPlan[] = [];
  for (const plan of plans) {
    const block = plan.record === null ? await checkNewDir(plan.path) : null;
    if (block === null) active.push(plan);
    else rejectDesk(run, plan, block);
  }
  if (active.length === 0) return;

  const fetched = await fetchBeforeJob(deps, job, { pool, repos: pool.repos, desks: active.map(({ name }) => name), confirmStaleBase });
  if (!fetched) return;
  const changed: string[] = [];
  for (const plan of active) {
    try {
      if (await buildDesk(run, plan)) changed.push(plan.name);
    } catch (error) {
      // 意外的错误只影响这一张，其余书桌照常处理
      noteOn(run, plan)("failed", errorText(error));
    }
  }
  if (changed.length > 0) await deps.codeIndex.request(pool.id, changed);
}

async function submoduleNotes({ deps, pool }: ExpandRun, added: readonly RepoConfig[]): Promise<string[]> {
  const notes = await runForEach(added, MOUNT_LIMIT, async ({ name }) => {
    const found = await deps.repo.hasInitializedSubmodule(mainRepoPath(pool, name));
    if (!found.ok) return [`仓库 ${name} 的 submodule 检查失败：${found.message}`];
    return found.value ? [`仓库 ${name} 含 submodule：可正常使用，但含 submodule 的工作区不支持删除`] : [];
  });
  return notes.flat();
}

/** 新书桌的目录必须还不存在，symlink 与文件也算存在。 */
async function checkNewDir(deskPath: string): Promise<DeskBlock | null> {
  try {
    await lstat(deskPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error);
    return code === "ENOENT" ? null : { blockedReason: "check_failed", message: `无法检查目录 ${deskPath}：${code}` };
  }
  return {
    blockedReason: "dir_exists",
    message: `目录已存在但不由 PolyDesk 管理：${deskPath}。请移走该目录或使用其他编号`,
  };
}

function rejectDesk({ job, pool }: ExpandRun, { name: desk }: DeskPlan, block: DeskBlock): void {
  for (const { name } of pool.repos) job.step({ desk, repo: name }, { status: "skipped", message: "未处理，原因见该工作区的说明" });
  job.addDeskStep({ desk, status: "failed", ...block });
}

/** 返回是否新建、补全或新链接了知识，且已经可以使用：这样的要建立代码索引。 */
async function buildDesk(run: ExpandRun, plan: DeskPlan): Promise<boolean> {
  const { deps, job, pool } = run;
  const isNew = plan.record === null;
  // fetch 期间可能出现了同名目录
  const block = isNew ? await checkNewDir(plan.path) : null;
  if (block !== null) {
    rejectDesk(run, plan, block);
    return false;
  }

  const { mounts, problems } = await readMounts(run, plan);
  if (problems.length > 0) {
    rejectMounts(run, plan, problems);
    return false;
  }

  const isMissing = isNew || mounts.some(({ mount }) => mount.kind !== "ready");
  if (isMissing) {
    const opened = await openDesk(deps, pool, plan, mounts.every(({ mount }) => mount.kind !== "ready"));
    if (opened !== null) {
      for (const { name } of pool.repos) job.step({ desk: plan.name, repo: name }, { status: "failed", message: opened });
      return false;
    }
  }
  const results = await runForEach(mounts, MOUNT_LIMIT, async ({ repo, mount }) => {
    const key = { desk: plan.name, repo: repo.name };
    job.step(key, { status: "running" });
    const { ok, message } = await mountRepo(run, plan, repo, mount);
    job.step(key, { status: ok ? "done" : "failed", message });
    return { repo: repo.name, ok };
  });
  const mounted = results.filter(({ ok }) => ok).map(({ repo }) => repo);

  if (run.syncTemplates) await copyTemplates(run, plan);
  await copyLocalFiles(run, plan, mounted);
  const { isReady, isLinked } = await finishDesk(run, plan, mounted);
  return isReady && (isMissing || isLinked || plan.record?.state === "creating");
}

// ---- 挂载 ----

type UsableMount = Exclude<MountState, { kind: "unsupported" }>;
interface MountProblem { repo: string; message: string }
interface DeskMounts { mounts: Array<{ repo: RepoConfig; mount: UsableMount }>; problems: MountProblem[] }

/** 只读。problems 是不能处理的子仓：检查失败、其余组合，或经 symlink 落在同池的另一处子仓。 */
async function readMounts({ deps, pool }: ExpandRun, { index, name, record }: DeskPlan): Promise<DeskMounts> {
  const desk: DeskRecord = record ?? { index, name, state: "creating" };
  const ctx = deskContext(pool, desk);
  const [states] = (await readDeskMounts(deps, pool, [desk], Infinity)).values();
  const found: DeskMounts = { mounts: [], problems: [] };
  for (const [position, { repo, state }] of states.entries()) {
    const alias = await findAlias(ctx, repo);
    if (alias !== null) found.problems.push({ repo, message: alias });
    else if (!state.ok) found.problems.push({ repo, message: state.message });
    else if (state.value.kind === "unsupported") found.problems.push({ repo, message: `${state.value.message}。请手动处理（移走残留目录或解除锁定）后重试` });
    else found.mounts.push({ repo: pool.repos[position], mount: state.value });
  }
  return found;
}

/** 有一个子仓不能处理，就不改动这张书桌的任何内容。 */
function rejectMounts({ job, pool }: ExpandRun, { name: desk }: DeskPlan, problems: readonly MountProblem[]): void {
  const blocking = problems.map(({ repo }) => repo).join("、");
  for (const { name: repo } of pool.repos) {
    const problem = problems.find((item) => item.repo === repo);
    job.step({ desk, repo }, problem
      ? { status: "failed", blockedReason: "check_failed", message: problem.message }
      : { status: "skipped", message: `同一工作区的 ${blocking} 需要先处理` });
  }
}

/** 写入 creating 并建目录。isEmpty 表示全部子仓都要重新挂载，它们会停在主干上，不再是正在查看的分支。返回失败原因，成功时为 null。 */
async function openDesk(deps: ServerDeps, pool: PoolConfig, plan: DeskPlan, isEmpty: boolean): Promise<string | null> {
  try {
    await deps.registry.mutate((draft) => {
      const { desks } = findPool(draft, pool.id);
      if (plan.record !== null) {
        const desk = findDesk(desks, plan);
        desk.state = "creating";
        if (isEmpty) delete desk.viewing;
        return;
      }
      // fetch 期间改了前缀再扩容，同一编号可能已由另一个 job 用别的名称建好
      const taken = desks.find(({ index }) => index === plan.index);
      if (taken) throw new Error(`编号 ${plan.index} 已由 ${taken.name} 使用，请刷新页面`);
      desks.push({ index: plan.index, name: plan.name, state: "creating" });
    });
  } catch (error) {
    return `保存插件数据失败，未改动该工作区：${errorText(error)}`;
  }
  try {
    await mkdir(plan.path, { recursive: true });
    return null;
  } catch (error) {
    return `无法创建工作区目录：${errorText(error)}`;
  }
}

function findDesk(desks: DeskRecord[], { name }: DeskPlan): DeskRecord {
  const desk = desks.find((item) => item.name === name);
  if (!desk) throw new Error(`工作区 ${name} 的记录已不存在`);
  return desk;
}

async function mountRepo(run: ExpandRun, plan: DeskPlan, repo: RepoConfig, mount: UsableMount): Promise<{ ok: boolean; message: string }> {
  const { deps, pool, stamp } = run;
  const mainRepo = mainRepoPath(pool, repo.name);
  const deskRepo = path.join(plan.path, repo.name);
  if (mount.kind === "ready") return { ok: true, message: MOUNTED };

  let quarantined: string | null = null;
  if (mount.kind === "interrupted_add" || mount.registered) {
    const saved = await saveRegisteredHead(run, plan, mainRepo, mount.registeredHead);
    if (saved !== null) return { ok: false, message: saved };
    const quarantinePath = path.join(pool.rootDir, ".polydesk-quarantine", `${plan.name}-${repo.name}-${stamp}`);
    const detached = await detachStaleMount(deps, { mainRepo, deskRepo, mount, quarantinePath });
    if (!detached.ok) return detached;
    quarantined = detached.quarantined;
  }
  const added = await deps.repo.addWorktree(mainRepo, deskRepo, repo.defaultRef);
  const outcome = added.ok ? MOUNTED : added.message;
  return { ok: added.ok, message: quarantined === null ? outcome : `${outcome}。残留目录已移到待清理目录：${quarantined}` };
}

/** 清理登记之前先保管其中的提交。返回失败原因；已保管或没有提交需要保管时为 null。 */
async function saveRegisteredHead({ deps, stamp }: ExpandRun, plan: DeskPlan, mainRepo: string, head: string | null): Promise<string | null> {
  if (head === null) return null;
  const commit = await deps.repo.resolveCommit(mainRepo, head);
  if (!commit.ok) return `无法检查 worktree 记录中的提交，未清理该记录：${commit.message}`;
  if (commit.value === null) return null;
  const saved = await deps.repo.writeRescueRef(mainRepo, plan.name, stamp, commit.value);
  return saved.ok ? null : `无法保存 worktree 记录中的提交，未清理该记录：${saved.message}`;
}

/** 全部子仓都已挂载才把 creating 改为 ready。模板与本地配置失败不影响 state。isLinked 表示这一次新建了知识链接。 */
async function finishDesk(run: ExpandRun, plan: DeskPlan, mounted: readonly string[]): Promise<{ isReady: boolean; isLinked: boolean }> {
  const { deps, pool } = run;
  const note = noteOn(run, plan);
  const { mounts, problems } = await readMounts(run, plan);
  const unready = [...problems, ...mounts.filter(({ mount }) => mount.kind !== "ready").map(({ repo }) => ({ repo: repo.name, message: "目录或 worktree 记录已不存在" }))];
  if (unready.length > 0) {
    // 没有挂载成功的仓已在自己的 step 中说明，这里只补上挂载之后才出现的问题
    for (const { repo, message } of unready.filter((item) => mounted.includes(item.repo))) note("failed", `${repo} 创建后的复查未通过：${message}`);
    return { isReady: false, isLinked: false };
  }
  // 先于 ready：书桌第一次搜索之前建立的链接才会立即生效。已是 ready 的书桌也执行，用来补链接
  const isLinked = await linkKnowledge(run, plan);
  if (findDesk(findPool(deps.registry.read(), pool.id).desks, plan).state !== "creating") return { isReady: true, isLinked };
  try {
    await deps.registry.mutate((draft) => {
      findDesk(findPool(draft, pool.id).desks, plan).state = "ready";
    });
    return { isReady: true, isLinked };
  } catch (error) {
    note("failed", `所有仓库已创建，但保存插件数据失败，仍显示为不完整；重试即可。原因：${errorText(error)}`);
    return { isReady: false, isLinked };
  }
}

/** 任何失败都只写说明，书桌照常进入 ready。返回是否新建了链接。 */
async function linkKnowledge(run: ExpandRun, plan: DeskPlan): Promise<boolean> {
  const { deps } = run;
  const note = noteOn(run, plan);
  try {
    const pool = findPool(deps.registry.read(), run.pool.id);
    const adapter = adapterFor(deps, pool);
    if (adapter === null) return false;
    if (run.maestroIssue !== undefined) {
      note("skipped", `未链接知识：${run.maestroIssue}。本次不再重试，请稍后对该编号执行一次「新建工作区」`);
      return false;
    }
    // 排队执行，避免两个 job 同时初始化主书桌
    const { warnings, added, unusable } = await deps.poolQueue.run(`knowledge:${pool.id}`, () => adapter.setupDesk({
      mainDeskPath: path.join(pool.rootDir, pool.mainDeskName), deskPath: plan.path, sources: pool.knowledgeSources ?? [],
    }));
    run.maestroIssue = unusable;
    if (added.length > 0) note("done", `已链接知识：${added.join("、")}`);
    for (const message of warnings) note("skipped", message);
    return added.length > 0;
  } catch (error) {
    note("skipped", `未链接知识：${errorText(error)}`);
    return false;
  }
}

// ---- 模板与本地配置 ----

async function copyTemplates(run: ExpandRun, plan: DeskPlan): Promise<void> {
  const { pool, forceOverwrite } = run;
  const note = noteOn(run, plan);
  const repoNames = pool.repos.map(({ name }) => name);
  const files: Record<"copied" | "same" | "source_missing" | "different", string[]> = { copied: [], same: [], source_missing: [], different: [] };
  for (const relativePath of new Set(pool.syncFiles)) {
    const state = await syncTemplate({ mainDesk: path.join(pool.rootDir, pool.mainDeskName), deskPath: plan.path, repoNames, relativePath });
    if ("message" in state) note(state.kind, state.message);
    else files[state.kind].push(relativePath);
  }
  const summary = [
    ...(files.copied.length > 0 ? [`已复制根目录文件 ${files.copied.join("、")}`] : []),
    ...(files.source_missing.length > 0 ? [`主工作区中没有根目录文件 ${files.source_missing.join("、")}`] : []),
  ];
  if (summary.length > 0) note("done", summary.join("；"));
  if (files.different.length === 0) return;
  if (forceOverwrite) return overwriteTemplates(run, plan, files.different);
  for (const file of files.different) {
    note("skipped", `根目录文件 ${file} 与主工作区不同，未覆盖；需要覆盖时勾选「用主工作区的文件覆盖」，会先备份`);
  }
}

/** 全部备份成功之后才开始覆盖。 */
async function overwriteTemplates(run: ExpandRun, plan: DeskPlan, files: readonly string[]): Promise<void> {
  const { deps, pool, stamp } = run;
  const note = noteOn(run, plan);
  const backup = await createBackup({
    dataDir: deps.dataDir,
    poolId: pool.id,
    desk: plan.name,
    stamp,
    files: files.map((relativePath) => ({ source: path.join(plan.path, relativePath), relativePath })),
  });
  for (const relativePath of files) {
    if (!backup.ok) {
      note("failed", `备份失败，未覆盖 ${relativePath}：${backup.message}`);
      continue;
    }
    const written = await overwriteTemplate({ mainDesk: path.join(pool.rootDir, pool.mainDeskName), deskPath: plan.path, relativePath });
    note(written.ok ? "done" : "failed", written.ok ? `已备份并覆盖根目录文件 ${relativePath}` : written.message);
  }
}

/** 只处理已挂载的子仓；其余的仓重跑时再拷贝。 */
async function copyLocalFiles(run: ExpandRun, plan: DeskPlan, mounted: readonly string[]): Promise<void> {
  const { deps, pool } = run;
  const note = noteOn(run, plan);
  const repoNames = pool.repos.map(({ name }) => name);
  const copied: string[] = [];
  for (const value of new Set(pool.copyIgnoredFiles)) {
    let location: ReturnType<typeof assertCopyIgnoredPath>;
    try {
      location = assertCopyIgnoredPath(value, repoNames);
    } catch (error) {
      note("skipped", errorText(error));
      continue;
    }
    if (!mounted.includes(location.repo)) continue;
    const state = await copyIgnoredFile(deps, {
      mainRepo: mainRepoPath(pool, location.repo),
      deskRepo: path.join(plan.path, location.repo),
      relativePath: location.path,
    });
    if ("message" in state) note(state.kind, state.message);
    else if (state.kind === "copied") copied.push(value);
  }
  if (copied.length > 0) note("done", `已复制本地配置文件 ${copied.join("、")}`);
}
