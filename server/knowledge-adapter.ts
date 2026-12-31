// 可选的知识底座适配器。knowledgeEngine 不是 "maestro" 时没有适配器，不启动任何 maestro 进程。
// 链接一律只读：书桌写回主书桌时只在自己的知识库中查重，近似重复会直接入库（决策 43）。
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { KnowledgeSource } from "../shared/rpc";
import { comparePath } from "./paths";
import type { Checked, Done, MaestroResult, MaestroRunner, PoolConfig, ServerDeps } from "./types";

export interface KnowledgeAdapter {
  readonly id: "maestro" | "evolve";
  /** 建桌、补挂与续做时调用，可重复执行。不抛错。 */
  setupDesk(params: { mainDeskPath: string; deskPath: string; sources: KnowledgeSource[] }): Promise<SetupResult>;
  /** 主书桌与全部来源都链接正确时 linked 为 true。没有读到结果时抛错，不当作没有链接。 */
  getDeskKnowledgeStatus(
    params: { mainDeskPath: string; deskPath: string },
    options?: { deadline?: number },
  ): Promise<{ linked: boolean; detail?: string }>;
}

export interface SetupResult {
  warnings: string[];
  /** 本次新增的链接名。 */
  added: string[];
  /** maestro 找不到或超时的原因。有值时接着处理别的书桌只会同样失败或再等一次。 */
  unusable?: string;
}

export function adapterFor({ maestro }: Pick<ServerDeps, "maestro">, { knowledgeEngine, knowledgeSources = [] }: PoolConfig): KnowledgeAdapter | null {
  if (knowledgeEngine !== "maestro") return null;
  return {
    id: "maestro",
    setupDesk: (params) => setupDesk(maestro, params),
    getDeskKnowledgeStatus: ({ mainDeskPath, deskPath }, options) =>
      readStatus(maestro, deskPath, targetsOf(mainDeskPath, knowledgeSources), options?.deadline),
  };
}

// ---- 文件 ----

const WORKFLOW = ".workflow";
const EMPTY_STATE = '{"version":"3.0","status":"idle","sessions":[]}';

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 出现 codes 中的错误时为 null，其他错误照常抛出。 */
async function orNull<T>(action: Promise<T>, ...codes: Array<"ENOENT" | "ENOTDIR" | "EEXIST">): Promise<T | null> {
  try {
    return await action;
  } catch (error) {
    if (codes.some((code) => code === errorCode(error))) return null;
    throw error;
  }
}

const exists = async (target: string): Promise<boolean> => (await orNull(lstat(target), "ENOENT")) !== null;

// ---- 命令 ----

/** 可重复执行，已有的 ID 不变。 */
export async function initIdentity(maestro: MaestroRunner, dir: string, deadline?: number): Promise<Done> {
  return maestro.run(["workspace", "identity", "init"], { cwd: dir, deadline });
}

function parseOutput<T>(result: MaestroResult, command: string, schema: z.ZodType<T>): Checked<T> {
  if (!result.ok) return { ok: false, message: result.message };
  try {
    return { ok: true, value: schema.parse(JSON.parse(result.stdout)) };
  } catch {
    return { ok: false, message: `maestro ${command} 的输出无法识别` };
  }
}

const linksSchema = z.array(z.object({
  name: z.string(),
  resolvedPath: z.string(),
  valid: z.boolean(),
  error: z.string().optional(),
  repoId: z.string().nullish(),
  write: z.array(z.string()).default([]),
}));
type Link = z.infer<typeof linksSchema>[number];

async function listLinks(maestro: MaestroRunner, deskPath: string, deadline?: number): Promise<Checked<Link[]>> {
  return parseOutput(await maestro.run(["workspace", "list", "--json"], { cwd: deskPath, deadline }), "workspace list", linksSchema);
}

// ---- 链接 ----

interface Target extends KnowledgeSource { share: string }

const MAIN_LINK = "main";

/** 来源不共享规范：几份旧规范一起注入会超出子代理启动时能传的大小（决策 42）。 */
const targetsOf = (mainDeskPath: string, sources: readonly KnowledgeSource[]): Target[] => [
  { name: MAIN_LINK, path: mainDeskPath, share: "spec,knowhow,domain" },
  ...sources.map(({ name, path: sourcePath }) => ({ name, path: sourcePath, share: "knowhow,domain" })),
];

