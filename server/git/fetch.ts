// 插件唯一的 fetch 命令：远端由 defaultRef 得出，排除项由用户的 refspec 得出。
// 规则写错时，--prune 会删掉用户自己配置的远端 ref，所以规则都是纯函数，由对照表测试固定。
import { stat } from "node:fs/promises";
import path from "node:path";
import type { Checked, FetchOutcome, FetchPlan, FetchTarget, GitFetcher, GitRepo, GitRunner, KeyedQueue } from "../types";

const LOCAL_PREFIX = "refs/heads/";
/** 代码托管平台存放合并请求的命名空间，在远端是 refs/<名称>/…，不是分支。 */
const REVIEW_SOURCE = /^(pull|pulls|pull-requests|merge-requests|changes)\//;

const isLocalTrunk = ({ defaultRef }: FetchTarget): boolean => defaultRef.startsWith(LOCAL_PREFIX);
const trackingPrefix = (remote: string): string => `refs/remotes/${remote}/`;
const splitLines = (text: string): string[] => text.split(/\r?\n/).filter(Boolean);

// ---- 远端与排除项 ----

export function selectRemote(remotes: readonly string[], defaultRef: string): { ok: true; remote: string } | { ok: false; message: string } {
  const matched = remotes.filter((name) => defaultRef.startsWith(trackingPrefix(name)));
  if (matched.length !== 1) {
    return { ok: false, message: `基准分支 ${defaultRef} 对不上唯一的远端，请在设置中点「重新扫描仓库」，为该仓库重新选择基准分支` };
  }
  const [remote] = matched;
  const nested = remotes.find((name) => name.startsWith(`${remote}/`) || remote.startsWith(`${name}/`));
  if (nested !== undefined) {
    return { ok: false, message: `远端 ${remote} 与 ${nested} 互为路径前缀，无法判断远端 ref 属于哪一个` };
  }
  // 会被 git 当作选项
  if (remote.startsWith("-")) return { ok: false, message: `远端名 ${remote} 以 - 开头，插件不执行 fetch` };
  return { ok: true, remote };
}

/** 一条写向 refs/remotes/<remote>/<branch> 的 refspec；branch 可含 *。 */
interface Mapping {
  src: string;
  dst: string; // 已补全为 refs/remotes/…
  branch: string;
  sameBranch: boolean; // 来源就是远端的同名分支，与固定命令的写法一致
}

