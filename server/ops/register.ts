// 注册、修改设置、手动接管与注销。只写 registry 与归属标记，不改动任何仓与书桌目录。
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  BlockedReason, DiscoveredRepo, KnowledgeSource, registerPoolRpc, RepoConfig, takeoverPoolRpc, unregisterPoolRpc,
} from "../../shared/rpc";
import { fetchWarnings } from "../git/fetch";
import { deskKey } from "../locks";
import { createOwner, overwriteOwner, readOwner, removeOwner } from "../owner";
import { comparePath } from "../paths";
import { DEFAULT_CACHE_DIR_NAMES, DEFAULT_SYNC_FILES } from "../registry";
import type { Checked, DeskLease, DeskLockHolder, OwnerState, PaseoApi, PoolConfig, RegistryFile, ServerDeps } from "../types";
import {
  assertCacheDirName, assertCopyIgnoredPath, assertDeskNamePart, assertKnowledgeSourceName, assertRelativePath, assertSyncFile,
  assertSyncFileLocations, InputError, reject,
} from "../validate";
import { summarizePool } from "./list";

type RegisterInput = RpcInput<typeof registerPoolRpc>;
type RegisterOutput = RpcOutput<typeof registerPoolRpc>;
type UnregisterOutput = RpcOutput<typeof unregisterPoolRpc>;

/** 注册、接管与注销都读写归属标记，全部串行。 */
const QUEUE_KEY = "register";
const DEFAULT_MAIN_DESK = "work1";
const DEFAULT_DESK_PREFIX = "work";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// ---- 共用检查 ----

interface WriteBlock { reason: BlockedReason; warnings: string[] }

async function checkGit(deps: ServerDeps): Promise<WriteBlock | null> {
  const { supported, text } = await deps.runner.version();
  return supported ? null : { reason: "git_too_old", warnings: [`需要 Git 2.38 或更高版本，当前为 ${text}`] };
}

async function checkWritable(deps: ServerDeps): Promise<WriteBlock | null> {
  return deps.registry.error() ? { reason: "registry_error", warnings: [] } : checkGit(deps);
}

