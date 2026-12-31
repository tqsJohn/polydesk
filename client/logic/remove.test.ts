import type { RpcOutput } from "@getpaseo/plugin";
import { describe, expect, it } from "vitest";
import type { BlockedReason, HeadInfo, removeDeskRpc } from "../../shared/rpc";
import { blockedText, quarantineNote } from "./messages";
import {
  canSubmitRemove, markDemoted, needsWorkspaceRestore, nothingLostText, removeBlockedText, removeNotes, removeRows, staleText, toRemoveRequest,
  uncachedDirs, uncheckedText,
} from "./remove";

type RemoveOutput = RpcOutput<typeof removeDeskRpc>;

const TARGET = { poolId: "pool-1", deskName: "work2" };
const DESK = { path: "/pool/work2" };
const NOW = new Date("2026-12-24T08:00:00Z");
const [SHA_A, SHA_B] = ["a", "b"].map((letter) => letter.repeat(40));

const precheck = (fields: Partial<RemoveOutput> = {}): RemoveOutput => ({
  ok: true,
  needsConfirm: ["unpushed", "detached_commits", "terminals", "services", "ignored_files", "other_workspaces", "stale_base"],
  blockedRepos: [],
  heads: [
    { repo: "backend", headSha: SHA_A, unpushed: true, detachedCommits: 0, unpushedCommits: 3, upstream: "none" },
    { repo: "frontend", headSha: SHA_B, unpushed: false, detachedCommits: 2, unpushedCommits: 2 },
  ],
  terminals: [{ id: "term-1", name: "zsh", cwd: "/pool/work2/frontend" }],
  services: [
    { scriptName: "web", workspaceId: "ws-1", directory: "/pool/work2" },
    { scriptName: "web", workspaceId: "ws-2", directory: "/pool/work2/frontend" },
  ],
  ignoredFiles: ["frontend/.env.local"],
  ignoredDirs: [
    { path: "frontend/data", sizeBytes: 12_897_485, isCache: false, mark: "m-data" },
    { path: "frontend/node_modules", sizeBytes: null, isCache: true },
    { path: "backend/logs", sizeBytes: 512, isCache: false },
  ],
  otherWorkspaces: [{ workspaceId: "ws-2", directory: "/pool/work2/frontend" }],
  archived: [],
  ...fields,
});

