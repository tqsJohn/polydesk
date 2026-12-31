import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { KnowledgeEngine, PoolSummary, registerPoolRpc } from "../../shared/rpc";
import { blockedText, type Problem } from "./messages";

/** 三个列表在表单中是多行文字，每行一项。 */
export interface PoolForm {
  name: string;
  rootDir: string;
  mainDeskName: string;
  deskPrefix: string;
  syncFiles: string;
  copyIgnoredFiles: string;
  cacheDirNames: string;
  /** 1.x 的 "maestro" 照原样保留：哪一项都没有选中，用户选择之前不提交。 */
  knowledgeEngine: KnowledgeEngine;
}

const LISTS = ["syncFiles", "copyIgnoredFiles", "cacheDirNames"] as const;

const toLines = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter((line) => line !== "");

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
    knowledgeEngine: pool?.knowledgeEngine ?? "none",
  };
}

/** 提交前就能发现的问题；路径与名称是否合法由服务端判断。 */
export function formProblem(form: PoolForm, saved: PoolSummary | null): string | null {
  if (form.name.trim() === "") return "请填写项目名称";
  if (form.rootDir.trim() === "") return "请填写项目根目录";
  if (saved && form.deskPrefix.trim() === "") return "工作区名称前缀不能为空";
  return null;
}

const REASON_OF: ReadonlyArray<[RegExp, keyof PoolForm]> = [
  [/^(请填写)?项目名称/, "name"], [/^(请填写)?项目根目录/, "rootDir"], [/^工作区名称前缀/, "deskPrefix"],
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

/** 注册或保存成功后是否自动关闭。注册时，目录已添加过或可以启用 Evolve 的停留，否则用户看不到提示；修改设置时不停留，否则每次保存都关不掉。 */
export function closesAfterSubmit(isNew: boolean, output: { warnings: string[]; needsDefaultRef: string[]; existed?: boolean; wikiDetected?: boolean }): boolean {
  return output.warnings.length === 0 && output.needsDefaultRef.length === 0 && !(isNew && (output.existed === true || output.wikiDetected === true));
}

type RegisterResult = Pick<RpcOutput<typeof registerPoolRpc>, "ok" | "blockedReason" | "needsDefaultRef" | "warnings">;

/** 对话框关闭之后要给用户看的内容，done 是已经保存时的说法。可以启用 Evolve 不是问题，不写。 */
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
  if (form.knowledgeEngine !== "maestro" && form.knowledgeEngine !== poolForm(saved).knowledgeEngine) input.knowledgeEngine = form.knowledgeEngine;
  const savedRefs = new Map(saved?.repos.map(({ name, defaultRef }) => [name, defaultRef]));
  const repos = Object.entries(chosen)
    .filter(([name, defaultRef]) => savedRefs.get(name) !== defaultRef)
    .map(([name, defaultRef]) => ({ name, defaultRef }));
  if (repos.length > 0) input.repos = repos;
  return input;
}