async function isSamePath(left: string, right: string): Promise<boolean> {
  const relation = await comparePath(left, right);
  return relation.ok && relation.value === "equal";
}

/** 链接指向别处或已失效时返回说明与做法，正常时为 null。重跑扩容只补上没有的链接，不改动已有的，所以要先解除。 */
async function linkProblem(link: Link, target: Target): Promise<{ problem: string; advice: string } | null> {
  const relink = `请在该工作区执行 maestro workspace unlink ${target.name}，再对该编号执行一次「新建工作区」`;
  if (!(await isSamePath(target.path, link.resolvedPath))) {
    return { problem: `${link.name} 已链接到 ${link.resolvedPath}`, advice: `应为 ${target.path}；${relink}` };
  }
  if (link.valid) return null;
  const problem = `${link.name} 的链接已失效（${link.error ?? "原因未知"}）`;
  // 目录都在而仍然失效的，是仓库标识变了（如执行过 reseed），只能重新链接
  const workflow = path.join(target.path, WORKFLOW);
  if ((await orNull(stat(workflow), "ENOENT", "ENOTDIR"))?.isDirectory()) return { problem, advice: relink };
  const orChange = target.name === MAIN_LINK ? "" : "；目录已移走或不再使用的，请在设置的「知识来源」中修改或删除";
  return { problem, advice: `请恢复 ${workflow}，恢复后链接自动生效，无需其他操作${orChange}` };
}

/** 只警告，不改动用户自己建立的链接。 */
async function existingWarnings(link: Link, target: Target): Promise<string[]> {
  const found = await linkProblem(link, target);
  if (found !== null) return [`${found.problem}，未改动`];
  if (link.write.length === 0) return [];
  return [
    `${link.name} 的链接带有写权限（${link.write.join("、")}），从工作区写入时不会在对方的知识库中查重；` +
      `请在该工作区执行 maestro workspace revoke ${link.name} --write ${link.write.join(",")}`,
  ];
}

async function setupDesk(
  runner: MaestroRunner,
  { mainDeskPath, deskPath, sources }: { mainDeskPath: string; deskPath: string; sources: KnowledgeSource[] },
): Promise<SetupResult> {
  const result: SetupResult = { warnings: [], added: [] };
  const { warnings, added } = result;
  const maestro: MaestroRunner = {
    async available() {
      const available = await runner.available();
      if (!available.ok) result.unusable = available.message;
      return available;
    },
    async run(args, options) {
      const outcome = await runner.run(args, options);
      if (outcome.timedOut) result.unusable = outcome.message;
      return outcome;
    },
  };
  try {
    const links = await prepareDesk(maestro, mainDeskPath, deskPath);
    if (!links.ok) {
      warnings.push(links.message);
      return result;
    }
    const targets = targetsOf(mainDeskPath, sources);
    const members = await membersOf(deskPath, links.value);
    for (const [left, right] of duplicatePairs(members)) {
      warnings.push(`${left.name} 与 ${right.name} 重复，该工作区中的 maestro 搜索会失败：${await duplicateAdvice(left, right, targets)}`);
    }
    for (const target of targets) {
      const existing = links.value.find(({ name }) => name === target.name);
      if (existing) {
        warnings.push(...(await existingWarnings(existing, target)));
        continue;
      }
      const member: Member = { name: target.name, path: target.path, repoId: await readRepoId(target.path) };
      const twin = await findTwin(members, member);
      if (twin) {
        warnings.push(`${target.name} 未链接：${await duplicateAdvice(member, twin, targets)}，再对该编号执行一次「新建工作区」`);
        continue;
      }
      const linked = await maestro.run(["workspace", "link", target.path, "--name", target.name, "--share", target.share], { cwd: deskPath });
      if (linked.ok) {
        added.push(target.name);
        members.push(member);
      } else warnings.push(`未链接 ${target.name}：${linked.message}`);
      if (linked.timedOut) break;
    }
    if (added.length > 0) warnings.push(...(await dropOldIndex(maestro, deskPath)));
  } catch (error) {
    warnings.push(`链接知识时出错：${errorText(error)}`);
  }
  return result;
}

