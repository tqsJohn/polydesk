import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { KnowledgeSource, PoolSummary, registerPoolRpc } from "../../shared/rpc";
import { blockedText, type Problem } from "./messages";

/** 三个列表与知识来源在表单中是多行文字，每行一项。 */
export interface PoolForm {
  name: string;
  rootDir: string;
  mainDeskName: string;
  deskPrefix: string;
  syncFiles: string;
  copyIgnoredFiles: string;
  cacheDirNames: string;
  knowledgeEngine: "none" | "maestro";
  /** 每行 <名称>=<绝对路径>。只在引擎为 maestro 时显示、检查与提交。 */
  knowledgeSources: string;
}

/** 由用户加入主书桌的 AGENTS.md，插件不改模板。 */
export const AGENT_RULE_LINE = "值得复用的知识用 `maestro knowledge stage` 暂存在当前工作区，不要用 `maestro knowhow add` 或 `maestro spec add` 直接写入，也不要自行写到主工作区；每条都用 `--evidence` 写明依据（如 `文件:行号`），不写会报错；在主工作区暂存时，还要用 `--session` 写明自己的 Session。暂存的知识在重置或删除工作区时由 PolyDesk 收集。";

const LISTS = ["syncFiles", "copyIgnoredFiles", "cacheDirNames"] as const;

const toLines = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter((line) => line !== "");

const sourceLine = ({ name, path }: KnowledgeSource): string => `${name}=${path}`;

/** 名称中不会有等号，所以按第一个等号拆分。名称与路径是否可用由服务端判断。 */
export function parseSources(text: string): { ok: true; sources: KnowledgeSource[] } | { ok: false; message: string } {
  const sources: KnowledgeSource[] = [];
  for (const line of toLines(text)) {
    const [, name, path] = /^([^=]*)=(.*)$/.exec(line)?.map((part) => part.trim()) ?? [];
    if (!name || !path) return { ok: false, message: `知识来源的格式应为 <名称>=<绝对路径>，以下一行不符合：${line}` };
    sources.push({ name, path });
  }
  return { ok: true, sources };
}

/** pool 为 null 时是注册用的空表单。 */
export function poolForm(pool: PoolSummary | null): PoolForm {
  return {
    name: pool?.name ?? "",
    rootDir: pool?.rootDir ?? "",
    mainDeskName: pool?.mainDeskName ?? "",
    deskPrefix: pool?.deskPrefix ?? "",
    syncFiles: pool?.syncFiles.join("\n") ?? "",
    copyIgnoredFiles: pool?.copyIgnoredFiles.join("\n") ?? "",
    cacheDirNames: pool?.cacheDirNames.join("\n") ?? "",
    knowledgeEngine: pool?.knowledgeEngine === "maestro" ? "maestro" : "none",
    knowledgeSources: pool?.knowledgeSources?.map(sourceLine).join("\n") ?? "",
  };
}

/** 提交前就能发现的问题；路径与名称是否合法由服务端判断。 */
export function formProblem(form: PoolForm, saved: PoolSummary | null): string | null {
  if (form.name.trim() === "") return "请填写项目名称";
  if (form.rootDir.trim() === "") return "请填写项目根目录";
  if (saved && form.deskPrefix.trim() === "") return "工作区名称前缀不能为空";
  const parsed = parseSources(form.knowledgeSources);
  return form.knowledgeEngine === "maestro" && !parsed.ok ? parsed.message : null;
}

const REASON_OF: ReadonlyArray<[RegExp, keyof PoolForm]> = [
  [/^(请填写)?项目名称/, "name"], [/^(请填写)?项目根目录/, "rootDir"], [/^工作区名称前缀/, "deskPrefix"], [/^(无法检查)?知识来源/, "knowledgeSources"],
  // 名称与路径的检查见 server/validate.ts
  [/^主工作区目录名的值「/, "mainDeskName"], [/^根目录文件的值「/, "syncFiles"], [/^本地配置文件的值「/, "copyIgnoredFiles"], [/^缓存目录名的值「/, "cacheDirNames"],
];

/**
 * 原因说的是哪一项，formProblem 与插件返回的都可以。只认开头写明的，其余为 null，不猜：
 * 例如「主工作区不存在」，可能是根目录填错，也可能是主工作区目录名填错。
 */
export function wrongField(reason: string): keyof PoolForm | null {
  return REASON_OF.find(([pattern]) => pattern.test(reason))?.[1] ?? null;
}

