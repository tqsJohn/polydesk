// 用真实的 evolve 核对假脚本没有覆盖的行为：复制之后能不能搜到、提到主书桌的提案能不能读到、索引建在哪里（规格 L530、L531、L551）。
// 用 POLYDESK_EVOLVE_PATH 指定可执行文件，没有指定时在 PATH 中查找。HOME 指向夹具的临时目录，不会读写本机的设置。
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdir, readdir, readFile, symlink } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentRules } from "../../client/logic/knowledge";
import { deskStatusRpc, type JobSnapshot, knowledgeInboxRpc, registerPoolRpc, removeDeskRpc, resetDeskRpc, syncWikiRpc } from "../../shared/rpc";
import { createHarness, type Harness } from "../support/harness";

function findEvolve(): string | null {
  const { POLYDESK_EVOLVE_PATH: chosen, PATH = "" } = process.env;
  if (chosen !== undefined) return chosen;
  for (const dir of PATH.split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, "evolve");
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // 不在这个目录，继续找下一个
    }
  }
  return null;
}

const evolvePath = findEvolve();
const SKIP_REASON = "没有设置 POLYDESK_EVOLVE_PATH，PATH 中也找不到 evolve，跳过真实 evolve 的用例";
if (evolvePath === null) console.warn(SKIP_REASON);