describe("removeRows", () => {
  const kinds = (fields: Partial<RemoveOutput>) => removeRows(precheck(fields), DESK).map(({ kind }) => kind);

  it("逐类写明内容与去向，按后果从重到轻，缓存目录放在最后", () => {
    expect(removeRows(precheck(), DESK)).toEqual([
      { kind: "terminals", items: ["终端 zsh（frontend）"], fate: "会被结束", detail: "请确认其中没有正在运行的程序" },
      { kind: "services", items: ["服务 web", "服务 web（frontend）"], fate: "会被结束" },
      { kind: "other_workspaces", items: ["子目录中的其他 Paseo 工作区（frontend）"], fate: "一并归档" },
      { kind: "unpushed", items: ["backend：3 个未推送的提交"], fate: "留在本机分支" },
      { kind: "detached_commits", items: ["frontend：2 个无分支的提交"], fate: "存入可恢复的提交" },
      { kind: "ignored_files", items: ["frontend/.env.local"], fate: "备份 30 天" },
      { kind: "cache_dirs", items: ["frontend/node_modules"], fate: "缓存，直接删除" },
    ]);
  });

  it("只列出 needsConfirm 中的类别；缓存目录不需要确认但仍告知", () => {
    expect(kinds({ needsConfirm: ["terminals"] })).toEqual(["terminals", "cache_dirs"]);
    expect(kinds({ needsConfirm: undefined })).toEqual(["cache_dirs"]);
    expect(kinds({ needsConfirm: undefined, ignoredDirs: [] })).toEqual([]);
  });

  it("只有名单外的忽略目录时，不写备份", () => {
    expect(kinds({ needsConfirm: ["ignored_files"], ignoredFiles: [] })).toEqual(["cache_dirs"]);
  });

  it("没有检查过的仓库排在最前，逐个写明；都检查过时不出现", () => {
    const repos = ["backend", "frontend", "middleware"].map((name) => ({ name, defaultRef: "refs/remotes/origin/main" }));
    const rows = (names: readonly string[]) => removeRows(precheck({ needsConfirm: undefined }), DESK, { repos: repos.filter(({ name }) => names.includes(name)) });
    expect(rows(["backend", "frontend", "middleware"])[0]).toEqual({
      kind: "unchecked_repos", items: ["middleware：目录不在或不完整"], fate: "未检查", detail: "能找到原来所在的提交时，会存入可恢复的提交",
    });
    expect(rows(["backend", "frontend"]).map(({ kind }) => kind)).toEqual(["cache_dirs"]);
  });

  it("要确认「未推送」但提交都在远端的仓不列出，只在说明中写明；没有数量时仍列出", () => {
    const head = (repo: string, fields: Partial<HeadInfo>): HeadInfo => ({ repo, headSha: SHA_A, unpushed: true, detachedCommits: 0, ...fields });
    const output = (heads: HeadInfo[]): RemoveOutput => precheck({ needsConfirm: ["unpushed"], heads, ignoredDirs: [] });
    const pushed = output([head("backend", { unpushedCommits: 0, upstream: "none" }), head("frontend", { unpushedCommits: 0, upstream: "tracking" })]);
    expect(removeRows(pushed, DESK)).toEqual([]);
    expect(removeNotes(pushed)).toBe(
      "所有分支都会保留，Paseo 中的该工作区会归档。没有建分支、之后又切走的提交不在检查范围内，删除后无法找回。backend 无上游分支，但没有未推送的提交。frontend 领先上游分支，但提交都已在其他远端分支中。",
    );
    const unknown = output([head("backend", {})]);
    expect(removeRows(unknown, DESK).map(({ items }) => items)).toEqual([["backend：未推送的提交"]]);
    expect(removeNotes(unknown)).toBe("所有分支都会保留，Paseo 中的该工作区会归档。没有建分支、之后又切走的提交不在检查范围内，删除后无法找回。");
  });

  it("staleText 只在需要确认时出现，写明上次成功获取的时间", () => {
    expect(staleText(precheck(), NOW)).toBe("无法获取远端更新，上次成功时间：未知。是否已推送的判断可能不准确");
    const lastFetchAt = new Date(NOW.getTime() - 5 * 60_000).toISOString();
    expect(staleText(precheck({ needsConfirm: ["stale_base"], lastFetchAt }), NOW)).toContain("（5 分钟前）");
    expect(staleText(precheck({ needsConfirm: undefined, lastFetchAt }), NOW)).toBeNull();
  });

  it("nothingLostText：只说检查的结果，不断言没有；有缓存目录时写明除外", () => {
    expect(nothingLostText(precheck())).toBe("除缓存外，没有检查到删除后无法找回的内容。");
    expect(nothingLostText(precheck({ ignoredDirs: [] }))).toBe("没有检查到删除后无法找回的内容。");
  });
});

describe("要勾选的目录", () => {
  it("uncachedDirs 逐个带大小，并说明不会备份", () => {
    expect(uncachedDirs(precheck())).toEqual([
      { path: "frontend/data", label: "frontend/data（12.3 MB）", detail: "被 Git 忽略，不会备份", isMoved: false },
      { path: "backend/logs", label: "backend/logs（512 B）", detail: "被 Git 忽略，不会备份", isMoved: false },
    ]);
  });

  it("uncheckedText 写明还没有勾选的，多于 2 项时只写第一项与数量，都勾选后为 null", () => {
    const three = precheck({ ignoredDirs: ["a", "b", "c"].map((path) => ({ path, sizeBytes: 1, isCache: false })) });
    expect(uncheckedText(three, [])).toBe("a 等 3 项");
    expect(uncheckedText(three, ["a"])).toBe("b、c");
    expect(uncheckedText(three, ["a", "c"])).toBe("b");
    expect(uncheckedText(three, ["a", "b", "c"])).toBeNull();
    expect(uncheckedText(precheck({ ignoredDirs: [] }), [])).toBeNull();
  });
});