const COMMON_TRUNKS = ["dev", "main", "master"];

/**
 * 可选的基准分支：当前值最前，其次是各远端的 dev、main、master，其余保持原来的顺序。current 不能用刚点选的值，否则点一下列表就跳动。
 * 远端名本身含 / 时分不出远端与分支，这些分支留在原来的位置。
 */
export function orderRefs(refs: readonly string[], current: string | undefined): string[] {
  const rank = (ref: string): number => {
    if (ref === current) return -1;
    const at = COMMON_TRUNKS.indexOf(/^refs\/remotes\/[^/]+\/([^/]+)$/.exec(ref)?.[1] ?? "");
    return at === -1 ? COMMON_TRUNKS.length : at;
  };
  return [...refs].sort((left, right) => rank(left) - rank(right));
}

/** 添加成功的说法。目录已添加过时，填写的内容已经更新到原来的项目。 */
export const addedText = (existed: boolean | undefined): string => (existed ? "项目已存在，已更新设置" : "项目已添加");

/** 注册或保存成功后是否自动关闭。注册时，目录已添加过或可以开启 Maestro 的停留，否则用户看不到提示；修改设置时不停留，否则每次保存都关不掉。 */
export function closesAfterSubmit(isNew: boolean, output: { warnings: string[]; needsDefaultRef: string[]; existed?: boolean; maestroDetected?: boolean }): boolean {
  return output.warnings.length === 0 && output.needsDefaultRef.length === 0 && !(isNew && (output.existed === true || output.maestroDetected === true));
}

type RegisterResult = Pick<RpcOutput<typeof registerPoolRpc>, "ok" | "blockedReason" | "needsDefaultRef" | "warnings">;

/** 对话框关闭之后要给用户看的内容，done 是已经保存时的说法。可以开启 Maestro 不是问题，不写。 */
export function registerLeftover({ ok, blockedReason, needsDefaultRef, warnings }: RegisterResult, done: string): Problem | null {
  // 归属无法确认的，可以在对话框中手动接管
  if (blockedReason !== undefined) return { kind: blockedReason === "not_owner" ? "decide" : "failed", text: blockedText(blockedReason), lines: warnings };
  const lines = [...(needsDefaultRef.length === 0 ? [] : [`以下仓库未设置基准分支：${needsDefaultRef.join("、")}`]), ...warnings];
  if (lines.length === 0) return null;
  return ok ? { kind: "decide", text: `${done}，但有需要留意的内容`, lines } : { kind: "decide", text: lines[0], lines: lines.slice(1) };
}

/**
 * 注册时留空的字段不传，由服务端取默认值。修改设置时只传与 saved 不同的字段，清空的列表传空数组。
 * chosen 是用户选择的主干，key 为仓名。
 */
export function toRegisterInput(
  form: PoolForm,
  saved: PoolSummary | null,
  chosen: Readonly<Record<string, string>>,
): RpcInput<typeof registerPoolRpc> {
  const input: RpcInput<typeof registerPoolRpc> = { name: form.name.trim(), rootDir: form.rootDir.trim() };
  const deskPrefix = form.deskPrefix.trim();
  const mainDeskName = form.mainDeskName.trim();
  if (deskPrefix !== (saved?.deskPrefix ?? "")) input.deskPrefix = deskPrefix;
  if (!saved && mainDeskName !== "") input.mainDeskName = mainDeskName;
  for (const key of LISTS) {
    const lines = toLines(form[key]);
    if (lines.join("\n") !== (saved?.[key] ?? []).join("\n")) input[key] = lines;
  }
  const before = poolForm(saved);
  if (form.knowledgeEngine !== before.knowledgeEngine) input.knowledgeEngine = form.knowledgeEngine;
  const parsed = parseSources(form.knowledgeSources);
  if (form.knowledgeEngine === "maestro" && parsed.ok && parsed.sources.map(sourceLine).join("\n") !== before.knowledgeSources) {
    input.knowledgeSources = parsed.sources;
  }
  const savedRefs = new Map(saved?.repos.map(({ name, defaultRef }) => [name, defaultRef]));
  const repos = Object.entries(chosen)
    .filter(([name, defaultRef]) => savedRefs.get(name) !== defaultRef)
    .map(([name, defaultRef]) => ({ name, defaultRef }));
  if (repos.length > 0) input.repos = repos;
  return input;
}