describe.skipIf(evolvePath === null)(evolvePath === null ? SKIP_REASON : "真实 evolve", () => {
  let harness: Harness;
  let poolId: string;
  const desk = (name: string): string => harness.deskPath(name);

  /** 在 cwd 的上级目录停止查找 Git 仓库，与插件建立索引时相同；Agent 自己执行的没有这个设置。 */
  function evolve(cwd: string, ...args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(evolvePath ?? "evolve", args, { cwd, env: { ...harness.fixture.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) }, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`evolve ${args.join(" ")}：${stdout}${stderr}`));
        else resolve(stdout);
      });
    });
  }
  /** 按给 Agent 的规则提交到主书桌，返回提案的编号。 */
  const propose = async (cwd: string, title: string, content: string): Promise<string> => {
    const output = await evolve(cwd, "kb", "add", "--root", desk("work1"), "--kind", "constraint", "--title", title, "--content", content, "--evidence", "frontend/a.ts:1");
    return (JSON.parse(output) as { id: string }).id;
  };
  const search = async (cwd: string, keyword: string): Promise<{ constraints: string[]; episodic: string[]; code: string }> => {
    const found = JSON.parse(await evolve(cwd, "search", keyword, "--mode", "context")) as { constraints: Array<{ title: string }>; episodic: Array<{ content: string }>; code: unknown[] };
    return { constraints: found.constraints.map(({ title }) => title), episodic: found.episodic.map(({ content }) => content), code: JSON.stringify(found.code) };
  };
  const inbox = () => harness.call(knowledgeInboxRpc, { poolId });
  const messages = ({ steps }: JobSnapshot): Array<string | undefined> => steps.map(({ message }) => message).filter((message) => message?.includes("Wiki"));
  async function reset(name: string): Promise<JobSnapshot> {
    const { heads } = await harness.call(resetDeskRpc, { workspaceDir: desk(name) });
    const { jobId } = await harness.call(resetDeskRpc, { workspaceDir: desk(name), confirmedHeads: heads.map(({ repo, headSha }) => ({ repo, headSha })) });
    return harness.waitJob(jobId ?? "");
  }

  beforeEach(async () => {
    harness = await createHarness({ repos: [{ name: "frontend" }], evolvePath: evolvePath ?? undefined });
    const output = await harness.call(registerPoolRpc, { name: "测试系统", rootDir: harness.fixture.rootDir, knowledgeEngine: "evolve" });
    if (!output.ok) throw new Error(JSON.stringify(output));
    poolId = output.pool?.id ?? "";
    await evolve(desk("work1"), "kb", "apply", await propose(desk("work1"), "First rule", "zebraquark gateways are limited"), "--root", desk("work1"));
  }, 60_000);
  afterEach(() => harness.cleanup());

  it("N-02 新书桌第一次检索就能搜到主书桌的 Wiki；从它提到主书桌、批准并同步之后，另一张书桌立即能搜到", async () => {
    const job = await harness.expand(2, 3);
    expect(job.status).toBe("succeeded");
    expect(messages(job)).toEqual(["已同步主工作区的 Wiki", "已同步主工作区的 Wiki"]);
    expect((await search(desk("work2"), "zebraquark")).constraints).toEqual(["First rule"]);

    const id = await propose(desk("work2"), "Second rule", "yakfusion needs a lock");
    expect(await inbox()).toMatchObject({ pending: 1, strays: [], outdated: [], warnings: [] });
    expect((await search(desk("work3"), "yakfusion")).constraints).not.toContain("Second rule");
    await evolve(desk("work1"), "kb", "apply", id, "--root", desk("work1"));
    expect(await inbox()).toMatchObject({ pending: 0, outdated: ["work2", "work3"] });
    expect(await harness.call(syncWikiRpc, { poolId })).toEqual({ synced: ["work2", "work3"], warnings: [] });
    expect((await search(desk("work3"), "yakfusion")).constraints).toContain("Second rule");
    expect((await harness.call(deskStatusRpc, { workspaceDir: desk("work3") })).wikiStatus).toEqual({ synced: true });
  }, 60_000);

  it("N-05 检索与建立索引之后，书桌的 wiki/ 仍与主书桌相同；重置之后 episodic 还在，并换上最新的 Wiki", async () => {
    await harness.expand(2, 2);
    await evolve(desk("work2"), "kb", "add", "--kind", "episodic", "quokka tip", "--session", "s-1");
    await search(desk("work2"), "zebraquark");
    expect(await inbox()).toMatchObject({ pending: 0, strays: [], outdated: [] });
    await evolve(desk("work1"), "kb", "apply", await propose(desk("work1"), "Second rule", "yakfusion needs a lock"), "--root", desk("work1"));
    expect(messages(await reset("work2"))).toEqual(["已同步主工作区的 Wiki"]); // 没有当作用户的改动
    expect(await search(desk("work2"), "quokka")).toMatchObject({ episodic: ["quokka tip"] });
    expect((await search(desk("work2"), "yakfusion")).constraints).toContain("Second rule");
  }, 60_000);

  it("N-03 没有写明主书桌的提案留在书桌自己的库中：页面与删除预检都能看到，删除之后在待清理目录中仍能读出", async () => {
    await harness.expand(2, 2);
    await harness.waitIndex();
    await evolve(desk("work2"), "kb", "add", "--kind", "constraint", "--title", "Stray rule", "--content", "x", "--evidence", "a:1");
    expect(await inbox()).toMatchObject({ pending: 0, strays: [{ place: "work2", pending: 1 }] });
    const checked = await harness.call(removeDeskRpc, { poolId, deskName: "work2" });
    expect(checked).toMatchObject({ ok: true, pendingNote: expect.stringContaining("work2 中有 1 条"), movedRootItems: [".evolve"] });
    const { jobId } = await harness.call(removeDeskRpc, {
      poolId, deskName: "work2", confirmedHeads: checked.heads.map(({ repo, headSha }) => ({ repo, headSha })), confirmStaleBase: true,
    });
    expect(await harness.waitJob(jobId ?? "")).toMatchObject({ status: "succeeded" });
    expect(existsSync(desk("work2"))).toBe(false);
    const [stowed] = await readdir(path.join(harness.fixture.rootDir, ".polydesk-quarantine"));
    const listed = await evolve(harness.fixture.root, "kb", "changes", "--root", path.join(harness.fixture.rootDir, ".polydesk-quarantine", stowed));
    expect(JSON.parse(listed)).toMatchObject([{ entry: "entries/stray-rule", state: "pending" }]);
  }, 60_000);

  it("新建之后索引建在书桌中，能搜到子仓的符号；外层 Git 仓库不受影响；再次更新时根目录没有多出文件", async () => {
    const outer = path.dirname(harness.fixture.rootDir);
    await harness.fixture.git(outer, "init", "--quiet");
    const repo = harness.fixture.mainRepo("frontend");
    await harness.fixture.commit(repo, "quokka.ts", "export function quokkaDispatcher(value: number): number {\n  return value + 1;\n}\n");
    await harness.fixture.git(repo, "push", "--quiet", "origin", "HEAD");
    await harness.expand(2, 2);
    await harness.waitIndex();
    expect(harness.deps.codeIndex.failedJob(harness.deps.registry.read().pools[0])).toBeUndefined();
    const index = await readdir(path.join(desk("work2"), ".codegraph"), { withFileTypes: true });
    expect(index.map(({ name }) => name)).toContain("codegraph.db");
    expect(index.every((entry) => entry.isFile())).toBe(true); // 删除书桌时只删除一层文件
    expect([".codegraph", ".evolve"].map((name) => existsSync(path.join(outer, name)))).toEqual([false, false]);
    expect((await search(desk("work2"), "quokkaDispatcher")).code).toContain("quokka.ts");
    expect((await readdir(desk("work2"))).sort()).toEqual([".codegraph", ".evolve", "frontend", "wiki"]);
  }, 60_000);

  it("主书桌的 wiki/ 是 symlink 时 evolve 搜不到也不报错，所以插件不接受它", async () => {
    await mkdir(desk("plain"));
    await symlink(path.join(desk("work1"), "wiki"), path.join(desk("plain"), "wiki"));
    expect((await search(desk("plain"), "zebraquark")).constraints).toEqual([]);
  }, 60_000);

  it("给 Agent 的规则中，修改已有条目的办法可用", async () => {
    await harness.expand(2, 2);
    const rules = agentRules(desk("work1"));
    expect(rules).toContain('evolve kb get "<条目 id>"');
    const [{ entry }] = JSON.parse(await evolve(desk("work2"), "kb", "changes", "--root", desk("work1"))) as Array<{ entry: string }>;
    expect(await evolve(desk("work2"), "kb", "get", entry, "--root", desk("work1"))).toContain("zebraquark gateways are limited");
    const updated = JSON.parse(await evolve(desk("work2"), "kb", "update", entry, "zebraquark gateways are limited to 5", "--root", desk("work1"), "--evidence", "frontend/a.ts:2"));
    expect(updated).toMatchObject({ entry, operation: "update", state: "pending" });
    expect(await inbox()).toMatchObject({ pending: 1 });
    expect(await readFile(path.join(desk("work1"), "wiki", `${entry}.md`), "utf8")).not.toContain("limited to 5"); // 审核之前不变
  }, 60_000);
});
