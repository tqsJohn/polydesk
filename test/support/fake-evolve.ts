// 假的 evolve 可执行脚本：只实现插件用到的两条命令，行为与输出照 0.14.1 的实测。提案库用 JSON 代替 SQLite。
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

type Behavior = "exit1" | "hang" | "garbage";
export interface FakeEvolve {
  path: string;
  /** 实际启动过的命令，按启动顺序。 */
  calls(): Promise<Array<{ cwd: string; args: string[]; ceiling?: string }>>;
  /** 之后参数（以空格连接）中含 match 的命令退出码为 1、一直不结束，或输出不能识别的内容；空字符串匹配全部命令。 */
  fail(match: string, behavior: Behavior): Promise<void>;
}

/** 放进脚本的部分，不能引用外面的变量。 */
const SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const line = args.join(" ");
fs.appendFileSync(LOG, JSON.stringify({ cwd: process.cwd(), args, ceiling: process.env.GIT_CEILING_DIRECTORIES }) + "\n");
const rule = JSON.parse(fs.readFileSync(RULES, "utf8")).find(({ match }) => line.includes(match));
const root = args[3];

/** 与真实行为相同：目录不存在、没有提案库时都是空清单，退出码为 0，也不建立提案库。 */
function changes() {
  const file = path.join(root, ".evolve", "closeout.db");
  console.log(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "[]");
}

function sync() {
  const dir = path.join(root, ".codegraph");
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of [[".gitignore", "*\n!.gitignore\n"], ["codegraph.db", "索引"], ["evolve-build.json", '{"state":"ready"}']]) fs.writeFileSync(path.join(dir, name), text);
  console.log('{"filesChecked":1}');
}

if (rule?.behavior === "hang") setInterval(() => undefined, 1000);
else if (rule?.behavior === "garbage") console.log("不是 JSON");
else if (rule?.behavior === "exit1") {
  console.error("Error: 模拟失败");
  process.exit(1);
} else if (line.startsWith("kb changes --root ")) changes();
else if (line.startsWith("code sync --root ")) sync();
else {
  console.error("Unknown command " + line);
  process.exit(2);
}
`;

export async function createFakeEvolve(root: string): Promise<FakeEvolve> {
  const file = path.join(root, "fake-evolve");
  const [log, rules] = [`${file}.calls.jsonl`, `${file}.rules.json`];
  const failures: Array<{ match: string; behavior: Behavior }> = [];
  await writeFile(rules, "[]");
  await writeFile(file, `#!${process.execPath}\nconst LOG = ${JSON.stringify(log)};\nconst RULES = ${JSON.stringify(rules)};\n${SCRIPT}`, { mode: 0o755 });
  return {
    path: file,
    async calls() {
      if (!existsSync(log)) return [];
      return (await readFile(log, "utf8")).split("\n").filter(Boolean).map((text) => JSON.parse(text) as { cwd: string; args: string[] });
    },
    async fail(match, behavior) {
      failures.unshift({ match, behavior }); // 后设的优先
      await writeFile(rules, JSON.stringify(failures));
    },
  };
}

/** 相当于在 dir 中执行过 evolve kb add，states 是各条提案的状态。 */
export async function seedProposals(dir: string, ...states: Array<"pending" | "applying" | "applied">): Promise<void> {
  await mkdir(path.join(dir, ".evolve"), { recursive: true });
  await writeFile(path.join(dir, ".evolve", "closeout.db"), JSON.stringify(states.map((state, index) => ({ id: String(index), entry: `entries/${index}`, state }))));
}

/** 在 dir 的 wiki/ 中写入条目，键为文件名。 */
export async function writeWiki(dir: string, entries: Record<string, string>): Promise<void> {
  await mkdir(path.join(dir, "wiki", "entries"), { recursive: true });
  for (const [name, text] of Object.entries(entries)) await writeFile(path.join(dir, "wiki", "entries", name), text);
}