// ---- 重复的仓库 ----
// 书桌自己与有效链接中有两个仓库标识相同时，该书桌中的 maestro search、load 与 search-daemon stop 都会失败；
// workspace link 只与书桌自己比较，不会拒绝，所以链接之前要自己判断。

/** 书桌自己，或一个有效的链接。 */
interface Member { name: string; path: string; repoId: string | null }

const DESK_MEMBER = "本工作区";

/** 只读。没有标识或读不出时为 null；内容不合法时 link 命令自己会失败并说明原因。 */
async function readRepoId(dir: string): Promise<string | null> {
  try {
    const manifest: unknown = JSON.parse(await readFile(path.join(dir, WORKFLOW, "repository.json"), "utf8"));
    return z.object({ repo_id: z.string() }).parse(manifest).repo_id;
  } catch {
    return null;
  }
}

async function membersOf(deskPath: string, links: readonly Link[]): Promise<Member[]> {
  return [
    { name: DESK_MEMBER, path: deskPath, repoId: await readRepoId(deskPath) },
    ...links.filter(({ valid }) => valid).map(({ name, resolvedPath, repoId = null }) => ({ name, path: resolvedPath, repoId })),
  ];
}

const hasSameId = (left: Member, right: Member): boolean => left.repoId !== null && left.repoId === right.repoId;

const duplicatePairs = (members: readonly Member[]): Array<[Member, Member]> =>
  members.flatMap((member, index) => members.slice(0, index).filter((earlier) => hasSameId(earlier, member)).slice(0, 1)
    .map((earlier): [Member, Member] => [earlier, member]));

/** 目录相同也算：旧目录可能还没有标识，以后补上时才会出错。 */
async function findTwin(members: readonly Member[], candidate: Member): Promise<Member | null> {
  for (const member of members) {
    if (hasSameId(member, candidate) || (await isSamePath(member.path, candidate.path))) return member;
  }
  return null;
}

/** 不属于当前设置的链接（用户手工建立的，或来源改名前的）可以去掉；两个都需要时只能让其中一个换标识。 */
async function duplicateAdvice(left: Member, right: Member, targets: readonly Target[]): Promise<string> {
  for (const { name, path: memberPath } of [right, left]) {
    const target = targets.find((item) => item.name === name);
    if (name === DESK_MEMBER || (target && (await isSamePath(target.path, memberPath)))) continue;
    return `已用名称 ${name} 链接了同一个仓库；请在该工作区执行 maestro workspace unlink ${name}`;
  }
  const reseed = "maestro workspace identity reseed --force";
  if ([left.name, right.name].includes(DESK_MEMBER)) return `它的仓库标识与本工作区相同，工作区的 .workflow 可能是复制来的；请在该工作区执行 ${reseed}`;
  return `${left.name} 与 ${right.name} 的仓库标识相同，可能是整目录复制的；请从设置中删除多余的来源，或在复制出来的目录执行 ${reseed}`;
}

// ---- 准备与收尾 ----

/** 不存在、为空，或能解析为对象。其他情况下 maestro 会当作没有链接，再用只含链接的内容覆盖整份文件。 */
async function isUsableConfig(file: string): Promise<boolean> {
  const text = await orNull(readFile(file, "utf8"), "ENOENT");
  if (!text) return true;
  try {
    const config: unknown = JSON.parse(text);
    return typeof config === "object" && config !== null && !Array.isArray(config);
  } catch {
    return false;
  }
}

