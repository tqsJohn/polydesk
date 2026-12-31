// 经验收集：把各处暂存的经验复制到主书桌的待审 Session，之后由主书桌的 Agent 整理、用户确认后入库。
// 只读来源；不判断内容，不入库，不结束待审 Session，也不删除文件。读不出一律算读取失败，不当作没有经验，也不报告收完。
// 同一系统的收集在 inbox:<poolId> 队列中串行，队列内不取书桌锁。Maestro 的参数与格式只在 server/knowledge-adapter.ts 中。
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  initIdentity, type KnowledgeCandidate, listSessions, openSession, reviewSession, type SessionLedgers, sessionsOnDisk, sessionsWithLedger,
  stageCandidate,
} from "./knowledge-adapter";
import type { Checked, DeskContext, Done, JobControl, PoolConfig, ServerDeps } from "./types";

/** 比上限（自动 60 秒、手动 10 分钟）早 5 秒，留给超时后终止进程。 */
const AUTO_LIMIT_MS = 55_000;
const MANUAL_LIMIT_MS = 595_000;
const FAILURES_SHOWN = 5;
const TIME_UP = "已超时，请再次点「收集知识」";

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isMissing = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(errorCode(error) ?? "");

/** 不存在时为 null，其他错误照常抛出，不当作不存在。 */
async function orMissing<T>(reading: Promise<T>): Promise<T | null> {
  try {
    return await reading;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** 抛出的错误也算没有成功。 */
async function asChecked<T extends { ok: boolean }>(action: () => Promise<T>): Promise<T | { ok: false; message: string }> {
  try {
    return await action();
  } catch (error) {
    return { ok: false, message: errorText(error) };
  }
}

// ---- 来源 ----

export interface CollectSource {
  /** 同时用作 step 的 desk 与旁注中的来源，所以不能与书桌同名。 */
  label: string;
  repo?: string;
  dir: string;
  accepts(candidate: KnowledgeCandidate): boolean;
}

const mainDeskDir = ({ rootDir, mainDeskName }: PoolConfig): string => path.join(rootDir, mainDeskName);
const isPending = ({ status }: KnowledgeCandidate): boolean => status === "pending";
/** 已在书桌内入库的也要收：它们只进入了那张书桌自己的知识库。 */
const isNotRejected = ({ status }: KnowledgeCandidate): boolean => status !== "rejected";
const isManual = ({ sourceKind }: KnowledgeCandidate): boolean => sourceKind === "manual";

function deskSources(pool: PoolConfig, deskName: string): CollectSource[] {
  const dir = path.join(pool.rootDir, deskName);
  return [
    { label: deskName, dir, accepts: deskName === pool.mainDeskName ? isPending : isNotRejected },
    ...pool.repos.map(({ name }) => ({ label: deskName, repo: name, dir: path.join(dir, name), accepts: isNotRejected })),
  ];
}

async function quarantineSources({ rootDir }: PoolConfig): Promise<CollectSource[]> {
  const dir = path.join(rootDir, ".polydesk-quarantine");
  const names = (await orMissing(readdir(dir))) ?? [];
  return names.sort().map((name) => ({ label: `待清理目录 ${name}`, dir: path.join(dir, name), accepts: isNotRejected }));
}

/** 旧目录中只收手动暂存且待审的（决策 50）。 */
export const legacySources = ({ knowledgeSources = [] }: PoolConfig): CollectSource[] =>
  knowledgeSources.map(({ name, path: dir }) => ({
    label: `知识来源 ${name}`, dir, accepts: (candidate) => isManual(candidate) && isPending(candidate),
  }));

/** 经 symlink 会读到别处，不算。无法判断的仍算来源，读取时会失败并说明原因。 */
async function hasWorkflow({ dir }: CollectSource): Promise<boolean> {
  try {
    return (await lstat(path.join(dir, ".workflow"))).isDirectory();
  } catch (error) {
    return !isMissing(error);
  }
}

async function withWorkflow(sources: CollectSource[]): Promise<CollectSource[]> {
  const found = await Promise.all(sources.map(hasWorkflow));
  return sources.filter((_, index) => found[index]);
}

async function allSources(pool: PoolConfig): Promise<CollectSource[]> {
  const desks = pool.desks.map(({ name }) => name).filter((name) => name !== pool.mainDeskName);
  return withWorkflow([
    ...[...desks, pool.mainDeskName].flatMap((name) => deskSources(pool, name)),
    ...(await quarantineSources(pool)),
    ...legacySources(pool),
  ]);
}

/** 直接写入、没有经过暂存的条目数，只是近似值；读不出时为 null，不提示。 */
async function countDirectEntries(dir: string): Promise<number | null> {
  const markdown = async (name: string): Promise<string[]> =>
    ((await orMissing(readdir(path.join(dir, ".workflow", name)))) ?? []).filter((file) => file.endsWith(".md"));
  try {
    const [knowhow, specs] = await Promise.all([markdown("knowhow"), markdown("specs")]);
    const texts = await Promise.all(specs.map((name) => readFile(path.join(dir, ".workflow", "specs", name), "utf8")));
    return knowhow.length + texts.reduce((sum, text) => sum + text.split("<spec-entry").length - 1, 0);
  } catch (error) {
    console.warn(`无法统计 ${dir} 中直接写入的条目`, error);
    return null;
  }
}

// ---- 待审区 ----

const INBOX_DIR = path.posix.join(".workflow", "polydesk-inbox");
const INBOX_ID = /^polydesk-inbox(-auto)?(?:-([2-9]|[1-9]\d+))?$/;
const EVIDENCE_KEY = /(?:^|\/)polydesk-inbox\/([0-9a-f]{64})\.md/;

/** 与来自哪张书桌无关：候选 ID 含仓库标识，不能用来去重（E-20）。 */
function candidateKey({ target, title, category, type, content }: KnowledgeCandidate): string {
  const kind = target === "spec" ? [category ?? "learning", type] : [category, type ?? "tip"];
  return createHash("sha256").update(JSON.stringify([target, title, ...kind, content])).digest("hex");
}

/** 只看候选引用的证据路径，不看证据文件是否存在：写了文件而暂存失败的，下次还要补上。 */
const evidenceKey = ({ evidenceRefs }: KnowledgeCandidate): string | null =>
  evidenceRefs.map((ref) => EVIDENCE_KEY.exec(ref)?.[1]).find((key) => key !== undefined) ?? null;

interface InboxSession { id: string; auto: boolean; open: boolean }
interface InboxEntry { sessionId: string; auto: boolean; key: string | null; pending: boolean }
interface InboxRecords { sessions: InboxSession[]; entries: InboxEntry[] }

export interface Inbox {
  /** pending 为其中的待审条数。 */
  sessions: Array<{ id: string; auto: boolean; open: boolean; pending: number }>;
  knownForManual: ReadonlySet<string>;
  knownForAuto: ReadonlySet<string>;
  pending: number;
  autoPending: number;
}

function summarize({ sessions, entries }: InboxRecords): Inbox {
  const keysOf = (isKnown: (entry: InboxEntry) => boolean): ReadonlySet<string> =>
    new Set(entries.flatMap((entry) => (entry.key !== null && isKnown(entry) ? [entry.key] : [])));
  const manualKeys = keysOf(({ auto }) => !auto);
  // 同一条在手动一类也有时，不再计入自动
  const waiting = entries.filter(({ auto, key, pending }) => pending && !(auto && key !== null && manualKeys.has(key)));
  return {
    sessions: sessions.map((session) => ({ ...session, pending: waiting.filter(({ sessionId }) => sessionId === session.id).length })),
    // 自动一类中还在待审的不算：用户之后手动记下的，要出现在手动一类里
    knownForManual: keysOf(({ auto, pending }) => !auto || !pending),
    knownForAuto: keysOf(() => true),
    pending: waiting.filter(({ auto }) => !auto).length,
    autoPending: waiting.filter(({ auto }) => auto).length,
  };
}

/** 任一待审 Session 或 dismissed.txt 读不出时整个失败：少读一条就会重复暂存，条数也不对。 */
async function readRecords({ maestro }: ServerDeps, pool: PoolConfig, deadline: number): Promise<Checked<InboxRecords>> {
  const mainDir = mainDeskDir(pool);
  // 先读磁盘再读列表，其间新建的不会误判为损坏
  const onDisk = (await sessionsOnDisk(mainDir)).filter((id) => INBOX_ID.test(id));
  const listed = await listSessions(maestro, mainDir, deadline);
  if (!listed.ok) return listed;
  const lost = onDisk.find((id) => !listed.value.some((session) => session.id === id));
  if (lost !== undefined) return { ok: false, message: `待审 Session ${lost} 已损坏或版本不符，Maestro 没有列出它` };

  const sessions = listed.value
    .filter(({ id }) => INBOX_ID.test(id))
    .map(({ id, status }): InboxSession => ({ id, auto: INBOX_ID.exec(id)?.[1] !== undefined, open: status === "open" }))
    .sort((left, right) => left.id.localeCompare(right.id, "en", { numeric: true }));
  const dismissedText = (await orMissing(readFile(path.join(mainDir, INBOX_DIR, "dismissed.txt"), "utf8"))) ?? "";
  const dismissed = new Set(dismissedText.split("\n").map((line) => line.trim()));
  const entries: InboxEntry[] = [];
  for (const { id: sessionId, auto } of sessions) {
    const review = await reviewSession(maestro, mainDir, sessionId, deadline);
    if (!review.ok || review.unread !== undefined) {
      return { ok: false, message: `待审 Session ${sessionId} 读取失败：${review.ok ? review.unread : review.message}` };
    }
    entries.push(...review.value.map((candidate) => ({
      sessionId, auto, key: evidenceKey(candidate), pending: isPending(candidate) && !dismissed.has(candidate.id),
    })));
  }
  return { ok: true, value: { sessions, entries } };
}

/** 只读。不抛错。 */
export async function readInbox(deps: ServerDeps, pool: PoolConfig, deadline: number): Promise<Checked<Inbox>> {
  const records = await asChecked(() => readRecords(deps, pool, deadline));
  return records.ok ? { ok: true, value: summarize(records.value) } : records;
}

/** 到时还没有结果就返回 late，不等它结束。 */
async function within<T>(working: Promise<T>, deadline: number, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([working, expired]).finally(() => clearTimeout(timer));
}

export const MAESTRO_OFF = "该项目未开启 Maestro，可在设置中选择知识引擎";

/** 不能收集也不能读取待审条数的原因；可用时为 null。不抛错。确认 maestro 可用时没有自己的限时，需要时由调用方给出 deadline。 */
export async function unavailableReason({ maestro }: ServerDeps, pool: PoolConfig, deadline?: number): Promise<string | null> {
  if (pool.knowledgeEngine !== "maestro") return MAESTRO_OFF;
  try {
    const workflow = await orMissing(stat(path.join(mainDeskDir(pool), ".workflow")));
    if (!workflow?.isDirectory()) return "主工作区没有 .workflow/，请先在主工作区初始化 Maestro";
  } catch (error) {
    return `无法读取主工作区的 .workflow/：${errorText(error)}`;
  }
  const checking = maestro.available();
  const available = deadline === undefined ? await checking : await within(checking, deadline, { ok: false, message: "Maestro 响应超时" });
  return available.ok ? null : available.message;
}

// ---- 写入 ----

/** 先写临时文件再改名，中途退出不会留下只写了一半的内容。 */
async function writeIfChanged(file: string, content: string): Promise<void> {
  if ((await orMissing(readFile(file, "utf8"))) === content) return;
  await writeFile(`${file}.tmp`, content);
  await rename(`${file}.tmp`, file);
}

const noteSourceSchema = z.object({
  desk: z.string(), repo: z.string().optional(), session: z.string(), candidateId: z.string(), status: z.string(), action: z.string(),
});
type NoteSource = z.infer<typeof noteSourceSchema>;

function parseNote(text: string): NoteSource[] | null {
  try {
    return z.object({ sources: z.array(noteSourceSchema) }).parse(JSON.parse(text)).sources;
  } catch {
    return null;
  }
}

/** 记下经验来自哪里，供整理时查看。返回警告，没有时为 null。 */
async function writeNote(file: string, head: { key: string; target: string; title: string }, origin: NoteSource): Promise<string | null> {
  const text = await orMissing(readFile(file, "utf8"));
  const saved = text === null ? [] : parseNote(text);
  const isSame = (item: NoteSource): boolean =>
    item.desk === origin.desk && item.repo === origin.repo && item.session === origin.session && item.candidateId === origin.candidateId;
  const sources = (saved ?? []).map((item) => (isSame(item) ? { ...item, status: origin.status } : item));
  if (!sources.some(isSame)) sources.push(origin);
  await writeIfChanged(file, `${JSON.stringify({ ...head, sources }, null, 2)}\n`);
  return saved === null ? `来源说明 ${path.basename(file)} 不能解析，已重写` : null;
}

// ---- 收集 ----

interface SourceResult {
  collected: number;
  /** 读不出的 Session 与没有暂存成功的经验。 */
  failures: string[];
  warnings: string[];
  /** 到时停止，还有没处理的。 */
  timedOut: boolean;
  /** 没有收集的、属于其他系统的待审 Session 数。 */
  foreign: number;
  /** 直接写入、没有经过暂存的近似条数；有没读到的内容时不统计。 */
  direct: number;
}

const isComplete = ({ failures, timedOut }: SourceResult): boolean => failures.length === 0 && !timedOut;

interface Collector { collect(source: CollectSource): Promise<SourceResult>; inbox(): Inbox }

/** 一次收集。逐条串行执行，只占 1 个 maestro 名额，另一个留给界面的查询。 */
function createCollector({ maestro }: ServerDeps, pool: PoolConfig, records: InboxRecords, deadline: number): Collector {
  const mainDir = mainDeskDir(pool);
  const inboxDir = path.join(mainDir, INBOX_DIR);
  const isExpired = (): boolean => Date.now() >= deadline;
  let inbox = summarize(records);
  let identity: Done | null = null;

  /** 可以暂存的待审 Session。已结束的不能再写，改用加后缀的新 Session（E-16）。 */
  async function openInbox(auto: boolean): Promise<Checked<string>> {
    const sameKind = records.sessions.filter((session) => session.auto === auto);
    const current = sameKind.find(({ open }) => open);
    if (current) return { ok: true, value: current.id };
    const last = Math.max(0, ...sameKind.map(({ id }) => Number(INBOX_ID.exec(id)?.[2] ?? 1)));
    const id = `polydesk-inbox${auto ? "-auto" : ""}${last === 0 ? "" : `-${last + 1}`}`;
    const opened = await openSession(maestro, mainDir, id, deadline);
    if (!opened.ok) return { ok: false, message: `待审 Session ${id} 创建失败：${opened.message}` };
    records.sessions.push({ id, auto, open: true });
    return { ok: true, value: id };
  }

  async function stage(key: string, candidate: KnowledgeCandidate): Promise<Done> {
    // 缺少仓库标识时，Maestro 会丢掉经验的类型而没有提示（E-29e）
    identity ??= await initIdentity(maestro, mainDir, deadline);
    if (!identity.ok) return { ok: false, message: `主工作区的仓库标识创建失败：${identity.message}` };
    const auto = !isManual(candidate);
    const session = await openInbox(auto);
    if (!session.ok) return session;
    const evidence = path.posix.join(INBOX_DIR, `${key}.md`);
    const staged = await stageCandidate(maestro, mainDir, { sessionId: session.value, evidence, candidate }, deadline);
    if (!staged.ok) return staged;
    records.entries.push({ sessionId: session.value, auto, key, pending: true });
    inbox = summarize(records);
    return { ok: true };
  }

  async function store(source: CollectSource, session: string, candidate: KnowledgeCandidate, result: SourceResult): Promise<void> {
    const { id: candidateId, target, title, content, status, action } = candidate;
    const key = candidateKey(candidate);
    const stored = await asChecked(async (): Promise<Done> => {
      await mkdir(inboxDir).catch((error: unknown) => {
        if (errorCode(error) !== "EEXIST") throw error;
      });
      // 已收集的也核对：证据被改动或删除后不能入库，重写后即可恢复（E-13）
      await writeIfChanged(path.join(inboxDir, `${key}.md`), content);
      if ((isManual(candidate) ? inbox.knownForManual : inbox.knownForAuto).has(key)) return { ok: true };
      const staged = await stage(key, candidate);
      if (staged.ok) result.collected += 1;
      return staged;
    });
    if (!stored.ok) {
      if (isExpired()) result.timedOut = true;
      else result.failures.push(`Session ${session} 的「${title}」未暂存：${stored.message}`);
      return;
    }
    const origin: NoteSource = { desk: source.label, repo: source.repo, session, candidateId, status, action };
    const warning = await writeNote(path.join(inboxDir, `${key}.json`), { key, target, title }, origin)
      .catch((error: unknown) => `「${title}」的来源说明没有写成：${errorText(error)}`);
    if (warning !== null) result.warnings.push(warning);
  }

  /** 以磁盘为准。磁盘上一个都没有时逐个读列表中的，以免 Maestro 改变目录结构后不报错地漏收。 */
  async function sessionsToRead(source: CollectSource): Promise<Checked<SessionLedgers[]>> {
    const onDisk = await sessionsWithLedger(source.dir);
    const listed = await listSessions(maestro, source.dir, deadline);
    if (!listed.ok) return listed;
    // 列出来源之后、轮到它之前，书桌可能已被拆除。没有 .workflow 时上面两步都不报错，所以读完再确认它一直都在
    if (!(await hasWorkflow(source))) return { ok: false, message: "它的 .workflow/ 已被移走（可能在待清理目录），未能读取，可再次收集" };
    return { ok: true, value: onDisk.length > 0 ? onDisk : listed.value.map(({ id }) => ({ id, ledgers: [] })) };
  }

  return {
    inbox: () => inbox,
    async collect(source) {
      const result: SourceResult = { collected: 0, failures: [], warnings: [], timedOut: false, foreign: 0, direct: 0 };
      const fail = (message: string): void => {
        if (isExpired()) result.timedOut = true;
        else result.failures.push(message);
      };
      const found = await asChecked(() => sessionsToRead(source));
      if (!found.ok) {
        fail(found.message);
        return result;
      }
      // 待审 Session 由它所在的主书桌整理。知识来源是另一个系统的主书桌时也不收：其中自动暂存的会混进手动一类，对方不要的会重新出现
      const sessions = found.value.filter(({ id }) => !INBOX_ID.test(id));
      if (source.dir !== mainDir) result.foreign = found.value.length - sessions.length;
      let promoted = 0;
      // 读一个就暂存它的候选，再读下一个，中途停止时已读的都已保存
      for (const { id, ledgers } of sessions) {
        if (isExpired()) result.timedOut = true;
        if (result.timedOut) return result;
        const review: Awaited<ReturnType<typeof reviewSession>> = await asChecked(() => reviewSession(maestro, source.dir, id, deadline, ledgers));
        if (!review.ok) {
          fail(`Session ${id} 读取失败：${review.message}`);
          continue;
        }
        if (review.unread !== undefined) result.failures.push(`Session ${id} ${review.unread}`);
        promoted += review.value.filter(({ status }) => status === "promoted").length;
        for (const candidate of review.value.filter((item) => source.accepts(item))) {
          if (isExpired()) result.timedOut = true;
          if (result.timedOut) return result;
          await store(source, id, candidate, result);
        }
      }
      // 主书桌的条目本来就在主书桌，不用提示；有没读的待审 Session 时，经它入库的会被误算进来
      if (isComplete(result) && source.dir !== mainDir && result.foreign === 0) result.direct = Math.max(0, ((await countDirectEntries(source.dir)) ?? 0) - promoted);
      return result;
    },
  };
}

type Collected = { ok: true; inbox: Inbox } | { ok: false; message: string; timedOut: boolean };

/**
 * 依次收集全部来源，处理完一个就调用 onResult；到时没有轮到的不调用。
 * 队列没有等待超时：到时还没轮到就作废并立即返回，轮到时不再执行。已经开始的等它自己结束再返回，
 * 所以调用方改动子仓时，这一次收集已不在读它；手动收集不取书桌锁，仍可能在读，途中消失的内容会算读取失败。
 */
async function runCollect(
  deps: ServerDeps,
  pool: PoolConfig,
  sources: readonly CollectSource[],
  deadline: number,
  events: { onStart?(source: CollectSource): void; onResult(source: CollectSource, result: SourceResult): void },
): Promise<Collected> {
  const late: Collected = { ok: false, message: "排队超时", timedOut: true };
  const turn = { started: false, abandoned: false };
  const collecting = deps.poolQueue.run(`inbox:${pool.id}`, async (): Promise<Collected> => {
    if (turn.abandoned || Date.now() >= deadline) return late;
    turn.started = true;
    const records = await asChecked(() => readRecords(deps, pool, deadline));
    if (!records.ok) return { ...records, timedOut: Date.now() >= deadline };
    const collector = createCollector(deps, pool, records.value, deadline);
    for (const source of sources) {
      if (Date.now() >= deadline) break;
      events.onStart?.(source);
      events.onResult(source, await collector.collect(source));
    }
    return { ok: true, inbox: collector.inbox() };
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abandoned = new Promise<Collected>((resolve) => {
    timer = setTimeout(() => {
      if (turn.started) return;
      turn.abandoned = true;
      resolve(late);
    }, Math.max(0, deadline - Date.now()));
  });
  return Promise.race([collecting, abandoned]).finally(() => clearTimeout(timer));
}

// ---- 结果的说明 ----

const countText = (collected: number, { pending, autoPending }: Inbox): string =>
  `已收集 ${collected} 条知识，待审 ${pending} 条，自动暂存 ${autoPending} 条`;

/** 按设计不收集的内容。 */
const leftText = ({ foreign, direct }: Pick<SourceResult, "foreign" | "direct">): string[] => [
  ...(foreign > 0 ? [`另有 ${foreign} 个待审 Session 属于其他项目，由该项目自行整理，未收集`] : []),
  ...(direct > 0 ? [`另有约 ${direct} 条直接写入的条目没有经过暂存，不会收集`] : []),
];

/** 全部列出会很长；处理好前几处之后再收集一次，会列出其余的。 */
const shorten = (messages: readonly string[]): string[] =>
  messages.length > FAILURES_SHOWN ? [...messages.slice(0, FAILURES_SHOWN), `等共 ${messages.length} 处`] : [...messages];

const total = (results: readonly SourceResult[], field: "collected" | "foreign" | "direct"): number =>
  results.reduce((sum, result) => sum + result[field], 0);

// ---- 自动收集 ----

/** 复位与拆除的 job 开头调用，在 fetch 与全部检查之前。不抛错，也不中止 job；没有收完只记为 skipped，之后可以手动补收。 */
export async function collectFromDesk(
  deps: ServerDeps,
  job: JobControl,
  { pool, desk }: DeskContext,
  /** retryNote 接在「补收」之后，写明哪些补收不到。 */
  options: { limitMs?: number; retryNote?: string } = {},
): Promise<void> {
  if (pool.knowledgeEngine !== "maestro") return;
  const deadline = Date.now() + (options.limitMs ?? AUTO_LIMIT_MS);
  const finish = (reason: string | null, ...details: string[]): void => {
    const lead = reason === null ? [] : [`知识未收集完：${reason}。之后可用「收集知识」补充收集${options.retryNote ?? ""}`];
    job.addDeskStep({ desk: desk.name, status: reason === null ? "done" : "skipped", message: [...lead, ...details].join("；") });
  };
  try {
    const sources = await withWorkflow(deskSources(pool, desk.name));
    if (sources.length === 0) return;
    const unavailable = await unavailableReason(deps, pool, deadline);
    if (unavailable !== null) return finish(unavailable);

    const results: SourceResult[] = [];
    const failures: string[] = [];
    const outcome = await runCollect(deps, pool, sources, deadline, {
      onResult({ repo }, result) {
        results.push(result);
        failures.push(...result.failures.map((message) => `${repo ?? "工作区根目录"}：${message}`));
      },
    });
    if (!outcome.ok) return finish(outcome.message);
    if (results.length < sources.length || results.some(({ timedOut }) => timedOut)) failures.push("时间已到");
    finish(
      failures.length === 0 ? null : shorten(failures).join("；"),
      countText(total(results, "collected"), outcome.inbox),
      ...leftText({ foreign: total(results, "foreign"), direct: total(results, "direct") }),
      ...shorten(results.flatMap(({ warnings }) => warnings)),
    );
  } catch (error) {
    finish(errorText(error));
  }
}

// ---- 手动收集 ----

type StepStatus = "done" | "skipped" | "failed";

function sourceStep(result: SourceResult): { status: StepStatus; message: string } {
  const { collected, failures, warnings, timedOut } = result;
  const details = [`已收集 ${collected} 条`, ...shorten(failures), ...(timedOut ? [TIME_UP] : []), ...leftText(result), ...shorten(warnings)];
  return { status: failures.length > 0 ? "failed" : timedOut ? "skipped" : "done", message: details.join("；") };
}

/** 收集全部来源，每个来源一条 step，最后在主书桌上写一条汇总。 */
export async function collectAll(deps: ServerDeps, job: JobControl, pool: PoolConfig, options: { limitMs?: number } = {}): Promise<void> {
  const deadline = Date.now() + (options.limitMs ?? MANUAL_LIMIT_MS);
  const sources = await allSources(pool);
  const keyOf = ({ label, repo }: CollectSource): { desk: string; repo?: string } => ({ desk: label, repo });
  for (const source of sources) job.step(keyOf(source), { status: "pending" });

  const results = new Map<CollectSource, SourceResult>();
  const outcome = await runCollect(deps, pool, sources, deadline, {
    onStart: (source) => job.step(keyOf(source), { status: "running" }),
    onResult(source, result) {
      results.set(source, result);
      job.step(keyOf(source), sourceStep(result));
    },
  });
  const conclude = (status: StepStatus, message: string): void => job.addDeskStep({ desk: pool.mainDeskName, status, message, isNote: true });

  const reason = outcome.ok || outcome.timedOut ? TIME_UP : "待审区读取失败，未收集";
  for (const source of sources.filter((item) => !results.has(item))) job.step(keyOf(source), { status: "skipped", message: reason });
  if (!outcome.ok) return conclude(outcome.timedOut ? "skipped" : "failed", `未收集：${outcome.message}`);

  const finished = [...results.values()];
  const counts = countText(total(finished, "collected"), outcome.inbox);
  const incomplete = sources.length - finished.filter(isComplete).length;
  if (incomplete === 0) return conclude("done", counts);
  conclude("skipped", `${counts}；有 ${incomplete} 个来源未收集完，原因见各来源，处理后请再次点「收集知识」`);
}