describe("开启 Maestro 时的说明", () => {
  type Dir = RemoveOutput["ignoredDirs"][number];
  const MOVED = ["frontend/.workflow", "frontend/.workflow/sessions"];
  const OTHERS = ["frontend/.workflow-old", "frontend/packages/.workflow", "backend/logs"];
  const dir = (path: string, fields: Partial<Dir> = {}): Dir => ({ path, sizeBytes: 512, isCache: false, ...fields });
  const withDirs = (dirs: Dir[], fields: Partial<RemoveOutput> = {}): RemoveOutput => precheck({ ignoredDirs: dirs, ...fields });
  /** 每个目录的说明，与是否归入「会移到待清理目录」。 */
  const details = (output: RemoveOutput) => uncachedDirs(output).map(({ path, detail, isMoved }) => [path, detail, isMoved]);

  it("服务端写明 isMoved 的归入移到待清理目录，其他目录的文字不变", () => {
    expect(details(withDirs([...MOVED.map((path) => dir(path, { isMoved: true })), ...OTHERS.map((path) => dir(path))]))).toEqual([
      ...MOVED.map((path) => [path, "被 Git 忽略，不会删除", true]),
      ...OTHERS.map((path) => [path, "被 Git 忽略，不会备份", false]),
    ]);
  });

  it("没有 isMoved 时都按直接删除显示，不按名称猜测", () => {
    expect(details(withDirs([...MOVED, ...OTHERS].map((path) => dir(path))))).toEqual(
      [...MOVED, ...OTHERS].map((path) => [path, "被 Git 忽略，不会备份", false]));
  });

  it("移走的目录仍须勾选；确认时另外写明哪些是移走的，没有时省略", () => {
    const output = withDirs([dir(MOVED[0], { isMoved: true }), dir("backend/logs")]);
    expect(canSubmitRemove(output, ["backend/logs"])).toBe(false);
    expect(toRemoveRequest(TARGET, output, [MOVED[0], "backend/logs"])).toMatchObject({
      confirmedIgnoredDirs: [MOVED[0], "backend/logs"], confirmedMovedDirs: [MOVED[0]],
    });
    for (const checked of [[], ["backend/logs"]]) expect(toRemoveRequest(TARGET, output, checked)).not.toHaveProperty("confirmedMovedDirs");
    expect(toRemoveRequest(TARGET, withDirs([dir(MOVED[0])]), [MOVED[0]])).not.toHaveProperty("confirmedMovedDirs");
  });

  describe("markDemoted", () => {
    const [path] = MOVED;
    const shown = withDirs([dir(path, { isMoved: true }), dir("backend/logs")]);

    it.each<[string, Dir, Partial<RemoveOutput>]>([
      ["关闭 Maestro", dir(path), {}],
      ["加入缓存名单，此时本来不需要确认", dir(path, { isCache: true, sizeBytes: null }), { needsConfirm: undefined }],
    ])("原先移走、现在会删除的目录（%s）写明变化，重新勾选后才能提交", (_title, current, fields) => {
      const output = markDemoted(withDirs([current, dir("backend/logs")], fields), shown);
      const demoted = [path, "设置已变化：不再移到待清理目录，会直接删除，不会备份", false];
      expect(details(output)).toEqual([demoted, ["backend/logs", "被 Git 忽略，不会备份", false]]);
      expect(output.needsConfirm).toContain("ignored_files");
      expect(removeRows(output, DESK).map(({ kind }) => kind)).not.toContain("cache_dirs");
      expect(uncheckedText(output, ["backend/logs"])).toBe(path);
      expect(canSubmitRemove(output, ["backend/logs"])).toBe(false);
      expect(canSubmitRemove(output, ["backend/logs", path])).toBe(true);
      expect(toRemoveRequest(TARGET, output, ["backend/logs", path])).not.toHaveProperty("confirmedMovedDirs");
      // 因为别的内容又预检一次时仍然标明；改回移走时不再标
      expect(details(markDemoted(withDirs([current], fields), output))).toEqual([demoted]);
      expect(markDemoted(shown, output)).toBe(shown);
    });

    it("第一次预检、没有变化、由删除变为移走时，清单原样不变", () => {
      const deleted = withDirs([dir(path)]);
      expect(markDemoted(deleted, null)).toBe(deleted);
      expect(markDemoted(deleted, withDirs([dir(path)]))).toBe(deleted);
      expect(markDemoted(shown, shown)).toBe(shown);
      expect(details(markDemoted(shown, deleted))[0]).toEqual([path, "被 Git 忽略，不会删除", true]);
    });
  });

  it("写明经验与 .workflow 的去向，没有时省略；是否移走以预检为准", () => {
    const rows = (fields: Partial<RemoveOutput>) => removeRows(precheck({ needsConfirm: undefined, ...fields }), DESK);
    const workflow = { kind: "workflow", items: [".workflow"], fate: "移到待清理目录" };
    const cache = { kind: "cache_dirs", items: ["frontend/node_modules"], fate: "缓存，直接删除" };
    expect(rows({ movesWorkflow: true })).toEqual([workflow, cache]);
    expect(rows({})).toEqual([cache]);
    expect(removeNotes(precheck({ movesWorkflow: true }))).toBe("所有分支都会保留，Paseo 中的该工作区会归档。没有建分支、之后又切走的提交不在检查范围内，删除后无法找回。删除前会先收集知识。");
    expect(removeNotes(precheck())).toBe("所有分支都会保留，Paseo 中的该工作区会归档。没有建分支、之后又切走的提交不在检查范围内，删除后无法找回。");
  });

  it("quarantineNote：没有系统开启时为原文，开启时写明移入的 .workflow 与补收", () => {
    expect(quarantineNote(false)).toBe("新建中断时的残留目录。PolyDesk 不会自动删除，请确认后手动清理");
    expect(quarantineNote(true)).toContain("删除工作区时保留的 .workflow");
    expect(quarantineNote(true)).toContain("收集知识");
  });
});