/** 初始化主书桌与书桌，返回书桌已有的链接。 */
async function prepareDesk(maestro: MaestroRunner, mainDeskPath: string, deskPath: string): Promise<Checked<Link[]>> {
  const failed = (message: string): Checked<Link[]> => ({ ok: false, message: `未链接知识：${message}` });
  const available = await maestro.available();
  if (!available.ok) return failed(available.message);

  const mainWorkflow = path.join(mainDeskPath, WORKFLOW);
  if (!(await orNull(stat(mainWorkflow), "ENOENT"))?.isDirectory()) {
    return { ok: false, message: "主工作区没有 .workflow/，未链接知识；请先在主工作区初始化 Maestro" };
  }
  const deskWorkflow = path.join(deskPath, WORKFLOW);
  const entry = await orNull(lstat(deskWorkflow), "ENOENT");
  // 它可能就指向主书桌，继续下去会改写主书桌的配置
  if (entry !== null && !entry.isDirectory()) return failed("工作区的 .workflow 是 symlink 或不是目录，未改动");
  if (!(await isUsableConfig(path.join(deskWorkflow, "config.json")))) {
    return failed("工作区的 .workflow/config.json 不是合法的 JSON 对象（不能有注释与多余的逗号），链接会丢失其中的设置，未改动；修正后再对该编号执行一次「新建工作区」");
  }

  const mainIdentity = await initIdentity(maestro, mainDeskPath);
  if (!mainIdentity.ok) return failed(`主工作区初始化标识失败，${mainIdentity.message}`);

  // 只复制 project.md：repository.json 是仓库标识，config.json 含链接，复制后两张书桌会被当成同一个
  await orNull(mkdir(deskWorkflow), "EEXIST");
  if (await exists(path.join(mainWorkflow, "project.md"))) {
    await orNull(copyFile(path.join(mainWorkflow, "project.md"), path.join(deskWorkflow, "project.md"), constants.COPYFILE_EXCL), "EEXIST");
  }
  await orNull(writeFile(path.join(deskWorkflow, "state.json"), EMPTY_STATE, { flag: "wx" }), "EEXIST");

  const deskIdentity = await initIdentity(maestro, deskPath);
  if (!deskIdentity.ok) return failed(deskIdentity.message);
  const links = await listLinks(maestro, deskPath);
  return links.ok ? links : failed(links.message);
}

/** 搜索进程只在启动时读取链接，磁盘上的索引也不随链接更新，所以两者都要去掉。返回警告。 */
async function dropOldIndex(maestro: MaestroRunner, deskPath: string): Promise<string[]> {
  const stopped = await stopSearchDaemon(maestro, deskPath);
  if (!stopped.ok) return [`新的知识来源要等搜索进程退出后才能搜到：${stopped.message}`];
  await orNull(unlink(path.join(deskPath, WORKFLOW, "wiki-index.json")), "ENOENT");
  return [];
}

const MISSING_ADVICE = "请对该编号执行一次「新建工作区」；仍未链接的，结果中会说明原因";

/** detail 每行一个做法，做法相同的问题合在一行。 */
async function readStatus(maestro: MaestroRunner, deskPath: string, targets: readonly Target[], deadline?: number): Promise<{ linked: boolean; detail?: string }> {
  const links = await listLinks(maestro, deskPath, deadline);
  if (!links.ok) throw new Error(links.message);
  const problemsByAdvice = new Map<string, string[]>();
  const add = (problem: string, advice: string): void => void problemsByAdvice.set(advice, [...(problemsByAdvice.get(advice) ?? []), problem]);
  for (const target of targets) {
    const link = links.value.find(({ name }) => name === target.name);
    const found = link ? await linkProblem(link, target) : { problem: `未链接 ${target.name}`, advice: MISSING_ADVICE };
    if (found !== null) add(found.problem, found.advice);
  }
  for (const [left, right] of duplicatePairs(await membersOf(deskPath, links.value))) {
    add(`${left.name} 与 ${right.name} 重复，该工作区中的 maestro 搜索会失败`, await duplicateAdvice(left, right, targets));
  }
  if (problemsByAdvice.size === 0) return { linked: true };
  return { linked: false, detail: [...problemsByAdvice].map(([advice, problems]) => `${problems.join("；")}。${advice}`).join("\n") };
}

// ---- 搜索进程 ----

const POLL_MS = 100;
const SPAWNING_LIMIT_MS = 2_000;
const STOPPING_LIMIT_MS = 5_000;

async function waitGone(target: string, limitMs: number): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (await exists(target)) {
    if (Date.now() >= until) return false;
    await sleep(POLL_MS);
  }
  return true;
}