/** 路径不存在时为 null；其他错误（如无权限）照常抛出，不当作不存在。 */
async function orMissing(reading: Promise<Stats>): Promise<Stats | null> {
  try {
    return await reading;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

const isDirectory = async (target: string): Promise<boolean> => (await orMissing(stat(target)))?.isDirectory() ?? false;
const hasGitEntry = async (directory: string): Promise<boolean> => (await orMissing(lstat(path.join(directory, ".git")))) !== null;

function assertAbsolute(rootDir: string): void {
  if (!path.isAbsolute(rootDir)) throw new InputError("项目根目录必须是绝对路径");
}

/** 不做 realpath：保存的是用户写的路径。 */
async function resolveRootDir(input: string): Promise<string> {
  const rootDir = path.resolve(input);
  if (!(await isDirectory(rootDir))) throw new InputError(`项目根目录不存在：${rootDir}`);
  return rootDir;
}

// ---- 发现子仓 ----

/** 可以作为子仓时返回它的 Git common dir。 */
async function checkSubrepo(deps: ServerDeps, repoDir: string): Promise<Checked<string>> {
  if (path.basename(repoDir).startsWith("-")) return { ok: false, message: "名称以 - 开头" };
  const toplevel = await deps.repo.checkToplevel(repoDir);
  return toplevel.ok ? deps.repo.commonDir(repoDir) : toplevel;
}

/**
 * 主书桌下的直接子目录中的 Git 仓，按名称排序。注册与扩容都只用这一条规则。
 * 同一张书桌的各子仓写同名的 rescue ref，所以共用 common dir 的只纳入一个，否则书桌不能复位与拆除。
 * saved 是已保存的子仓名，始终保留。
 */
export async function discoverRepos(
  deps: ServerDeps,
  mainDeskDir: string,
  saved: readonly string[],
): Promise<{ names: string[]; warnings: string[] }> {
  const [entries, realDeskDir] = await Promise.all([readdir(mainDeskDir, { withFileTypes: true }), realpath(mainDeskDir)]);
  // symlink 不是 isDirectory，不会跟随
  const directories = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const checked = await Promise.all(directories.map(async (name) => {
    const repoDir = path.join(mainDeskDir, name);
    return (await hasGitEntry(repoDir)) ? { name, commonDir: await checkSubrepo(deps, repoDir) } : null;
  }));
  const found = checked.filter((repo) => repo !== null);

  const usable = found.flatMap(({ name, commonDir }) => (commonDir.ok ? [{ name, commonDir: commonDir.value }] : []));
  /** 共用一个 common dir 的子仓中纳入哪一个：已保存的优先，其次是主仓本身，再按名称。 */
  const keeperOf = (commonDir: string): string => {
    const sharing = usable.filter((repo) => repo.commonDir === commonDir).map(({ name }) => name);
    return sharing.find((name) => saved.includes(name))
      ?? sharing.find((name) => commonDir === path.join(realDeskDir, name, ".git"))
      ?? sharing[0];
  };

  const names: string[] = [];
  const warnings: string[] = [];
  for (const { name, commonDir } of found) {
    const keeper = commonDir.ok ? keeperOf(commonDir.value) : null;
    if (!commonDir.ok) warnings.push(`${name} 未纳入：${commonDir.message}`);
    else if (keeper === name || saved.includes(name)) names.push(name);
    else warnings.push(`${name} 未纳入：它与 ${keeper} 共用同一个 Git 仓库，同时纳入会导致工作区无法重置或删除`);
  }
  return { names, warnings };
}

interface TrunkSources { chosen: ReadonlyMap<string, string>; saved: ReadonlyMap<string, string> }

/** 主干依次取用户选择的、已保存的、探测到的；都没有时由用户选择，不使用当前 HEAD。 */
async function readTrunk(deps: ServerDeps, mainRepo: string, name: string, { chosen, saved }: TrunkSources): Promise<{ ref: string | null; warnings: string[] }> {
  const selected = chosen.get(name);
  if (selected !== undefined) {
    const valid = await deps.repo.validateDefaultRef(mainRepo, selected);
    if (!valid.ok) throw new InputError(`仓库 ${name} 的基准分支无效：${valid.message}`);
    return { ref: selected, warnings: [] };
  }
  const existing = saved.get(name);
  if (existing === undefined) return { ref: await deps.repo.probeDefaultRef(mainRepo), warnings: [] };
  const commit = await deps.repo.resolveCommit(mainRepo, existing);
  if (!commit.ok) return { ref: existing, warnings: [`无法检查 ${name} 的基准分支 ${existing}：${commit.message}`] };
  return { ref: existing, warnings: commit.value === null ? [`${name} 的基准分支 ${existing} 已不存在，请重新选择`] : [] };
}

async function describeRepo(
  deps: ServerDeps,
  mainRepo: string,
  name: string,
  sources: TrunkSources,
  deadline: number,
): Promise<{ repo: DiscoveredRepo; warnings: string[] }> {
  const [candidates, submodules, trunk] = await Promise.all([
    deps.repo.listCandidateRefs(mainRepo),
    deps.repo.hasInitializedSubmodule(mainRepo, deadline),
    readTrunk(deps, mainRepo, name, sources),
  ]);
  const warnings = [...trunk.warnings];
  if (!candidates.ok) warnings.push(`无法读取 ${name} 的可选基准分支：${candidates.message}`);
  if (!submodules.ok) warnings.push(`无法检查 ${name} 是否含已初始化的 submodule：${submodules.message}`);
  if (submodules.ok && submodules.value) {
    warnings.push(`${name} 含已初始化的 submodule：可以正常使用，但含 submodule 的工作区不支持删除`);
  }
  if (trunk.ref !== null) warnings.push(...(await fetchWarnings(deps.runner, { mainRepo, defaultRef: trunk.ref })));
  return {
    repo: {
      name,
      defaultRef: trunk.ref ?? undefined,
      candidateRefs: candidates.ok ? candidates.value : [],
      hasSubmodules: submodules.ok && submodules.value,
    },
    warnings,
  };
}

// ---- 知识来源 ----

/** 只用来提示，所以读取失败（如 symlink 成环、无权限）也当作没有，不能让已经写入的注册与设置报错。 */
const hasWorkflow = (directory: string): Promise<boolean> => isDirectory(path.join(directory, ".workflow")).catch(() => false);

/** 返回规范化后的来源；不通过时抛 InputError。desks 是本系统的全部书桌目录，主书桌已有自己的链接，分身书桌的经验由收集流程处理。 */
async function checkSources(sources: readonly KnowledgeSource[], desks: readonly string[]): Promise<{ sources: KnowledgeSource[]; warnings: string[] }> {
  const checked: KnowledgeSource[] = [];
  const warnings: string[] = [];
  const isSame = async (name: string, left: string, right: string): Promise<boolean> => {
    const relation = await comparePath(left, right);
    if (!relation.ok) throw new InputError(`无法检查知识来源 ${name} 的目录：${relation.message}`);
    return relation.value === "equal";
  };
  for (const { name, path: input } of sources) {
    if (!path.isAbsolute(input)) throw new InputError(`知识来源 ${name} 的目录必须是绝对路径：${input}`);
    const target = path.resolve(input);
    if (!(await isDirectory(target))) throw new InputError(`知识来源 ${name} 的目录不存在：${target}`);
    for (const desk of desks) {
      if (await isSame(name, desk, target)) throw new InputError(`知识来源 ${name} 是本项目的工作区：${target}`);
    }
    for (const other of checked) {
      if (await isSame(name, other.path, target)) throw new InputError(`知识来源 ${name} 与 ${other.name} 是同一个目录`);
    }
    checked.push({ name, path: target });
    if (!(await hasWorkflow(target))) warnings.push(`知识来源 ${name} 的目录中没有 .workflow/ 或无法读取，在其中初始化 Maestro 之前不能链接`);
  }
  return { sources: checked, warnings };
}

type KnowledgeSettings = Pick<PoolConfig, "knowledgeEngine" | "knowledgeSources">;

/**
 * 链接只在建桌或重跑扩容时建立，插件不删除它们，所以改动对已有书桌的影响要告诉用户。换了目录的来源既算移除，也算新增；
 * 只改名称的要先去掉旧链接：同一个目录不能用两个名称链接，否则书桌中的 maestro 搜索会失败。
 */
function linkWarnings(before: KnowledgeSettings, { knowledgeEngine, knowledgeSources = [], mainDeskName, desks }: PoolConfig): string[] {
  const names = desks.map(({ name }) => name).filter((name) => name !== mainDeskName);
  if (names.length === 0) return [];
  const missingIn = (list: readonly KnowledgeSource[] = []) => (source: KnowledgeSource): boolean =>
    !list.some((item) => item.name === source.name && item.path === source.path);
  const removed = (before.knowledgeSources ?? []).filter(missingIn(knowledgeSources));
  const added = knowledgeSources.filter(missingIn(before.knowledgeSources));
  const isEnabled = knowledgeEngine === "maestro";
  const renamedTo = (source: KnowledgeSource): string | undefined => (isEnabled ? added.find((item) => item.path === source.path)?.name : undefined);
  const isRenamed = ({ path: target }: KnowledgeSource): boolean => removed.some((item) => item.path === target);
  const needsLink = isEnabled && (before.knowledgeEngine !== "maestro" || added.some((source) => !isRenamed(source)));
  const desksText = `已有工作区（${names.join("、")}）`;
  return [
    ...removed.map((source) => {
      const unlink = `maestro workspace unlink ${source.name}`;
      const next = renamedTo(source);
      return next === undefined
        ? `已有工作区上的链接不会自动删除，需要时在该工作区执行 ${unlink}`
        : `知识来源 ${source.name} 改名为 ${next}：${desksText}要先在工作区中执行 ${unlink}，再对其编号执行一次「新建工作区」，才会按新名称链接`;
    }),
    ...(needsLink ? [`${desksText}需要对其编号执行一次「新建工作区」才会链接`] : []),
  ];
}

// ---- 注册与修改设置 ----

function assertRegisterInput(input: RegisterInput): void {
  if (input.name.trim() === "") throw new InputError("项目名称不能为空");
  assertAbsolute(input.rootDir);
  if (input.mainDeskName !== undefined) assertDeskNamePart(input.mainDeskName, "主工作区目录名");
  if (input.deskPrefix !== undefined) assertDeskNamePart(input.deskPrefix, "工作区名称前缀");
  for (const name of input.cacheDirNames ?? []) assertCacheDirName(name);
  for (const value of input.syncFiles ?? []) assertSyncFile(value);
  for (const value of input.copyIgnoredFiles ?? []) assertRelativePath(value, "本地配置文件");
  const repoNames = (input.repos ?? []).map(({ name }) => name);
  const repeated = repoNames.find((name, index) => repoNames.indexOf(name) !== index);
  if (repeated !== undefined) throw new InputError(`repos 中的仓库 ${repeated} 重复`);
  const sourceNames = (input.knowledgeSources ?? []).map(({ name }) => name);
  sourceNames.forEach((name, index) => {
    assertKnowledgeSourceName(name);
    if (sourceNames.indexOf(name) !== index) throw new InputError(`知识来源 ${name} 重复`);
  });
}

/** 不能作为 ref 路径段的名称写不了 rescue ref，书桌将无法复位、拆除或新建分支。 */
async function assertNamesAsRef(deps: ServerDeps, { mainDeskName, deskPrefix }: RegisterInput): Promise<void> {
  const check = async (field: string, value: string | undefined, suffix = ""): Promise<void> => {
    if (value === undefined) return;
    const valid = await deps.repo.checkDeskNameAsRef(`${value}${suffix}`);
    if (!valid.ok) throw new InputError(valid.message);
    if (!valid.value) reject(field, value, "不能用在 Git 引用中，不要使用空格、~ ^ : ? * [ \\，不要以 . 开头或以 .lock 结尾");
  };
  await check("主工作区目录名", mainDeskName);
  await check("工作区名称前缀", deskPrefix, "1");
}

async function findPoolByRoot(deps: ServerDeps, rootDir: string): Promise<PoolConfig | undefined> {
  for (const pool of deps.registry.read().pools) {
    const relation = await comparePath(pool.rootDir, rootDir);
    // 当作不同的目录处理，可能会为同一目录再建一个池
    if (!relation.ok) throw new Error(`无法判断是否与已添加的「${pool.name}」是同一目录：${relation.message}`);
    if (relation.value === "equal") return pool;
  }
  return undefined;
}

function ownerWarning(owner: Exclude<OwnerState, { kind: "own" }>): string {
  if (owner.kind === "other") {
    return `该目录由另一个 PolyDesk 管理（归属标识 ${owner.registryId}），确认对方不再使用后可以手动接管`;
  }
  return owner.kind === "unreadable" ? owner.message : "归属文件刚被删除，请重试";
}

/** 标记不存在时独占创建。返回创建与否，以及创建之后的归属。 */
async function claimOwner(rootDir: string, registryId: string): Promise<{ created: boolean; owner: OwnerState }> {
  if ((await createOwner(rootDir, registryId)) === "created") return { created: true, owner: { kind: "own" } };
  return { created: false, owner: await readOwner(rootDir, registryId) };
}

function newPoolId(pools: readonly PoolConfig[]): string {
  for (;;) {
    const id = `pool-${randomBytes(4).toString("hex")}`;
    if (!pools.some((pool) => pool.id === id)) return id;
  }
}

function addPool(deps: ServerDeps, input: RegisterInput, rootDir: string, repos: RepoConfig[]): (draft: RegistryFile) => string {
  const createdAt = deps.now().toISOString();
  const mainDeskName = input.mainDeskName ?? DEFAULT_MAIN_DESK;
  return (draft) => {
    const id = newPoolId(draft.pools);
    draft.pools.push({
      id,
      name: input.name.trim(),
      rootDir,
      mainDeskName,
      deskPrefix: input.deskPrefix ?? DEFAULT_DESK_PREFIX,
      repos,
      syncFiles: [...(input.syncFiles ?? DEFAULT_SYNC_FILES)],
      copyIgnoredFiles: input.copyIgnoredFiles ?? [],
      cacheDirNames: [...(input.cacheDirNames ?? DEFAULT_CACHE_DIR_NAMES)],
      knowledgeEngine: input.knowledgeEngine,
      knowledgeSources: input.knowledgeSources,
      desks: [{ index: 1, name: mainDeskName, state: "ready" }],
      createdAt,
      updatedAt: createdAt,
    });
    return id;
  };
}

const poolGone = (): InputError => new InputError("项目不存在，可能已被删除，请刷新页面");

/** 只更新传入的字段；repos 按 name 更新或追加，不移除没有列出的。 */
function updatePool(id: string, input: RegisterInput): (draft: RegistryFile) => void {
  return (draft) => {
    const pool = draft.pools.find((item) => item.id === id);
    if (!pool) throw poolGone();
    pool.syncFiles = input.syncFiles ?? pool.syncFiles;
    pool.copyIgnoredFiles = input.copyIgnoredFiles ?? pool.copyIgnoredFiles;
    pool.cacheDirNames = input.cacheDirNames ?? pool.cacheDirNames;
    pool.deskPrefix = input.deskPrefix ?? pool.deskPrefix;
    pool.knowledgeEngine = input.knowledgeEngine ?? pool.knowledgeEngine;
    pool.knowledgeSources = input.knowledgeSources ?? pool.knowledgeSources;
    for (const { name, defaultRef } of input.repos ?? []) {
      const saved = pool.repos.find((repo) => repo.name === name);
      if (saved) saved.defaultRef = defaultRef;
      else pool.repos.push({ name, defaultRef });
    }
  };
}

function fixedFieldWarnings(input: RegisterInput, pool: PoolConfig): string[] {
  const warnings: string[] = [];
  if (input.name.trim() !== pool.name) warnings.push(`项目名称不能修改，仍为 ${pool.name}`);
  if (input.mainDeskName !== undefined && input.mainDeskName !== pool.mainDeskName) {
    warnings.push(`主工作区目录名不能修改，仍为 ${pool.mainDeskName}`);
  }
  return warnings;
}

export async function registerPool(
  deps: ServerDeps,
  _paseo: PaseoApi,
  input: RpcInput<typeof registerPoolRpc>,
): Promise<RpcOutput<typeof registerPoolRpc>> {
  const deadline = Date.now() + 18_000; // 同步 RPC 的总预算不超过 20 秒
  const rejected = (blockedReason: BlockedReason, warnings: string[]): RegisterOutput => ({
    ok: false, discoveredRepos: [], needsDefaultRef: [], blockedReason, warnings,
  });
  assertRegisterInput(input);
  const blocked = await checkWritable(deps);
  if (blocked) return rejected(blocked.reason, blocked.warnings);
  await assertNamesAsRef(deps, input);
  const inputRoot = await resolveRootDir(input.rootDir);

  return deps.poolQueue.run(QUEUE_KEY, async () => {
    const { registryId } = deps.registry.read();
    const existing = await findPoolByRoot(deps, inputRoot);
    const rootDir = existing?.rootDir ?? inputRoot;
    const mainDesk = path.join(rootDir, existing?.mainDeskName ?? input.mainDeskName ?? DEFAULT_MAIN_DESK);
    if (!(await isDirectory(mainDesk))) throw new InputError(`主工作区不存在：${mainDesk}`);
    if (await hasGitEntry(mainDesk)) throw new InputError("主工作区根目录下存在 .git，它本身是一个 Git 仓库；请选择包含多个仓库的目录");

    const owner = await readOwner(rootDir, registryId);
    if (owner.kind === "other" || owner.kind === "unreadable") return rejected("not_owner", [ownerWarning(owner)]);

    const discovery = await discoverRepos(deps, mainDesk, existing?.repos.map(({ name }) => name) ?? []);
    if (discovery.names.length === 0) {
      throw new InputError(["主工作区中未找到 Git 仓库", ...discovery.warnings].join("；"));
    }
    const unknown = (input.repos ?? []).find(({ name }) => !discovery.names.includes(name));
    if (unknown) throw new InputError(`仓库 ${unknown.name} 不在主工作区中`);
    const toMap = (repos: readonly RepoConfig[] = []): Map<string, string> => new Map(repos.map(({ name, defaultRef }) => [name, defaultRef]));
    const sources = { chosen: toMap(input.repos), saved: toMap(existing?.repos) };
    const described = await Promise.all(
      discovery.names.map((name) => describeRepo(deps, path.join(mainDesk, name), name, sources, deadline)),
    );
    const discoveredRepos = described.map(({ repo }) => repo);
    const needsDefaultRef = discoveredRepos.filter(({ defaultRef }) => defaultRef === undefined).map(({ name }) => name);
    const warnings = [...discovery.warnings, ...described.flatMap((item) => item.warnings)];

    const repoNames = [...new Set([...discovery.names, ...sources.saved.keys()])];
    for (const value of input.copyIgnoredFiles ?? []) assertCopyIgnoredPath(value, repoNames);
    await assertSyncFileLocations(mainDesk, repoNames, input.syncFiles ?? existing?.syncFiles ?? DEFAULT_SYNC_FILES);
    const desks = existing?.desks.map(({ name }) => path.join(rootDir, name)) ?? [mainDesk];
    const checked = input.knowledgeSources && (await checkSources(input.knowledgeSources, desks));
    const settings = { ...input, knowledgeSources: checked?.sources };
    warnings.push(...(checked?.warnings ?? []));

    // 以上都没有写入任何内容
    if (!existing && needsDefaultRef.length > 0) return { ok: false, discoveredRepos, needsDefaultRef, warnings };
    // registryId 先落盘，否则标记写好后 registry 写入失败，下次启动会换一个 registryId，认不出自己的标记
    if (!existing) await deps.registry.mutate(() => undefined);
    const claimed = owner.kind === "missing" ? await claimOwner(rootDir, registryId) : { created: false, owner };
    if (claimed.owner.kind !== "own") return rejected("not_owner", [ownerWarning(claimed.owner)]);

    let poolId: string;
    if (existing) {
      if (claimed.created) warnings.unshift("归属文件缺失，已重新创建");
      warnings.push(...fixedFieldWarnings(input, existing));
      poolId = existing.id;
      await deps.registry.mutate(updatePool(poolId, settings));
    } else {
      const repos = discoveredRepos.flatMap(({ name, defaultRef }) => (defaultRef === undefined ? [] : [{ name, defaultRef }]));
      try {
        poolId = await deps.registry.mutate(addPool(deps, settings, rootDir, repos));
      } catch (error) {
        // 清理失败不能盖过原来的错误；留下的标记属于本插件，重新注册即可
        if (claimed.created) await removeOwner(rootDir).catch((cleanup: unknown) => console.warn(`无法删除归属文件：${errorText(cleanup)}`));
        throw error;
      }
    }
    const pool = requirePool(deps, poolId);
    if (pool.knowledgeEngine !== "maestro") await stopIndexing(deps, pool, "项目已不使用 Maestro，已停止");
    warnings.push(...linkWarnings(existing ?? {}, pool));
    const maestroDetected = (pool.knowledgeEngine !== "maestro" && (await hasWorkflow(mainDesk))) || undefined;
    const existed = existing !== undefined || undefined;
    return { ok: true, pool: await summarizePool(deps, pool, deadline), existed, discoveredRepos, needsDefaultRef, maestroDetected, warnings };
  });
}

// ---- 手动接管 ----

export async function takeoverPool(
  deps: ServerDeps,
  _paseo: PaseoApi,
  input: RpcInput<typeof takeoverPoolRpc>,
): Promise<RpcOutput<typeof takeoverPoolRpc>> {
  assertAbsolute(input.rootDir);
  const blocked = await checkWritable(deps);
  if (blocked) return { ok: false, blockedReason: blocked.reason };
  const rootDir = await resolveRootDir(input.rootDir);
  return deps.poolQueue.run(QUEUE_KEY, async () => {
    await deps.registry.mutate(() => undefined); // registryId 先落盘
    const { registryId } = deps.registry.read();
    const owner = await readOwner(rootDir, registryId);
    if (owner.kind === "own") return { ok: true };
    await overwriteOwner(rootDir, registryId);
    return { ok: true, previousRegistryId: owner.kind === "other" ? owner.registryId : undefined };
  });
}

// ---- 注销 ----

function requirePool(deps: ServerDeps, poolId: string): PoolConfig {
  const pool = deps.registry.read().pools.find((item) => item.id === poolId);
  if (!pool) throw poolGone();
  return pool;
}

/** 确认绑定当时列出的书桌；清单不同时重新要求确认。 */
function unconfirmedDesks(pool: PoolConfig, confirmed: readonly string[] = []): UnregisterOutput | null {
  const desks = pool.desks.map(({ name }) => name).filter((name) => name !== pool.mainDeskName);
  const expected = new Set(desks);
  const given = new Set(confirmed);
  if (desks.length === 0 || (expected.size === given.size && desks.every((name) => given.has(name)))) return null;
  return { ok: false, needsConfirm: ["desks_exist"], desks };
}

const deskHolders = (deps: ServerDeps, pool: PoolConfig): DeskLockHolder[] =>
  pool.desks.map(({ name }) => deps.deskLocks.holder(deskKey(pool.id, name))).filter((holder) => holder !== null);

const deskBusy = (holders: readonly DeskLockHolder[]): UnregisterOutput => ({
  ok: false, blockedReason: "desk_busy", activeJobId: holders.find(({ jobId }) => jobId !== undefined)?.jobId,
});

/** 索引不占工作区锁，所以要另行停止。 */
async function stopIndexing(deps: ServerDeps, { id, desks }: PoolConfig, reason: string): Promise<void> {
  await Promise.all(desks.map(({ name }) => deps.codeIndex.cancel(deskKey(id, name), reason)));
}

export async function unregisterPool(
  deps: ServerDeps,
  _paseo: PaseoApi,
  { poolId, confirmedDeskNames }: RpcInput<typeof unregisterPoolRpc>,
): Promise<RpcOutput<typeof unregisterPoolRpc>> {
  if (deps.registry.error()) return { ok: false, blockedReason: "registry_error" };
  return deps.poolQueue.run(QUEUE_KEY, async () => {
    const pool = requirePool(deps, poolId);
    const holders = deskHolders(deps, pool);
    if (holders.length > 0) return deskBusy(holders);
    const blocked = await checkGit(deps);
    if (blocked) return { ok: false, blockedReason: blocked.reason };
    const { registryId } = deps.registry.read();
    const owner = await readOwner(pool.rootDir, registryId);
    if (owner.kind === "other" || owner.kind === "unreadable") return { ok: false, blockedReason: "not_owner" };
    const pending = unconfirmedDesks(pool, confirmedDeskNames);
    if (pending) return pending;

    const leases: DeskLease[] = [];
    try {
      for (const { name } of pool.desks) {
        const lease = deps.deskLocks.tryAcquire(deskKey(poolId, name), { operation: "unregister", signature: "unregister" });
        if (!lease) return deskBusy(deskHolders(deps, pool)); // 其中自己取到的没有 jobId，不影响结果
        leases.push(lease);
      }
      // 取锁之前书桌清单可能已经变化
      const changed = unconfirmedDesks(requirePool(deps, poolId), confirmedDeskNames);
      if (changed) return changed;
      await deps.registry.mutate((draft) => {
        draft.pools = draft.pools.filter((item) => item.id !== poolId);
      });
      await stopIndexing(deps, pool, "项目已移除，已停止");
      // 重读一次：此前可能已被其他 PolyDesk 数据目录接管
      if ((await readOwner(pool.rootDir, registryId)).kind === "own") {
        await removeOwner(pool.rootDir).catch((error: unknown) => {
          throw new Error(`项目已移除，但无法删除归属文件：${errorText(error)}`);
        });
      }
      return { ok: true };
    } finally {
      for (const lease of leases) lease.release();
    }
  });
}