describe("canSubmitRemove", () => {
  it("每个名单外目录都已勾选才能提交，缓存目录不需要勾选", () => {
    expect(canSubmitRemove(precheck(), [])).toBe(false);
    expect(canSubmitRemove(precheck(), ["frontend/data"])).toBe(false);
    expect(canSubmitRemove(precheck(), ["frontend/data", "backend/logs"])).toBe(true);
    expect(canSubmitRemove(precheck({ ignoredDirs: [] }), [])).toBe(true);
  });

  it("预检没有通过时不能提交", () => {
    expect(canSubmitRemove(precheck({ ok: false, blockedReason: "dirty", ignoredDirs: [] }), [])).toBe(false);
  });
});

describe("toRemoveRequest", () => {
  it("确认参数取自预检结果，服务名去重", () => {
    expect(toRemoveRequest(TARGET, precheck(), ["frontend/data", "backend/logs"])).toStrictEqual({
      poolId: "pool-1",
      deskName: "work2",
      confirmedHeads: [{ repo: "backend", headSha: SHA_A }, { repo: "frontend", headSha: SHA_B }],
      confirmedTerminalIds: ["term-1"],
      confirmedServiceNames: ["web"],
      confirmedIgnoredFiles: ["frontend/.env.local"],
      confirmedIgnoredDirs: ["frontend/data", "backend/logs"],
      confirmedDirMarks: [{ path: "frontend/data", mark: "m-data" }],
      confirmedWorkspaceIds: ["ws-2"],
      confirmStaleBase: true,
    });
  });

  it("忽略目录只取已勾选且仍在预检结果中的；没有要求时不带 confirmStaleBase", () => {
    const request = toRemoveRequest(TARGET, precheck({ needsConfirm: ["ignored_files"] }), ["frontend/data", "frontend/node_modules", "gone"]);
    expect(request.confirmedIgnoredDirs).toEqual(["frontend/data"]);
    expect(toRemoveRequest(TARGET, precheck(), ["backend/logs"]).confirmedDirMarks).toEqual([]);
    expect(request).not.toHaveProperty("confirmStaleBase");
  });

  it("子仓全部不在时 confirmedHeads 是空数组而不是省略，否则只会再做一次预检", () => {
    expect(toRemoveRequest(TARGET, precheck({ heads: [] }), []).confirmedHeads).toEqual([]);
  });
});

describe("归档中止", () => {
  const archived = [{ workspaceId: "ws-1", archivedAt: null }];

  it("needsWorkspaceRestore 只在没有 jobId 且 archived 非空时为 true，不看 archivedAt", () => {
    expect(needsWorkspaceRestore(precheck({ ok: false, archived }))).toBe(true);
    expect(needsWorkspaceRestore(precheck({ jobId: "job-1", archived }))).toBe(false);
    expect(needsWorkspaceRestore(precheck({ ok: false }))).toBe(false);
  });

  it("K-15 removeBlockedText：归档中止时写明拆除已中止，其他拒绝与 blockedText 相同", () => {
    const reasons: BlockedReason[] = ["active_agent", "check_failed"];
    for (const blockedReason of reasons) {
      expect(removeBlockedText(blockedReason, precheck({ ok: false, blockedReason, archived }))).toBe(
        "删除已中止，未删除任何仓库。已在 Paseo 中归档的工作区会尝试恢复，但已结束的终端和服务不会恢复",
      );
    }
    expect(removeBlockedText("check_failed", precheck({ ok: false, blockedReason: "check_failed" }))).toBe(blockedText("check_failed"));
    const busy = precheck({ ok: false, blockedReason: "desk_busy", activeJobId: "job-12345678" });
    expect(removeBlockedText("desk_busy", busy)).toBe(blockedText("desk_busy", "job-12345678"));
    expect(removeBlockedText("desk_busy", busy)).not.toBe(blockedText("desk_busy"));
  });
});