/** 返回 ok 时该目录已没有登记的搜索进程，可以删除索引或移动目录。没有登记时不启动 maestro。不抛错。 */
export async function stopSearchDaemon(maestro: MaestroRunner, deskPath: string): Promise<Done> {
  const daemonFile = path.join(deskPath, WORKFLOW, "search-daemon.json");
  try {
    // 刚执行过第一次搜索时进程还没有登记，此时 stop 找不到它
    await waitGone(path.join(deskPath, WORKFLOW, "search-daemon-spawning"), SPAWNING_LIMIT_MS);
    if (!(await exists(daemonFile))) return { ok: true };
    const stopped = await maestro.run(["search-daemon", "stop"], { cwd: deskPath });
    if (!stopped.ok) return { ok: false, message: stopped.message };
    return (await waitGone(daemonFile, STOPPING_LIMIT_MS)) ? { ok: true } : { ok: false, message: "搜索进程在 5 秒内没有退出" };
  } catch (error) {
    return { ok: false, message: errorText(error) };
  }
}

// ---- 经验 ----
// 只拼参数与解析输出。读不出、超时、格式不符一律返回 ok: false，绝不返回空数组。

export interface KnowledgeCandidate {
  id: string;
  target: "spec" | "knowhow";
  title: string;
  content: string;
  category: string | null;
  type: string | null; // 只有 knowhow 有；旧格式没有记录
  keywords: string[];
  sourceKind: string; // "manual" 为手动暂存，其余为任务结束时自动暂存
  action: string;
  status: string; // pending、promoting、promoted、rejected
  evidenceRefs: string[];
}

const LEDGER = "knowledge-delta.json";

const childNames = async (dir: string): Promise<string[]> => (await orNull(readdir(dir), "ENOENT", "ENOTDIR")) ?? [];
const sessionPath = (dir: string, ...parts: string[]): string => path.join(dir, WORKFLOW, "sessions", ...parts);
const isPresent = async (target: string): Promise<boolean> => (await orNull(lstat(target), "ENOENT", "ENOTDIR")) !== null;

/** Session 中的经验记录，写成相对它的路径：自己的一份，以及每个 Run 的一份。 */
async function ledgersOf(dir: string, sessionId: string): Promise<string[]> {
  const runs = (await childNames(sessionPath(dir, sessionId, "runs"))).map((name) => path.join("runs", name, LEDGER));
  const files = [LEDGER, ...runs];
  const found = await Promise.all(files.map((file) => isPresent(sessionPath(dir, sessionId, file))));
  return files.filter((_, index) => found[index]);
}

/**
 * 磁盘上的 Session。session list 会不报错地略过损坏与旧版的，所以要与它对照（E-28）。
 * 不含只建了一半的：session.json、经验记录与 Run 都没有，再次执行 session open 即可恢复。
 */
export async function sessionsOnDisk(dir: string): Promise<string[]> {
  const names = (await childNames(sessionPath(dir))).sort();
  const hasContent = await Promise.all(names.map(async (name) =>
    (await isPresent(sessionPath(dir, name, "session.json")))
    || (await isPresent(sessionPath(dir, name, LEDGER)))
    || (await childNames(sessionPath(dir, name, "runs"))).length > 0));
  return names.filter((_, index) => hasContent[index]);
}

export interface SessionLedgers { id: string; ledgers: string[] }

/** 其中有经验记录的。 */
export async function sessionsWithLedger(dir: string): Promise<SessionLedgers[]> {
  const names = await sessionsOnDisk(dir);
  const sessions = await Promise.all(names.map(async (id): Promise<SessionLedgers> => ({ id, ledgers: await ledgersOf(dir, id) })));
  return sessions.filter(({ ledgers }) => ledgers.length > 0);
}

const sessionsSchema = z.object({
  result: z.array(z.object({ session_id: z.string(), status: z.string() }).transform(({ session_id: id, status }) => ({ id, status }))),
});

export async function listSessions(maestro: MaestroRunner, dir: string, deadline?: number): Promise<Checked<Array<{ id: string; status: string }>>> {
  const sessions = parseOutput(await maestro.run(["session", "list", "--json"], { cwd: dir, deadline }), "session list", sessionsSchema);
  return sessions.ok ? { ok: true, value: sessions.value.result } : sessions;
}

