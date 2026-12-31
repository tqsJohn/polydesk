// 用本机的 maestro 核对假脚本没有覆盖的行为：链接之后能不能搜到、只读链接能不能挡住写回（规格 L530、L534）。
// HOME 指向夹具的临时目录，不会读写本机的 ~/.maestro。
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_MAESTROIGNORE } from "../../server/code-index";
import { curateInstruction } from "../../server/curate-instruction";
import { stopSearchDaemon } from "../../server/knowledge-adapter";
import { deskStatusRpc, type JobSnapshot, type KnowledgeSource, registerPoolRpc } from "../../shared/rpc";
import { knowledgeCollectRpc, knowledgeInboxRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../support/harness";

function findMaestro(): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, "maestro");
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // 不在这个目录，继续找下一个
    }
  }
  return null;
}

// 插件要自己写明执行者，不能靠执行环境（E-25）；夹具的环境变量在建立时从这里复制
delete process.env.MAESTRO_ACTOR;

const maestroPath = findMaestro();
const SKIP_REASON = "PATH 中找不到 maestro，跳过真实 maestro 的用例";
if (maestroPath === null) console.warn(SKIP_REASON);

describe(maestroPath === null ? SKIP_REASON : "真实 maestro", () => {
  let harness: Harness;
  let old: KnowledgeSource;
  const desk = (name: string): string => harness.deskPath(name);

  /** 退出码非 0 时不抛错。 */
  function maestro(cwd: string, ...args: string[]): Promise<{ code: number | string; stdout: string; output: string }> {
    const env: NodeJS.ProcessEnv = { ...harness.fixture.env };
    for (const name of ["MAESTRO_HOME", "MAESTRO_PROJECT_ROOT", "MAESTRO_ROOT"]) delete env[name];
    return new Promise((resolve) => {
      execFile(maestroPath ?? "maestro", args, { cwd, env, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        resolve({ code: error ? (error.code ?? "被终止") : 0, stdout, output: stdout + stderr });
      });
    });
  }
  /** 标题要含英文：全是中文时 maestro 用时间（精确到分钟）作文件名，同一分钟的第二条会失败。 */
  async function addTip(cwd: string, title: string, keyword: string): Promise<void> {
    const added = await maestro(cwd, "knowhow", "add", "--type", "tip", "--title", title, "--content", `${keyword} 的说明`, "--keywords", keyword);
    if (added.code !== 0) throw new Error(added.output);
  }
  /** 搜到的知识的标题，不含 Maestro 自带的模板。 */
  async function search(cwd: string, keyword: string): Promise<string[]> {
    const { code, stdout, output } = await maestro(cwd, "search", keyword, "--json");
    if (code !== 0) throw new Error(output);
    return (JSON.parse(stdout) as { results: Array<{ source: string; name: string }> }).results
      .filter(({ source }) => source === "wiki").map(({ name }) => name);
  }
  const linkNames = async (cwd: string): Promise<string[]> =>
    (JSON.parse((await maestro(cwd, "workspace", "list", "--json")).stdout) as Array<{ name: string }>).map(({ name }) => name);

  const configure = async (knowledgeSources: KnowledgeSource[] = []): Promise<void> => {
    const output = await harness.call(registerPoolRpc, { name: "测试系统", rootDir: harness.fixture.rootDir, knowledgeEngine: "maestro", knowledgeSources });
    if (!output.ok) throw new Error(JSON.stringify(output));
  };
  const messages = ({ steps }: JobSnapshot): Array<string | undefined> => steps.filter(({ repo }) => repo === undefined).map(({ message }) => message);

  async function snapshot(dir: string): Promise<Record<string, string>> {
    const names = await readdir(dir, { recursive: true });
    return Object.fromEntries(await Promise.all(names.sort().map(async (name): Promise<[string, string]> => {
      const stats = await stat(path.join(dir, name));
      return [name, stats.isFile() ? `${stats.mtimeMs} ${await readFile(path.join(dir, name), "base64")}` : "目录"];
    })));
  }

  /** 搜索进程空闲 4 小时才退出，而且会在临时目录中写文件，所以要等它真正结束再清理。 */
  async function stopDaemon(cwd: string): Promise<void> {
    const file = path.join(cwd, ".workflow", "search-daemon.json");
    for (let waited = 0; existsSync(path.join(cwd, ".workflow", "search-daemon-spawning")) && waited < 10_000; waited += 100) await sleep(100);
    if (!existsSync(file)) return;
    const { pid } = JSON.parse(await readFile(file, "utf8")) as { pid: number };
    const stopped = await stopSearchDaemon(harness.deps.maestro, cwd);
    if (!stopped.ok) process.kill(pid, "SIGKILL");
    const isAlive = (): boolean => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    while (isAlive()) await sleep(50);
  }

  beforeEach(async () => {
    if (maestroPath === null) return;
    harness = await createHarness({ repos: [{ name: "frontend" }], maestroPath });
    old = { name: "old", path: path.join(harness.fixture.root, "old") };
    for (const dir of [desk("work1"), old.path]) await mkdir(path.join(dir, ".workflow"), { recursive: true });
    await writeFile(path.join(desk("work1"), ".workflow", "project.md"), "# 测试系统\n");
    await addTip(desk("work1"), "main tip", "zebraquark");
    await addTip(old.path, "old tip", "legacyphrase");
  });
  afterEach(async () => {
    if (maestroPath === null) return;
    await Promise.all([desk("work1"), desk("work2"), desk("work3"), old.path].map(stopDaemon));
    await harness.cleanup();
  });

  it.skipIf(maestroPath === null)("书桌面板对每种链接问题给出的做法，照做之后链接都恢复正常", async () => {
    await maestro(old.path, "workspace", "identity", "init"); // 链接时记下标识，之后换标识才会失效
    await configure([old]);
    await harness.expand(2, 2);
    const work2 = desk("work2");
    const other = path.join(harness.fixture.root, "other");
    await mkdir(path.join(other, ".workflow"), { recursive: true });
    const statusOf = async () => (await harness.call(deskStatusRpc, { workspaceDir: work2 })).knowledgeStatus;
    const unlink = () => maestro(work2, "workspace", "unlink", "old");
    /** 只重跑扩容修不好，detail 也不这样说。 */
    const expectStuck = async (detail: RegExp): Promise<void> => {
      expect((await statusOf())?.detail).toMatch(detail);
      await harness.expand(2, 2);
      expect((await statusOf())?.linked).toBe(false);
    };
    expect(await statusOf()).toEqual({ linked: true });

    await unlink();
    expect((await statusOf())?.detail).toMatch(/^未链接 old。请对该编号执行一次「新建工作区」/);
    await harness.expand(2, 2);
    expect(await statusOf()).toEqual({ linked: true });

    await unlink();
    await maestro(work2, "workspace", "link", other, "--name", "old", "--share", "knowhow");
    await expectStuck(/^old 已链接到 .*other。应为 .*old；请在该工作区执行 maestro workspace unlink old，再对该编号执行一次「新建工作区」$/);
    await unlink();
    await harness.expand(2, 2);
    expect(await statusOf()).toEqual({ linked: true });

    await rename(path.join(old.path, ".workflow"), path.join(old.path, "moved"));
    await expectStuck(/^old 的链接已失效（.*）。请恢复 .*old\/\.workflow，恢复后链接自动生效，无需其他操作/);
    await rename(path.join(old.path, "moved"), path.join(old.path, ".workflow"));
    expect(await statusOf()).toEqual({ linked: true });

    await maestro(old.path, "workspace", "identity", "reseed", "--force");
    await expectStuck(/^old 的链接已失效（.*mismatch.*）。请在该工作区执行 maestro workspace unlink old，再对该编号执行一次「新建工作区」$/);
    await unlink();
    await harness.expand(2, 2);
    expect(await statusOf()).toEqual({ linked: true });
  }, 60_000);

  it.skipIf(maestroPath === null)("N-02 新书桌第一次搜索就能搜到主书桌与来源的知识，之后主书桌新增的也立即能搜到", async () => {
    const before = await snapshot(old.path);
    await configure([old]);
    const job = await harness.expand(2, 2);
    expect(job.status).toBe("succeeded");
    expect(messages(job)).toContain("已链接知识：main、old");
    expect(await search(desk("work2"), "zebraquark")).toEqual(["main tip"]);
    expect(await search(desk("work2"), "legacyphrase")).toEqual(["old tip"]);
    await addTip(desk("work1"), "later tip", "yakfusion");
    expect(await search(desk("work2"), "yakfusion")).toEqual(["later tip"]);
    expect(await snapshot(old.path)).toEqual(before);
  });

  it.skipIf(maestroPath === null)("N-02 在 work2 加 --repo main 写回被拒绝，主书桌与 work3 都搜不到", async () => {
    await configure();
    expect((await harness.expand(2, 3)).status).toBe("succeeded");
    const written = await maestro(
      desk("work2"), "knowhow", "add", "--type", "tip", "--title", "written back", "--content", "wombatdrive 的说明", "--keywords", "wombatdrive", "--repo", "main",
    );
    expect(written.code).not.toBe(0);
    expect(written.output).toContain("does not grant write capability");
    for (const name of ["work1", "work3"]) {
      expect(await search(desk(name), "zebraquark")).toEqual(["main tip"]);
      expect(await search(desk(name), "wombatdrive")).toEqual([]);
    }
  });

  it.skipIf(maestroPath === null)("N-02 已搜索过的书桌补上来源后能搜到旧知识，来源目录不变；再执行一次不增加链接", async () => {
    await configure();
    await harness.expand(2, 2);
    expect(await search(desk("work2"), "legacyphrase")).toEqual([]);
    const before = await snapshot(old.path);
    await configure([old]);
    expect(messages(await harness.expand(2, 2))).toContain("已链接知识：old");
    expect(await search(desk("work2"), "legacyphrase")).toEqual(["old tip"]);
    await harness.expand(2, 2);
    expect(await linkNames(desk("work2"))).toEqual(["main", "old"]);
    expect(await snapshot(old.path)).toEqual(before);
  });

  it.skipIf(maestroPath === null)("N-02 用户已手工链接主书桌时，重跑扩容后仍能搜索；按提示去掉后链接为 main", async () => {
    await harness.registerPool();
    await harness.expand(2, 2);
    await mkdir(path.join(desk("work2"), ".workflow"));
    for (const [cwd, ...args] of [[desk("work1"), "identity", "init"], [desk("work2"), "link", desk("work1")]]) {
      expect((await maestro(cwd, "workspace", ...args)).code).toBe(0);
    }
    await configure();
    expect(messages(await harness.expand(2, 2))).toContain(
      "main 未链接：已用名称 work1 链接了同一个仓库；请在该工作区执行 maestro workspace unlink work1，再对该编号执行一次「新建工作区」",
    );
    expect(await linkNames(desk("work2"))).toEqual(["work1"]);
    expect(await search(desk("work2"), "zebraquark")).toEqual(["main tip"]);
    expect((await maestro(desk("work2"), "workspace", "unlink", "work1")).code).toBe(0);
    expect(messages(await harness.expand(2, 2))).toContain("已链接知识：main");
    expect(await search(desk("work2"), "zebraquark")).toEqual(["main tip"]);
  });

  it.skipIf(maestroPath === null)("N-02 来源是主书桌的副本时不链接它，书桌仍能搜索", async () => {
    expect((await maestro(desk("work1"), "workspace", "identity", "init")).code).toBe(0);
    const copy = { name: "copy", path: path.join(harness.fixture.root, "copy") };
    await cp(path.join(desk("work1"), ".workflow"), path.join(copy.path, ".workflow"), { recursive: true });
    await configure([copy]);
    expect(messages(await harness.expand(2, 2))).toEqual(expect.arrayContaining([
      "已链接知识：main", expect.stringMatching(/^copy 未链接：copy 与 main 的仓库标识相同/),
    ]));
    expect(await search(desk("work2"), "zebraquark")).toEqual(["main tip"]);
  });

  // ---- 收集与整理经验 ----

  const INBOX = "polydesk-inbox";
  interface Reviewed { candidate_id: string; title: string; status: string; promoted_id: string | null; matches: string[] }

  /** 退出码须为 0。 */
  async function succeed(cwd: string, ...args: string[]): Promise<string> {
    const { code, stdout, output } = await maestro(cwd, ...args);
    if (code !== 0) throw new Error(`maestro ${args.join(" ")}\n${output}`);
    return stdout;
  }
  /** 相当于在 cwd 中工作的 Agent 手动记下一条经验。 */
  async function stage(cwd: string, target: "spec" | "knowhow", title: string, content: string, session = "s1"): Promise<void> {
    await mkdir(path.join(cwd, ".workflow"), { recursive: true });
    await succeed(cwd, "session", "open", "需求", "--id", session, "--participant", "tester", "--json");
    const kind = target === "spec" ? ["--category", "coding"] : ["--type", "recipe"];
    await succeed(cwd, "knowledge", "stage", "--session", session, "--evidence", `.workflow/sessions/${session}/session.json:1`, ...kind, "--json", target, "--", title, content);
  }
  /** 整理指令中读取候选的命令；每次入库之前都要重新执行。 */
  async function review(session = INBOX): Promise<Reviewed[]> {
    const { candidates } = JSON.parse(await succeed(desk("work1"), "knowledge", "review", session, "--refresh", "--json")) as {
      candidates: Array<Omit<Reviewed, "matches"> & { reconciliation: { matches: Array<{ knowledge_id: string }> } | null }>;
    };
    return candidates.map(({ reconciliation, ...candidate }) => ({ ...candidate, matches: (reconciliation?.matches ?? []).map(({ knowledge_id: id }) => id) }));
  }
  async function candidateOf(title: string, session = INBOX): Promise<Reviewed> {
    const found = (await review(session)).find((candidate) => candidate.title === title);
    if (!found) throw new Error(`${session} 中没有「${title}」`);
    return found;
  }
  /** 照整理指令处理一条，返回命令的结果与处理后的候选。decision 省略时按 --candidate 入库。 */
  async function decide(title: string, decision: string[] = [], session = INBOX): Promise<{ code: number | string; candidate: Reviewed }> {
    const { candidate_id: id } = await candidateOf(title, session);
    const action = decision.length === 0 ? ["--candidate", id] : ["--resolve", id, "--as", ...decision, "--reason", "测试"];
    const { code } = await maestro(desk("work1"), "knowledge", "promote", session, ...action);
    return { code, candidate: await candidateOf(title, session) };
  }
  /** 整理指令中含 part 的命令，把 <…> 换成实际值后在主书桌照抄执行。 */
  async function follow(part: string, values: Record<string, string> = {}): Promise<{ code: number | string; stdout: string }> {
    const text = curateInstruction({ sessionIds: [INBOX] });
    const blocks = [...text.matchAll(/```sh\n([^]*?)\n```/g)].flatMap(([, block]) => block.split("\n"));
    const inline = [...text.replaceAll(/```sh\n[^]*?\n```/g, "").matchAll(/`([^`]+)`/g)].map(([, code]) => code);
    const template = [...blocks, ...inline].find((command) => command.includes(part));
    if (template === undefined) throw new Error(`整理指令中没有含「${part}」的命令`);
    const command = Object.entries({ "待审 Session": INBOX, ...values }).reduce((line, [name, value]) => line.replaceAll(`<${name}>`, value), template);
    expect(command).not.toMatch(/<[^<>|]*[^\x00-\x7f][^<>|]*>/); // 没有漏换的占位
    const env: NodeJS.ProcessEnv = { ...harness.fixture.env, MAESTRO_HOME: undefined, MAESTRO_PROJECT_ROOT: undefined, MAESTRO_ROOT: undefined };
    return new Promise((resolve) => {
      execFile("sh", ["-c", command], { cwd: desk("work1"), env, timeout: 30_000 }, (error, stdout, stderr) => {
        if (error) console.log(`${command}\n${stderr}`);
        resolve({ code: error ? (error.code ?? "被终止") : 0, stdout: stdout.trim() });
      });
    });
  }
  /** maestro search 列出的第一条的 ID，以及照整理指令换算出的 ID。 */
  async function lookUp(keyword: string): Promise<{ listed: string; id: string }> {
    const { results } = JSON.parse(await succeed(desk("work1"), "search", keyword, "--json")) as { results: Array<{ source: string; id: string }> };
    const listed = results.find(({ source }) => source === "wiki")?.id ?? "没有搜到";
    return { listed, id: (await follow("maestro wiki get", { "search 列出的 ID": listed })).stdout };
  }

  /** 主书桌先有一条知识，返回它的 ID。 */
  async function remember(target: "spec" | "knowhow", title: string, content: string): Promise<string> {
    await stage(desk("work1"), target, title, content, "prior");
    const { code, candidate } = await decide(title, [], "prior");
    if (code !== 0 || candidate.promoted_id === null) throw new Error(`「${title}」没有入库`);
    return candidate.promoted_id;
  }

  async function collect(): Promise<JobSnapshot> {
    const { jobId } = await harness.call(knowledgeCollectRpc, { poolId: harness.deps.registry.read().pools[0].id });
    if (jobId === undefined) throw new Error("收集没有启动");
    return harness.waitJob(jobId);
  }
  const inbox = () => harness.call(knowledgeInboxRpc, { poolId: harness.deps.registry.read().pools[0].id });
  const pending = async (): Promise<number | undefined> => (await inbox()).pending;

  it.skipIf(maestroPath === null)("N-05 根目录与子仓的经验收集后为 2 条，再次收集不增加；入库一条后为 1 条，work3 能搜到", async () => {
    await configure();
    await harness.expand(2, 3);
    await stage(desk("work2"), "knowhow", "root tip", "quokkaroot 的说明");
    await stage(path.join(desk("work2"), "frontend"), "spec", "-frontend rule", "quokkarule 的说明");
    // 上次建到一半就退出的待审 Session，再次建立时能恢复
    await mkdir(path.join(desk("work1"), ".workflow", "sessions", INBOX), { recursive: true });
    expect(await collect()).toMatchObject({ status: "succeeded" });
    expect(await inbox()).toMatchObject({ pending: 2, autoPending: 0, instruction: expect.stringContaining(`knowledge review ${INBOX} --refresh`) });
    expect(messages(await collect())).toContain("已收集 0 条知识，待审 2 条，自动暂存 0 条");
    expect(await pending()).toBe(2);
    const { code, candidate } = await decide("root tip");
    expect([code, candidate.status]).toEqual([0, "promoted"]);
    expect(candidate.promoted_id).toContain("-rcp-"); // 类型 recipe 没有丢失
    expect(await pending()).toBe(1);
    expect(await search(desk("work3"), "quokkaroot")).toEqual(["root tip"]);
  });

  it.skipIf(maestroPath === null)("N-05 Maestro 认不出的重复：写进 dismissed.txt 后不再计；按 unique 入库后可另行标记旧条目", async () => {
    await configure();
    await harness.expand(2, 2);
    // 正文分节，搜索列出的是其中一节
    const oldTip = await remember("knowhow", "retry failed uploads", "## Upload Symptom\n\n上传失败 quollone\n\n## Upload Fix\n\n再试三次");
    const oldSpec = await remember("spec", "module import order", "先第三方，后本地 numbatold");
    await stage(desk("work2"), "knowhow", "flaky network", "断线后把同一个文件多传几遍即可");
    await stage(desk("work2"), "knowhow", "backoff policy", "等待时间逐次加倍");
    await stage(desk("work2"), "spec", "sorted declarations", "依赖按字母排列");
    await collect();
    expect(await pending()).toBe(3);

    const repeated = await candidateOf("flaky network");
    expect(repeated).toMatchObject({ status: "pending", matches: [] });
    const refused = await decide("flaky network", ["supersede", "--target", oldTip]);
    expect(refused.code).not.toBe(0);
    expect(refused.candidate.status).toBe("pending");
    // 文件末尾原来没有换行
    const dismissed = path.join(desk("work1"), ".workflow", INBOX, "dismissed.txt");
    await writeFile(dismissed, "KDC-0000000000000000");
    for (const id of [repeated.candidate_id, "KDC-1111111111111111"]) expect((await follow("dismissed.txt; if", { "候选 ID": id })).code).toBe(0);
    expect(await readFile(dismissed, "utf8")).toBe(`KDC-0000000000000000\n${repeated.candidate_id}\nKDC-1111111111111111\n`);
    expect(await pending()).toBe(2);

    // 旧条目不在匹配结果中：照指令从 search 列出的 ID 查到旧 ID，再入库，最后标记旧条目
    for (const [title, target, keyword, old] of [["sorted declarations", "spec", "module import order", oldSpec], ["backoff policy", "knowhow", "quollone", oldTip]]) {
      const { listed, id } = await lookUp(keyword);
      expect(id).toBe(old);
      const { candidate_id: candidateId } = await candidateOf(title);
      expect((await follow("--refresh --json > /dev/null")).code).toBe(0);
      expect((await follow("--as unique --reason", { "候选 ID": candidateId, 理由: "测试" })).code).toBe(0);
      const [status, promotedId] = (await follow("select(.candidate_id ==", { "候选 ID": candidateId })).stdout.split("\n");
      expect(status).toBe("promoted");
      expect((await maestro(desk("work1"), target, "supersede", listed, "--by", promotedId)).code).toBe(1);
      expect((await follow(`maestro ${target} supersede`, { "旧 ID": id, "新 ID": promotedId })).code).toBe(0);
    }
    expect(await pending()).toBe(0);
    expect(await search(desk("work1"), "module import order")).not.toContain("module import order");
    expect(await succeed(desk("work1"), "load", "--type", "spec")).not.toContain("numbatold");
    expect(await search(desk("work1"), "quollone")).toContain("Upload Symptom");
  });

  it.skipIf(maestroPath === null)("N-05 匹配到的冲突：knowhow 可以并存，同标题的规范只能替换", async () => {
    await configure();
    await harness.expand(2, 2);
    const oldTip = await remember("knowhow", "cache eviction advice", "缓存满时先删最旧的");
    const oldSpec = await remember("spec", "timeout for requests", "请求超时设为 30 秒 numbatold");
    await stage(desk("work2"), "knowhow", "cache eviction advice", "不要删最旧的，应当先删最大的 wallabytip");
    await stage(desk("work2"), "spec", "timeout for requests", "请求不得设置超时 wallabyspec");
    await collect();
    expect((await candidateOf("cache eviction advice")).matches).toContain(oldTip);
    expect((await candidateOf("timeout for requests")).matches).toContain(oldSpec);
    const [count, file] = (await follow("mktemp")).stdout.split("\n");
    expect(count).toBe("2");
    const listed = (await follow("[0:30]", { 临时文件: file })).stdout;
    await rm(file);
    for (const part of [oldTip, oldSpec, "wallabytip", "wallabyspec", `.workflow/${INBOX}/`]) expect(listed).toContain(part);
    // --target 只认匹配结果中的 ID，不认 search 列出的
    const byListed = await decide("timeout for requests", ["supersede", "--target", (await lookUp("numbatold")).listed]);
    expect([byListed.code, byListed.candidate.status]).toEqual([1, "pending"]);

    const tip = await decide("cache eviction advice", ["related", "--target", oldTip]);
    expect([tip.code, tip.candidate.status]).toEqual([0, "promoted"]);
    const refused = await decide("timeout for requests", ["related", "--target", oldSpec]);
    expect([refused.code, refused.candidate.status]).toEqual([1, "pending"]);
    const spec = await decide("timeout for requests", ["supersede", "--target", oldSpec]);
    expect([spec.code, spec.candidate.status]).toEqual([0, "promoted"]);
    expect(await pending()).toBe(0);

    expect(await search(desk("work1"), "wallabytip")).toContain("cache eviction advice");
    expect(await search(desk("work1"), "wallabyspec")).toContain("timeout for requests");
    const knowhow = path.join(desk("work1"), ".workflow", "knowhow");
    const entries = await Promise.all((await readdir(knowhow)).map((name) => readFile(path.join(knowhow, name), "utf8")));
    const kept = entries.find((text) => text.includes("缓存满时先删最旧的"));
    expect(kept).toContain("lifecycleStatus: active");
    expect(kept).not.toContain("contested");
  });

  it.skipIf(maestroPath === null)("N-05 session.json 损坏、session list 不再列出的 Session，它的经验仍能收到", async () => {
    await configure();
    await harness.expand(2, 2);
    await stage(desk("work2"), "knowhow", "from broken session", "bandicoot 的说明", "broken");
    await stage(desk("work2"), "knowhow", "from good session", "potoroo 的说明", "good");
    await writeFile(path.join(desk("work2"), ".workflow", "sessions", "broken", "session.json"), "{ 不是 JSON");
    const listed = await succeed(desk("work2"), "session", "list", "--json");
    expect((JSON.parse(listed) as { result: Array<{ session_id: string }> }).result.map(({ session_id: id }) => id)).toEqual(["good"]);
    expect(messages(await collect())).toContain("已收集 2 条知识，待审 2 条，自动暂存 0 条");
    expect((await review()).map(({ title }) => title).sort()).toEqual(["from broken session", "from good session"]);
  });

  it.skipIf(maestroPath === null)("新建之后索引建在书桌中，能搜到子仓的符号；默认的 .maestroignore 与常量相同，已清理；外层 Git 仓库不受影响", async () => {
    const outer = path.dirname(harness.fixture.rootDir);
    await harness.fixture.git(outer, "init", "--quiet");
    const repo = harness.fixture.mainRepo("frontend");
    await harness.fixture.commit(repo, "quokka.ts", "export function quokkaDispatcher(value: number): number {\n  return value + 1;\n}\n");
    await harness.fixture.git(repo, "push", "--quiet", "origin", "HEAD");
    await configure();
    await harness.expand(2, 2);
    expect(harness.deps.codeIndex.failedJob(harness.deps.registry.read().pools[0])).toBeUndefined();
    expect(existsSync(path.join(desk("work2"), ".workflow", "kg", "maestro.db"))).toBe(true);
    expect(existsSync(path.join(desk("work2"), ".maestroignore"))).toBe(false);
    expect([existsSync(path.join(outer, ".workflow")), existsSync(path.join(outer, ".maestroignore"))]).toEqual([false, false]);
    const found = await maestro(desk("work2"), "search", "quokkaDispatcher", "--code", "--json");
    expect(found.output).toContain("quokka.ts");

    const plain = path.join(harness.fixture.root, "plain");
    await mkdir(path.join(plain, ".workflow"), { recursive: true });
    await harness.deps.maestro.run(["kg", "sync"], { cwd: plain });
    expect(await readFile(path.join(plain, ".maestroignore"), "utf8")).toBe(DEFAULT_MAESTROIGNORE);
  }, 60_000);
});