/** 去掉 + 并补全目标的简写；负向 refspec 与没有目标的返回 null。 */
function splitRefspec(refspec: string): { src: string; dst: string } | null {
  const spec = refspec.replace(/^\+/, "");
  const colon = spec.indexOf(":");
  if (spec.startsWith("^") || colon < 0) return null;
  return { src: spec.slice(0, colon), dst: spec.slice(colon + 1).replace(/^remotes\//, "refs/remotes/") };
}

/** 目标的通配范围比 refs/remotes/<remote>/ 更宽，如 refs/remotes/*：对不出它写入该远端的哪些分支。 */
function isWiderThanRemote(remote: string, refspec: string): boolean {
  const dst = splitRefspec(refspec)?.dst ?? "";
  const star = dst.indexOf("*");
  const prefix = trackingPrefix(remote);
  return star >= 0 && star < prefix.length && prefix.startsWith(dst.slice(0, star));
}

/** 没有映射的，以及写向别处的都返回 null。 */
function parseMapping(remote: string, refspec: string): Mapping | null {
  const spec = splitRefspec(refspec);
  if (!spec) return null;
  const { src, dst } = spec;
  const prefix = trackingPrefix(remote);
  const branch = dst.slice(prefix.length);
  if (!dst.startsWith(prefix) || branch === "") return null;
  // 来源写成 HEAD 时指远端的 HEAD，不是名为 HEAD 的分支
  const sameBranch = src !== "HEAD" && [`${LOCAL_PREFIX}${branch}`, `heads/${branch}`, branch].includes(src);
  return { src, dst, branch, sameBranch };
}

/**
 * 被排除的远端 ref 既不更新也不删除。
 * 不能改成附上用户的原 refspec：来源已删除、与同名分支重叠或被强推时，fetch 会一直失败。
 */
export function exclusionArgs(remote: string, refspecs: readonly string[]): string[] {
  return refspecs.flatMap((refspec) => {
    if (refspec.startsWith("^")) return [refspec];
    if (isWiderThanRemote(remote, refspec)) return [`^${LOCAL_PREFIX}*`]; // 连主干一起排除，因此不会执行 fetch
    const mapping = parseMapping(remote, refspec);
    return mapping && !mapping.sameBranch ? [`^${LOCAL_PREFIX}${mapping.branch}`] : [];
  });
}

/** patterns 是负向 refspec 或 refspec 的目标；ref 是完整的名称，Git 不用简写匹配负向 refspec。 */
export function isCovered(patterns: readonly string[], ref: string): boolean {
  return patterns.some((item) => {
    const pattern = item.replace(/^\^/, "");
    const star = pattern.indexOf("*");
    if (star < 0) return pattern === ref;
    const [head, tail] = [pattern.slice(0, star), pattern.slice(star + 1)];
    return ref.length >= head.length + tail.length && ref.startsWith(head) && ref.endsWith(tail);
  });
}

// ---- 命令 ----

async function findRemote(runner: GitRunner, { mainRepo, defaultRef }: FetchTarget, deadline?: number): Promise<Checked<string>> {
  const listed = await runner.run(["remote"], { cwd: mainRepo, class: "query", deadline });
  if (!listed.ok) return { ok: false, message: listed.message };
  const selected = selectRemote(splitLines(listed.stdout), defaultRef);
  return selected.ok ? { ok: true, value: selected.remote } : selected;
}

/** 基准分支所在的远端；基准是本地分支时为 null。 */
export async function trunkRemote(runner: GitRunner, target: FetchTarget, deadline?: number): Promise<Checked<string | null>> {
  return isLocalTrunk(target) ? { ok: true, value: null } : findRemote(runner, target, deadline);
}

/** 得出远端，并读取用户为它配置的 refspec。不联网。 */
async function readRemote(runner: GitRunner, target: FetchTarget): Promise<Checked<{ remote: string; refspecs: string[] }>> {
  const { mainRepo } = target;
  const found = await findRemote(runner, target);
  if (!found.ok) return found;
  const remote = found.value;
  // 退出码 1 表示没有配置 refspec
  const configured = await runner.run(["config", "--get-all", `remote.${remote}.fetch`], { cwd: mainRepo, class: "query", okExitCodes: [1] });
  if (!configured.ok) return { ok: false, message: configured.message };
  return { ok: true, value: { remote, refspecs: splitLines(configured.stdout) } };
}

/** 用户的 refspec 是否会更新 refs/remotes/<remote>/<branch>。单分支克隆的不会，git 不肯为它建立跟踪分支。 */
export async function canTrack(runner: GitRunner, target: FetchTarget, branch: string): Promise<Checked<boolean>> {
  const read = await readRemote(runner, target);
  if (!read.ok) return read;
  const { remote, refspecs } = read.value;
  const targets = refspecs.flatMap((refspec) => splitRefspec(refspec)?.dst ?? []);
  return { ok: true, value: isCovered(targets, `${trackingPrefix(remote)}${branch}`) };
}

async function planRemoteFetch(runner: GitRunner, target: FetchTarget): Promise<Exclude<FetchPlan, { kind: "skip" }>> {
  const read = await readRemote(runner, target);
  if (!read.ok) return { kind: "reject", message: read.message };
  const { remote, refspecs } = read.value;
  const exclusions = exclusionArgs(remote, refspecs);
  const trunk = target.defaultRef.slice(trackingPrefix(remote).length);
  // 此时 fetch 会成功，但主干不会更新
  if (isCovered(exclusions, `${LOCAL_PREFIX}${trunk}`)) {
    return { kind: "reject", message: `基准分支 ${target.defaultRef} 被该远端的 fetch 配置排除，插件不执行 fetch` };
  }
  return {
    kind: "run",
    remote,
    args: [
      "fetch", "--prune", "--no-prune-tags", "--no-tags", "--no-recurse-submodules", "--refmap=",
      remote, `+refs/heads/*:${trackingPrefix(remote)}*`, ...exclusions,
    ],
  };
}

export async function planFetch(runner: GitRunner, target: FetchTarget): Promise<FetchPlan> {
  return isLocalTrunk(target) ? { kind: "skip" } : planRemoteFetch(runner, target);
}

/** 注册时提示：合并请求的来源写成简写时，会被当作同名分支而得不到排除项（已知限制 M3）。 */
export async function fetchWarnings(runner: GitRunner, target: FetchTarget): Promise<string[]> {
  if (isLocalTrunk(target)) return [];
  const read = await readRemote(runner, target);
  if (!read.ok) return [];
  const { remote, refspecs } = read.value;
  return refspecs.flatMap((refspec) => {
    const mapping = parseMapping(remote, refspec);
    if (!mapping?.sameBranch || !REVIEW_SOURCE.test(mapping.src)) return [];
    const { src, dst } = mapping;
    return [`remote.${remote}.fetch 中的 ${refspec} 使用了来源简写，插件会把它当作同名分支，fetch 后 ${dst} 会被清理；请改写为 +refs/${src}:${dst}`];
  });
}

// ---- 执行与记录 ----

/** 本进程内对一个主干的 fetch 结果，key 为 common dir 与 defaultRef。 */
interface FetchRecord {
  last: "ok" | "failed";
  lastSuccess?: number; // 毫秒
}

/**
 * 一个 FETCH_HEAD 文件，key 为它的绝对路径。同一主仓以不同主干 fetch 时写的是同一个文件，所以不放在 FetchRecord 中。
 * git fetch 在连接远端之前就清空它，部分失败时也会写入内容，所以只认不是由插件失败的 fetch 留下的修改时间。
 */
interface FetchHead {
  file: string;
  fetching: boolean;
  starts: number; // 插件开始过的 fetch 次数
  baseline?: number; // 毫秒
  failedMtimeMs?: number;
}

const failed = (message: string): FetchOutcome => ({ status: "failed", message });
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** 文件不存在或读不到，都按没有记录处理。 */
const statOrNull = (file: string) => stat(file).catch(() => null);

async function refreshBaseline(head: FetchHead): Promise<void> {
  const { fetching, starts } = head;
  if (fetching) return;
  const found = await statOrNull(head.file);
  // 读取期间开始了 fetch：读到的可能是它写了一半的文件
  if (head.starts !== starts) return;
  if (found && found.size > 0 && found.mtimeMs !== head.failedMtimeMs) head.baseline = found.mtimeMs;
}

/** 正在进行的共用同一个结果；结束后即删除，下一次重新执行。 */
function share(running: Map<string, Promise<FetchOutcome>>, key: string, start: () => Promise<FetchOutcome>): Promise<FetchOutcome> {
  const current = running.get(key);
  if (current) return current;
  const outcome = start().finally(() => running.delete(key));
  running.set(key, outcome);
  return outcome;
}

export function createGitFetcher({ runner, repo, repoLocks, now }: {
  runner: GitRunner;
  repo: Pick<GitRepo, "commonDir">;
  repoLocks: KeyedQueue;
  now(): Date;
}): GitFetcher {
  const runningByPath = new Map<string, Promise<FetchOutcome>>();
  const runningByRepo = new Map<string, Promise<FetchOutcome>>();
  const records = new Map<string, FetchRecord>();
  const heads = new Map<string, FetchHead>();
  /** 最近一次 fetch 因为查不到 common dir 而失败的仓：没有 key 可以记入 records。 */
  const unlocated = new Set<string>();

  const pathKey = ({ mainRepo, defaultRef }: FetchTarget): string => `${path.resolve(mainRepo)}\0${defaultRef}`;
  const repoKey = (commonDir: string, { defaultRef }: FetchTarget): string => `${commonDir}\0${defaultRef}`;

  async function openFetchHead(mainRepo: string): Promise<Checked<FetchHead>> {
    const found = await runner.run(["rev-parse", "--path-format=absolute", "--git-path", "FETCH_HEAD"], { cwd: mainRepo, class: "query" });
    if (!found.ok) return { ok: false, message: found.message };
    const file = found.stdout.replace(/\r?\n$/, "");
    const head = heads.get(file) ?? { file, fetching: false, starts: 0 };
    heads.set(file, head);
    return { ok: true, value: head };
  }

  /** 持有主仓锁时调用。计划也在锁内做：排队期间用户可能改了 refspec。 */
  async function execute(target: FetchTarget): Promise<FetchOutcome> {
    const plan = await planRemoteFetch(runner, target);
    if (plan.kind === "reject") return failed(plan.message);
    const opened = await openFetchHead(target.mainRepo);
    if (!opened.ok) return failed(opened.message);
    const head = opened.value;
    await refreshBaseline(head);
    head.fetching = true;
    head.starts += 1;
    try {
      const result = await runner.run(plan.args, { cwd: target.mainRepo, class: "network" });
      if (result.ok) return { status: "fetched" };
      head.failedMtimeMs = (await statOrNull(head.file))?.mtimeMs;
      return failed(result.message);
    } finally {
      head.fetching = false;
    }
  }

  async function fetchRepo(commonDir: string, target: FetchTarget): Promise<FetchOutcome> {
    const key = repoKey(commonDir, target);
    const outcome = await repoLocks.run(commonDir, () => execute(target)).catch((error: unknown) => failed(errorText(error)));
    const last = outcome.status === "fetched" ? "ok" : "failed";
    records.set(key, { last, lastSuccess: last === "ok" ? now().getTime() : records.get(key)?.lastSuccess });
    return outcome;
  }

  async function locateAndFetch(target: FetchTarget): Promise<FetchOutcome> {
    const located = await repo.commonDir(target.mainRepo).catch((error: unknown): Checked<string> => ({ ok: false, message: errorText(error) }));
    if (!located.ok) {
      unlocated.add(pathKey(target));
      return failed(located.message);
    }
    unlocated.delete(pathKey(target));
    // 同一主仓可能有不同的路径写法，查到 common dir 后再合并一次
    return share(runningByRepo, repoKey(located.value, target), () => fetchRepo(located.value, target));
  }

  async function lastTime(target: FetchTarget): Promise<number | undefined> {
    const located = await repo.commonDir(target.mainRepo);
    if (!located.ok) return undefined;
    const lastSuccess = records.get(repoKey(located.value, target))?.lastSuccess;
    if (lastSuccess !== undefined) return lastSuccess;
    const opened = await openFetchHead(target.mainRepo);
    if (!opened.ok) return undefined;
    await refreshBaseline(opened.value);
    return opened.value.baseline;
  }

  async function isLastOk(target: FetchTarget): Promise<boolean> {
    if (unlocated.has(pathKey(target))) return false;
    const located = await repo.commonDir(target.mainRepo);
    return located.ok && records.get(repoKey(located.value, target))?.last === "ok";
  }

  const withRemote = (targets: readonly FetchTarget[]): FetchTarget[] => targets.filter((target) => !isLocalTrunk(target));

  return {
    fetch(target) {
      if (isLocalTrunk(target)) return Promise.resolve({ status: "skipped" });
      // 登记之前不能有 await，否则同时发起的多个调用会各自执行一次
      return share(runningByPath, pathKey(target), () => locateAndFetch(target));
    },
    async lastFetchAt(targets) {
      const times = await Promise.all(withRemote(targets).map(lastTime));
      const known = times.filter((time) => time !== undefined);
      if (known.length === 0 || known.length < times.length) return undefined;
      return new Date(Math.min(...known)).toISOString();
    },
    async isFresh(targets) {
      return (await Promise.all(withRemote(targets).map(isLastOk))).every(Boolean);
    },
  };
}