const reviewSchema = z.object({
  ledger_count: z.number(),
  candidates: z.array(z.object({
    candidate_id: z.string(),
    target: z.enum(["spec", "knowhow"]),
    title: z.string(),
    content: z.string(),
    category: z.string().nullable(),
    source_kind: z.string(),
    action: z.string(),
    status: z.enum(["pending", "promoting", "promoted", "rejected"]),
    evidence_refs: z.array(z.string()),
    payload: z.object({ type: z.string().nullish(), keywords: z.array(z.string()).nullish() }).nullish(),
  }).transform((raw): KnowledgeCandidate => ({
    id: raw.candidate_id,
    target: raw.target,
    // 旧格式中自动暂存的标题可能以空格结尾，暂存时 Maestro 会去掉；不先去掉，同一条会被当成两条，而第二条无法暂存
    title: raw.title.trim(),
    content: raw.content,
    category: raw.category,
    type: raw.payload?.type ?? null,
    keywords: raw.payload?.keywords ?? [],
    sourceKind: raw.source_kind,
    action: raw.action,
    status: raw.status,
    evidenceRefs: raw.evidence_refs,
  }))),
});

/** unread 有值时，这个 Session 中还有没读到的经验，不能当作已经读全。 */
export type SessionReview = Checked<KnowledgeCandidate[]> & { unread?: string };

/**
 * review 找不到记录时不报错，只是少读，所以要与磁盘上的核对。known 为之前列出时已有的记录，其后消失的也算没读到。
 * 先列出再读，其间新增的只会使读到的更多。
 */
export async function reviewSession(
  maestro: MaestroRunner,
  dir: string,
  sessionId: string,
  deadline?: number,
  known: readonly string[] = [],
): Promise<SessionReview> {
  const expected = [...new Set([...known, ...(await ledgersOf(dir, sessionId))])];
  const review = parseOutput(await maestro.run(["knowledge", "review", sessionId, "--json"], { cwd: dir, deadline }), "knowledge review", reviewSchema);
  if (!review.ok) return review;
  const lostRuns = expected.filter((file) => file !== LEDGER).length - review.value.ledger_count;
  const isGone = expected.includes(LEDGER) && !(await isPresent(sessionPath(dir, sessionId, LEDGER)));
  const unread = [
    ...(lostRuns > 0 ? [`有 ${lostRuns} 个 Run 的知识未能读取（run.json 缺失或损坏，或在读取途中被移走）`] : []),
    ...(isGone ? [`有一份 ${LEDGER} 在读取途中消失，其中的知识未能读取`] : []),
  ];
  return { ok: true, value: review.value.candidates, ...(unread.length > 0 ? { unread: unread.join("；") } : {}) };
}

/** 参数相同时可重复执行。不带执行者时 Maestro 会拒绝（E-25）。 */
export async function openSession(maestro: MaestroRunner, mainDesk: string, id: string, deadline?: number): Promise<Done> {
  return maestro.run(["session", "open", "PolyDesk 待审核知识", "--id", id, "--participant", "polydesk", "--json"], { cwd: mainDesk, deadline });
}

/** evidence 是正文文件相对主书桌的路径，同时作为正文与证据。 */
export async function stageCandidate(
  maestro: MaestroRunner,
  mainDesk: string,
  { sessionId, evidence, candidate }: { sessionId: string; evidence: string; candidate: KnowledgeCandidate },
  deadline?: number,
): Promise<Done> {
  const { target, title, category, type, keywords } = candidate;
  const options = [
    ...(category ? ["--category", category] : []),
    ...(type ? ["--type", type] : []),
    ...(keywords.length > 0 ? ["--keywords", keywords.join(",")] : []),
  ];
  const args = [
    "knowledge", "stage", "--session", sessionId, "--content-file", evidence, "--evidence", `${evidence}:1`, "--action", "propose",
    ...options, "--json", target, "--", title,
  ];
  return maestro.run(args, { cwd: mainDesk, deadline });
}
