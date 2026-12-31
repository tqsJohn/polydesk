import type { PluginTheme } from "@getpaseo/plugin";
import { describe, expect, it } from "vitest";
import { blockedReasonSchema, type DeskSummary, type HeadInfo, type JobSnapshot, needsConfirmSchema, type PoolSummary, registerPoolRpc, type RepoGitStatus } from "../../shared/rpc";
import { buttonColors, CIS, resolveUiTheme } from "../theme";
import type { DeskGit, DeskUse } from "./desk-use";
import { deskActions, deskGroups, healthText, keptTaskFiles, nextDeskAction } from "./desks";
import { detailJobs, isAllDone, isJobDone, isReconnecting, type JobEntry, jobReport, jobSpeech, jobTitle, needsWorkspaceRegister, withJob } from "./jobs";
import {
  activityRows, blockedDetail, blockedProblem, blockedText, confirmText, errorText, fetchTimeText, hintText, isFixedInDesk, pushedNotes, shortList, takeoverText, thrownProblem, trunkHint, UNREGISTER_ROWS, unregisterLosses,
} from "./messages";
import { formProblem, poolForm, toRegisterInput } from "./register-form";

const snapshot = (fields: Partial<JobSnapshot>): JobSnapshot => ({ jobId: "job", status: "succeeded", steps: [], ...fields });

describe("needsWorkspaceRegister", () => {
  it.each<[string, Partial<JobSnapshot>, boolean]>([
    ["进度丢失", { status: "lost" }, true],
    ["仍在执行", { kind: "expand", status: "running" }, false],
    ["新建工作区成功", { kind: "expand", status: "succeeded" }, true],
    ["新建工作区未完成", { kind: "expand", status: "failed" }, true],
    ["删除未完成", { kind: "remove", status: "failed" }, true],
    ["删除成功", { kind: "remove", status: "succeeded" }, false],
    ["Fetch 结束", { kind: "fetch-all", status: "failed" }, false],
    ["重置结束", { kind: "reset", status: "succeeded" }, false],
    ["新建分支结束", { kind: "start-task", status: "succeeded" }, false],
  ])("needsWorkspaceRegister %s", (_title, fields, expected) => {
    expect(needsWorkspaceRegister(snapshot(fields))).toBe(expected);
  });
});

describe("isReconnecting", () => {
  it.each<[string, { online: boolean; subscription: string; received: boolean }, boolean]>([
    ["连接正常", { online: true, subscription: "live", received: true }, false],
    ["断线而订阅仍是 live", { online: false, subscription: "live", received: true }, true],
    ["订阅出错", { online: true, subscription: "error", received: false }, true],
    ["订阅被关闭", { online: true, subscription: "closed", received: true }, true],
    ["首次订阅", { online: true, subscription: "connecting", received: false }, false],
    ["重新订阅", { online: true, subscription: "connecting", received: true }, true],
  ])("isReconnecting %s", (_title, state, expected) => {
    expect(isReconnecting(state)).toBe(expected);
  });
});

describe("jobSpeech", () => {
  const steps = [{ desk: "work3", repo: "frontend", status: "done" }, { desk: "work3", repo: "backend", status: "running" }] as const;
  it.each<[string, Partial<JobSnapshot> | null, boolean, string | null]>([
    ["结束时念标题", { kind: "start-task", steps: steps.map((step) => ({ ...step, status: "done" as const })) }, false, "新建分支 work3：2 / 2 个仓库完成"],
    ["执行中不逐仓念", { kind: "reset", status: "running", steps: [...steps] }, false, "重置，work3：进行中"],
    ["失败时带上原因", {
      kind: "remove", status: "failed", blockedReason: "dirty", steps: [steps[0], { ...steps[1], status: "failed", message: "git 超时" }, { desk: "work3", status: "failed", message: "已删除：frontend；未删除：backend" }],
    }, false, "删除 work3：1 / 2 个仓库完成，1 个失败。有未提交的改动，请先提交或处理。backend：git 超时。已删除：frontend；未删除：backend"],
    ["失败的原因很多时只念前几条", {
      kind: "expand", status: "failed", steps: [2, 3, 4, 5, 6].map((index) => ({ desk: `work${index}`, status: "failed" as const, message: `目录已存在：work${index}` })),
    }, false, "新建工作区：0 / 5 完成，5 个失败。work2：目录已存在：work2。work3：目录已存在：work3。work4：目录已存在：work4。另有 2 条失败原因"],
    ["断线", { kind: "expand", status: "running", steps: [...steps] }, true, "新建工作区，work3：正在重新连接"],
    ["多个工作区", { kind: "expand", status: "running", steps: ["work3", "work4", "work5"].map((desk) => ({ desk, status: "pending" as const })) }, false, "新建工作区，work3 等 3 个工作区：进行中"],
    ["收集时逐个加入，不写", { kind: "collect", status: "running", steps: [...steps] }, false, "收集知识：进行中"],
    ["旧版没有 kind", { status: "running" }, false, "进行中"],
    ["进度丢失而没有别的内容，由提示框念", { status: "lost" }, false, null],
    ["进度丢失，念出丢失之前的", { kind: "start-task", status: "lost", steps: [...steps] }, false, "新建分支 work3 的进度已丢失，此前 1 / 2 个仓库完成"],
    ["还没有读到", null, false, "正在读取进度"],
    ["还没有读到就断线", null, true, "正在重新连接"],
  ])("%s", (_title, fields, reconnecting, expected) => {
    expect(jobSpeech(fields === null ? null : snapshot(fields), reconnecting)).toBe(expected);
  });
});

describe("errorText", () => {
  /** 与 @getpaseo/client 的 DaemonRpcError 相同：message 在 userMessage 之后拼上 requestType 与 code。 */
  const rpcError = (userMessage: string, code = "handler_error") =>
    Object.assign(new Error(`${userMessage} requestType=plugin.rpc.invoke.request code=${code}`), { userMessage, code });
  const OFFLINE = "与 Paseo 的连接已断开，恢复后请重试";

  it("插件自己的中文说明原样显示，去掉宿主加上的部分", () => {
    expect(errorText(rpcError("Request failed: 项目根目录不存在：/no/such/dir"))).toBe("项目根目录不存在：/no/such/dir");
    expect(errorText(new Error("Request failed: 项目根目录不存在 requestType=plugin.rpc.invoke.request code=handler_error"))).toBe("项目根目录不存在");
    expect(errorText(new Error("主工作区未在 Paseo 中打开"))).toBe("主工作区未在 Paseo 中打开");
  });

  it("中文说明中带有 git 的英文输出时不改写", () => {
    const text = "无法获取远端更新：ssh: connect to host example.com port 22: Connection timed out";
    expect(errorText(rpcError(`Request failed: ${text}`))).toBe(text);
  });

  it.each([
    "Transport not connected (status: connecting)", "Transport closed (code 1006)", "Transport error", "Connection lost", "Connection timed out",
    "Daemon client closed", "Daemon client is closed", "Client closed", "WebSocket not open (readyState=3)", "WebSocket closed while draining",
    "Timed out waiting for connection to send message", "Host is disconnected", "Paseo host is disconnected: srv_1", "The managing daemon is offline",
  ])("连接断开：%s", (message) => {
    expect(errorText(new Error(message))).toBe(OFFLINE);
  });

  it("请求发出之后才断开的，提醒先查看结果", () => {
    const lost = Object.assign(new Error("Connection lost"), { name: "DaemonConnectionError", code: "DAEMON_CONNECTION_LOST", outcome: "unknown" });
    expect(errorText(lost)).toBe("与 Paseo 的连接已断开，请求可能已经执行。恢复后请先刷新查看结果，再决定是否重试");
  });

  it.each<[string, string]>([
    ["No response to plugin.rpc.invoke.request after 60000ms", "Paseo 没有及时响应"],
    ["Request failed: Plugin RPC timed out: paseo-polydesk.removeDesk", "Paseo 没有及时响应"],
    ["Timeout waiting for message (60000ms)", "Paseo 没有及时响应"],
    ["Plugin is not available: paseo-polydesk", "PolyDesk 插件没有运行"],
    ["Request failed: Plugin process exited: 1", "PolyDesk 插件没有运行"],
    ["Plugin has stopped", "PolyDesk 插件没有运行"],
    ["Plugin paseo-polydesk does not contribute RPC removeDesk", "正在运行的插件没有这项功能"],
    ["Session is not authorized for plugin.rpc.invoke.request", "当前连接没有使用插件的权限"],
    ["Response validation failed for plugin.rpc.invoke.response", "界面与插件的数据格式不一致"],
    ['Request failed: [\n  { "code": "invalid_type", "path": ["poolId"] }\n]', "界面与插件的数据格式不一致"],
  ])("宿主的英文说明换成中文：%s", (message, expected) => {
    const text = errorText(rpcError(message));
    expect(text).toContain(expected);
    expect(text).not.toMatch(/requestType|code=|Request failed/);
  });

  it("认不出的保留原文，前面写明是未识别的错误", () => {
    expect(errorText(rpcError("Request failed: EACCES: permission denied, open '/a'"))).toBe("出现未识别的错误，原文为「EACCES: permission denied, open '/a'」");
    expect(errorText("boom")).toBe("出现未识别的错误，原文为「boom」");
    expect(errorText(undefined)).toBe("出现未识别的错误，原文为「undefined」");
  });

  it.each<[string, "failed" | "unknown", unknown]>([
    ["插件明确拒绝", "failed", rpcError("Request failed: 获取远端更新后，有这个分支的仓库与确认时不同，请重新确认")],
    ["断线", "unknown", new Error("Transport closed (code 1006)")],
    ["发出之后才断线", "unknown", Object.assign(new Error("Connection lost"), { outcome: "unknown" })],
    ["超时", "unknown", rpcError("Request failed: Plugin RPC timed out: paseo-polydesk.removeDesk")],
    ["执行途中插件停止", "unknown", rpcError("Request failed: Plugin process exited: 1")],
    ["插件没有运行", "failed", rpcError("Plugin is not available: paseo-polydesk")],
    ["插件没有接受参数", "failed", rpcError('Request failed: [{ "code": "invalid_type" }]')],
    ["已经执行，返回的内容读不懂", "unknown", new Error('[{ "code": "invalid_type" }]')],
    ["认不出的", "failed", new Error("EACCES: permission denied")],
  ])("分清没有做成与没有收到结果：%s", (_title, kind, error) => {
    expect(thrownProblem(error)).toEqual({ kind, text: errorText(error) });
  });
});

describe("blockedProblem", () => {
  it("逐仓的原因每仓一行，没有逐仓原因时写整体说明", () => {
    const blockedRepos = [{ repo: "backend", message: "有 2 个未提交的文件" }, { repo: "frontend", message: "正在合并" }];
    expect(blockedProblem("有未提交的改动", { message: "不写", blockedRepos })).toEqual({ kind: "failed", text: "有未提交的改动", lines: ["backend：有 2 个未提交的文件", "frontend：正在合并"] });
    expect(blockedProblem("工作区不可用", { message: "目录不存在", blockedRepos: [] }).lines).toEqual(["目录不存在"]);
    expect(blockedProblem("工作区正在执行其他操作", {}).lines).toEqual([]);
  });
});

describe("hintText", () => {
  it.each([
    [{ action: "填写", what: "任务名" } as const, "还需填写：任务名"], ["编号必须是整数", "编号必须是整数"], [null, null],
  ])("与底栏看得见的一致", (hint, expected) => {
    expect(hintText(hint)).toBe(expected);
  });
});

describe("isFixedInDesk", () => {
  it("只有要到工作区中处理的才提供「打开工作区」", () => {
    expect(blockedReasonSchema.options.filter(isFixedInDesk)).toEqual(["dirty", "operation_in_progress", "active_agent"]);
    expect(isFixedInDesk(undefined)).toBe(false);
  });
});

describe("页面顶部的进度", () => {
  const job = (jobId: string, fields: Partial<JobEntry> = {}): JobEntry => ({ jobId, poolId: "pool", inDetail: false, settled: false, succeeded: false, errors: [], ...fields });
  const ids = (jobs: readonly JobEntry[]): string[] => jobs.map(({ jobId }) => jobId);

  it("收尾完成、全部成功且没有补注册失败的才算完成", () => {
    const done = job("a", { settled: true, succeeded: true });
    expect([done, { ...done, settled: false }, { ...done, succeeded: false }, { ...done, errors: ["work2：失败"] }].map(isJobDone)).toEqual([true, false, false, false]);
  });

  it("同一个 job 只有一项；新加入的还没有收尾", () => {
    const jobs = withJob([], { jobId: "a", poolId: "pool", label: "补全" });
    expect(jobs).toEqual([job("a", { label: "补全" })]);
    expect(withJob(jobs, { jobId: "a", poolId: "pool" })).toBe(jobs);
  });

  it("从同一张书桌的详情中再次发起时，换掉已经结束的，不动正在执行的与别处的", () => {
    const settled = { settled: true, succeeded: true };
    const jobs = [
      job("old", { desk: "work2", ...settled }), job("running", { desk: "work2" }), job("desk", { desk: "work3", ...settled }),
      job("pool", { poolId: "other", desk: "work2", ...settled }), job("page", settled),
    ];
    expect(ids(withJob(jobs, { jobId: "new", poolId: "pool", desk: "work2" }))).toEqual(["running", "desk", "pool", "page", "new"]);
    expect(ids(withJob(jobs, { jobId: "new", poolId: "pool" }))).toEqual(["old", "running", "desk", "pool", "page", "new"]);
  });

  it("每张书桌的详情显示最后一次发起的", () => {
    const jobs = [job("a", { desk: "work2" }), job("b", { desk: "work2" }), job("c", { desk: "work3" }), job("d"), job("e", { poolId: "other", desk: "work2" })];
    expect(detailJobs(jobs, "pool")).toEqual({ work2: "b", work3: "c" });
  });
});

describe("isAllDone", () => {
  const done = { desk: "work2", status: "done" } as const;
  it.each<[string, Partial<JobSnapshot>, boolean]>([
    ["全部步骤成功", { steps: [done, { ...done, desk: "work3" }] }, true],
    ["有已跳过的步骤", { steps: [done, { desk: "work3", status: "skipped" }] }, false],
    ["仍在执行", { status: "running", steps: [done] }, false],
    ["未完成", { status: "failed", steps: [done] }, false],
    ["进度丢失", { status: "lost" }, false],
    ["需要确认", { needsConfirm: ["stale_base"], steps: [done] }, false],
    ["有拒绝原因", { blockedReason: "dirty", steps: [done] }, false],
  ])("isAllDone %s", (_title, fields, expected) => {
    expect(isAllDone(snapshot(fields))).toBe(expected);
  });
});

describe("messages", () => {
  it("还没有选择基准分支的仓库逐个写出，多于 2 个时只写第一个与总数", () => {
    expect(trunkHint([])).toBeNull();
    expect(trunkHint(["backend", "frontend"])).toEqual({ action: "选择", what: "基准分支（backend、frontend）" });
    expect(trunkHint(["backend", "frontend", "middleware"])).toEqual({ action: "选择", what: "基准分支（backend 等 3 个仓库）" });
    expect(shortList(["a"], "项")).toBe("a");
  });

  it("K-15 blockedDetail：blockedRepos 非空时返回 null", () => {
    expect(blockedDetail({ message: "frontend 有改动", blockedRepos: [{ repo: "frontend" }] })).toBeNull();
  });

  it("K-15 blockedDetail：blockedRepos 为空时返回 message，没有 message 时返回 null", () => {
    expect(blockedDetail({ message: "无法读取 Agent", blockedRepos: [] })).toBe("无法读取 Agent");
    expect(blockedDetail({ message: "无法读取 Agent" })).toBe("无法读取 Agent");
    expect(blockedDetail({ blockedRepos: [] })).toBeNull();
    expect(blockedDetail({})).toBeNull();
  });

  it("每种拒绝原因与待确认项都有中文说明", () => {
    for (const text of [...blockedReasonSchema.options.map((reason) => blockedText(reason)), ...needsConfirmSchema.options.map(confirmText)]) {
      expect(text).toMatch(/[\u4e00-\u9fff]/);
    }
    expect(confirmText("terminals")).toContain("无法检测其中是否有正在运行的程序");
  });

  it("desk_busy 有 job 与没有时原因不同，都提示稍后重试，不写 job 编号", () => {
    expect(blockedText("desk_busy", "0123456789")).toBe("工作区正在执行其他操作，请稍后重试");
    expect(blockedText("desk_busy")).toBe("工作区正在恢复、归档或删除，请稍后重试");
  });

  it("fetchTimeText 没有记录时为未知", () => {
    expect(fetchTimeText(undefined, new Date())).toBe("未知");
  });

  it.each([
    [20 * 1_000, "刚刚"], [-5 * 1_000, "刚刚"], [3 * 60_000, "3 分钟前"], [2 * 3_600_000, "2 小时前"], [49 * 3_600_000, "2 天前"],
  ])("fetchTimeText 有值时显示本地时间与距今多久（%i 毫秒）", (elapsed, expected) => {
    const time = new Date(2026, 0, 2, 3, 4, 5);
    expect(fetchTimeText(time.toISOString(), new Date(time.getTime() + elapsed))).toBe(`2026-01-02 03:04（${expected}）`);
  });

  it("接管的确认文案写明原有书桌的去向", () => {
    const takeover = takeoverText("/data/pool", "other");
    expect(takeover).toContain("PolyDesk 不能重新管理它们");
    expect(takeover).toContain("普通 Git worktree");
    expect(takeover).toContain("/data/pool/.polydesk-owner.json");
    expect(takeover).toContain("原归属标识 other");
    expect(takeoverText("/data/pool")).not.toContain("原归属标识");
  });

  it("终端与服务带上相对书桌的目录：在书桌根目录时不写，不在书桌中的写原路径", () => {
    const terminals = ["/pool/work2", "/pool/work2/backend", "/pool/work20/backend", "/link"].map((cwd, index) => ({ id: `${index}`, name: "zsh", cwd }));
    const services = [{ scriptName: "web", workspaceId: "ws-1", directory: "/pool/work2/backend" }];
    expect(activityRows({ terminals, services }, "/pool/work2", "继续运行").map(({ items }) => items)).toEqual([
      ["终端 zsh", "终端 zsh（backend）", "终端 zsh（/pool/work20/backend）", "终端 zsh（/link）"], ["服务 web（backend）"],
    ]);
  });

  it("pushedNotes 同一原因的仓合成一句；有未推送的提交、没有数量或本来不用确认的不写", () => {
    const head = (repo: string, fields: Partial<HeadInfo>): HeadInfo => ({ repo, headSha: "a", unpushed: true, detachedCommits: 0, unpushedCommits: 0, ...fields });
    expect(pushedNotes([head("a", { upstream: "none" }), head("b", { upstream: "tracking" }), head("c", { upstream: "gone" })])).toEqual([
      "a、c 无上游分支，但没有未推送的提交。", "b 领先上游分支，但提交都已在其他远端分支中。",
    ]);
    const others = [head("a", { upstream: "none", unpushedCommits: 1 }), head("b", { unpushedCommits: undefined }), head("c", { unpushed: false })];
    expect(pushedNotes(others)).toEqual([]);
  });
});

describe("注销书桌池的清单", () => {
  const settings = { text: "项目设置", detail: "基准分支、缓存目录名等，重新添加项目后需要重新设置" };

  it("找不回来的是对原有书桌的管理与设置，写明书桌仍可作为普通 Git worktree 使用", () => {
    expect(unregisterLosses(["work2", "work3"])).toEqual([
      { text: "PolyDesk 对 work2、work3 的管理", detail: "重新添加项目后也不能恢复，但仍可作为普通 Git worktree 使用" },
      settings,
    ]);
  });

  it("没有其他书桌时省略该项，设置总是列出", () => {
    expect(unregisterLosses(["work2"]).map(({ text }) => text)).toEqual(["PolyDesk 对 work2 的管理", "项目设置"]);
    expect(unregisterLosses([])).toEqual([settings]);
  });

  it("其他内容写明保留什么、删除什么", () => {
    expect(UNREGISTER_ROWS.map(({ items, fate }) => [...items, fate])).toEqual([
      ["工作区目录、分支与提交", "保留"], ["Paseo 工作区、文件备份", "保留"], ["项目记录与归属文件", "删除，可重新添加"],
    ]);
  });
});

describe("desks", () => {
  const labels = (desk: Partial<DeskSummary>): string[] => deskActions({ health: "ok", isMain: false, ...desk }).map(({ label }) => label);

  it("健康状态文字", () => {
    expect((["ok", "incomplete", "dir_missing", "remove_unfinished", "busy"] as const).map((health) => healthText(health))).toEqual(["正常", "不完整", "目录缺失", "删除未完成", "执行中"]);
    expect(healthText("ok", [{ check: "ok" }, { check: "failed" }])).toBe("暂时无法确认");
    expect(healthText("ok", [{ check: "ok" }])).toBe("正常");
  });

  it("各健康状态的可用操作", () => {
    expect(labels({})).toEqual(["详情", "新建分支", "打开已有分支", "重置", "删除"]);
    expect(labels({ health: "incomplete" })).toEqual(["补全", "删除"]);
    expect(labels({ health: "dir_missing" })).toEqual(["重新创建", "删除"]);
    expect(labels({ health: "remove_unfinished" })).toEqual(["继续删除"]);
    expect(labels({ health: "busy", activeJobId: "job" })).toEqual(["查看进度"]);
    expect(labels({ health: "busy" })).toEqual([]);
  });

  it("检查失败时先给出重试，只对正常的书桌", () => {
    expect(deskActions({ health: "ok", isMain: true }, "failed").map(({ label }) => label)).toEqual(["重试", "详情", "新建分支"]);
    expect(deskActions({ health: "remove_unfinished", isMain: false }, "failed").map(({ label }) => label)).toEqual(["继续删除"]);
  });

  it("主书桌没有安全复位、拆除与续做", () => {
    expect(labels({ isMain: true })).toEqual(["详情", "新建分支"]);
    expect(labels({ isMain: true, health: "incomplete" })).toEqual([]);
    expect(labels({ isMain: true, health: "busy", activeJobId: "job" })).toEqual(["查看进度"]);
  });
});

describe("nextDeskAction", () => {
  const next = (fields: Partial<DeskSummary>, use: DeskUse = "used") => nextDeskAction({ health: "ok", isMain: false, ...fields }, use);

  it("正常的书桌：空闲时是新建分支，使用中是详情，检查失败时是重试，还不知道时没有", () => {
    expect((["idle", "used", "failed", "unknown"] as const).map((use) => next({}, use))).toEqual(["start", "status", "recheck", undefined]);
  });

  it("不正常的书桌：续做、重建、继续拆除、查看进度，没有可用操作时为 undefined", () => {
    expect(next({ health: "incomplete" })).toBe("expand");
    expect(next({ health: "dir_missing" }, "idle")).toBe("expand");
    expect(next({ health: "remove_unfinished" })).toBe("remove");
    expect(next({ health: "busy", activeJobId: "job" })).toBe("progress");
    expect(next({ health: "busy" })).toBeUndefined();
    expect(next({ health: "incomplete", isMain: true })).toBeUndefined();
  });
});

describe("deskGroups", () => {
  const desk = (index: number, fields: Partial<DeskSummary> = {}): DeskSummary => ({
    index, name: `work${index}`, path: `/srv/pool/work${index}`, isMain: index === 1, state: "ready", health: "ok", ...fields,
  });
  const repos = [{ name: "frontend", defaultRef: "refs/remotes/origin/main" }];
  const clean: RepoGitStatus[] = [{ repo: "frontend", check: "ok" }];
  const groups = (desks: DeskSummary[], git: DeskGit = Object.fromEntries(desks.map(({ name }) => [name, clean]))) => deskGroups({ desks, repos }, git).map(({ key, desks: items }) => [key, items.map(({ name }) => name)]);

  it("依次为需要处理、空闲、使用中，组内保持原有顺序，空的组不返回", () => {
    const desks = [
      desk(1, { viewing: "feat/a" }), desk(2), desk(3, { health: "dir_missing", viewing: "feat/b" }), desk(4, { health: "incomplete" }),
      desk(5, { health: "remove_unfinished" }), desk(6),
    ];
    expect(groups(desks)).toEqual([["attention", ["work3", "work4", "work5"]], ["idle", ["work2", "work6"]], ["used", ["work1"]]]);
    expect(groups([desk(1)])).toEqual([["idle", ["work1"]]]);
  });

  it("忙的书桌不能开工，算使用中", () => {
    expect(groups([desk(1, { health: "busy" }), desk(2, { health: "busy", viewing: "feat/a" })])).toEqual([["used", ["work1", "work2"]]]);
  });

  it("有本机改动的算使用中，检查失败的需要处理", () => {
    const git: DeskGit = { work1: clean, work2: [{ repo: "frontend", check: "ok", dirtyFiles: 1 }], work3: [{ repo: "frontend", check: "failed" }] };
    expect(groups([desk(1), desk(2), desk(3)], git)).toEqual([["attention", ["work3"]], ["idle", ["work1"]], ["used", ["work2"]]]);
  });

  it("还没有读到时单独一组，不当作空闲；正在查看别人分支的不用等", () => {
    expect(groups([desk(1), desk(2, { viewing: "feat/a" }), desk(3, { health: "dir_missing" })], {})).toEqual([["attention", ["work3"]], ["unknown", ["work1"]], ["used", ["work2"]]]);
  });
});

describe("keptTaskFiles", () => {
  it("合并全部项目中没有自动删除的旧任务文件，没有的项目不影响", () => {
    const pool: PoolSummary = {
      id: "pool-1", name: "测试系统", rootDir: "/data/pool", mainDeskName: "work1", deskPrefix: "work", repos: [],
      syncFiles: [], copyIgnoredFiles: [], cacheDirNames: [], desks: [], quarantine: [], createdAt: "", updatedAt: "",
    };
    expect(keptTaskFiles([pool, { ...pool, keptTaskFiles: ["/a/1", "/a/2"] }, { ...pool, keptTaskFiles: ["/b/1"] }])).toEqual(["/a/1", "/a/2", "/b/1"]);
    expect(keptTaskFiles([pool])).toEqual([]);
  });
});

describe("register-form", () => {
  const pool: PoolSummary = {
    id: "pool-1", name: "测试系统", rootDir: "/data/pool", mainDeskName: "work1", deskPrefix: "work",
    repos: [{ name: "frontend", defaultRef: "refs/remotes/origin/main" }],
    syncFiles: ["AGENTS.md", "paseo.json"], copyIgnoredFiles: ["frontend/.env.local"], cacheDirNames: ["node_modules"],
    desks: [], quarantine: [], createdAt: "", updatedAt: "",
  };
  const base = { name: "测试系统", rootDir: "/data/pool" };

  it("注册时留空的字段不传，每行一项并去掉空行", () => {
    const form = { ...poolForm(null), name: " 测试系统 ", rootDir: "/data/pool" };
    expect(toRegisterInput(form, null, {})).toEqual(base);
    const filled = { ...form, mainDeskName: "main", deskPrefix: "desk-", copyIgnoredFiles: "frontend/.env.local\n\n backend/.env \n" };
    expect(toRegisterInput(filled, null, { local: "refs/heads/dev" })).toEqual({
      ...base, mainDeskName: "main", deskPrefix: "desk-", copyIgnoredFiles: ["frontend/.env.local", "backend/.env"],
      repos: [{ name: "local", defaultRef: "refs/heads/dev" }],
    });
  });

  it("修改设置时未改动的字段不出现在请求中", () => {
    const form = poolForm(pool);
    expect(toRegisterInput(form, pool, { frontend: "refs/remotes/origin/main" })).toEqual(base);
    expect(toRegisterInput({ ...form, syncFiles: "AGENTS.md\n" }, pool, {})).toEqual({ ...base, syncFiles: ["AGENTS.md"] });
    expect(toRegisterInput({ ...form, deskPrefix: "desk" }, pool, { frontend: "refs/heads/main" })).toEqual({
      ...base, deskPrefix: "desk", repos: [{ name: "frontend", defaultRef: "refs/heads/main" }],
    });
  });

  it("修改设置时清空的列表传空数组", () => {
    const input = toRegisterInput({ ...poolForm(pool), copyIgnoredFiles: " \n" }, pool, {});
    expect(input).toEqual({ ...base, copyIgnoredFiles: [] });
    expect(registerPoolRpc.input.parse(input)).toEqual(input);
  });

  it("formProblem 检查必填项，注册时书桌前缀可以留空", () => {
    expect(formProblem(poolForm(null), null)).toBe("请填写项目名称");
    expect(formProblem({ ...poolForm(null), name: "x" }, null)).toBe("请填写项目根目录");
    expect(formProblem({ ...poolForm(null), ...base }, null)).toBeNull();
    expect(formProblem(poolForm(pool), pool)).toBeNull();
    expect(formProblem({ ...poolForm(pool), deskPrefix: " " }, pool)).toBe("工作区名称前缀不能为空");
  });
});

describe("theme", () => {
  const theme = (surface0: string): PluginTheme => ({
    colors: {
      surface0, surface1: "s1", surface2: "s2", border: "host-border", foreground: "host-text", foregroundMuted: "host-muted",
      accent: "a", accentForeground: "af", statusSuccess: "ok", statusWarning: "warn", statusDanger: "bad",
    },
  });

  const web = { platform: "web", compact: false } as const;

  it.each(["#fff", "#FFFFFF", "rgb(250, 250, 250)", "rgba(255,255,255,0.9)", "無法解析"])("%s 按浅色，使用 CIS 配色", (surface) => {
    expect(resolveUiTheme(theme(surface), web)).toMatchObject({
      dark: false, text: CIS.text, textMuted: CIS.textMuted, primary: CIS.primary, onPrimary: "#FFFFFF", link: CIS.primary,
      border: "rgba(51, 51, 51, 0.12)", outline: CIS.gray, surface, card: surface, raised: "rgba(0, 85, 140, 0.05)",
      danger: "bad", warning: "warn", success: "ok", fontFamily: 'Calibri, "Microsoft JhengHei", sans-serif',
      tones: { danger: { mark: CIS.red }, warning: { mark: CIS.orange }, success: { mark: CIS.green }, info: { mark: CIS.primary } },
    });
  });

  it.each(["#000", "#181B1A", "rgb(24 27 26)", "rgba(24, 27, 26, 1)"])("%s 按深色，文字与卡片用宿主的颜色", (surface) => {
    expect(resolveUiTheme(theme(surface), web)).toMatchObject({
      dark: true, text: "host-text", textMuted: "host-muted", surface, card: "s2", primary: CIS.primary, onPrimary: "#FFFFFF", link: CIS.auxBlue, outline: CIS.gray, tones: { info: { mark: CIS.auxBlue } },
    });
  });

  it("手机上使用系统字体，不调整字号与位置", () => {
    for (const platform of ["ios", "android"] as const) {
      expect(resolveUiTheme(theme("#fff"), { platform, compact: true })).toMatchObject({ fontFamily: undefined, fontOffset: 0, cjkShift: 0 });
    }
  });

  it("触屏上控件至少高 44，平板也算", () => {
    const height = (platform: "ios" | "web", compact: boolean) => resolveUiTheme(theme("#fff"), { platform, compact }).controlHeight;
    expect([height("web", false), height("web", true), height("ios", false), height("ios", true)]).toEqual([32, 44, 44, 44]);
  });

  it("窄屏标记只看宽度，平板不算窄屏", () => {
    const compact = (platform: "ios" | "web", value: boolean) => resolveUiTheme(theme("#fff"), { platform, compact: value }).compact;
    expect([compact("web", false), compact("web", true), compact("ios", false), compact("ios", true)]).toEqual([false, true, false, true]);
  });

  // ---- 对比度 ----
  type Rgb = readonly number[];
  /** 半透明的颜色画在 back 上之后的颜色。 */
  function paint(color: string, back: Rgb): Rgb {
    if (color === "transparent") return back;
    const channels = color.startsWith("#") ? (color.slice(1).match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)) : (color.match(/[\d.]+/g) ?? []).map(Number);
    const [red, green, blue, alpha = 1] = channels;
    return [red, green, blue].map((channel, index) => channel * alpha + back[index] * (1 - alpha));
  }
  function contrast(front: Rgb, back: Rgb): number {
    const luminance = (color: Rgb): number => {
      const [red, green, blue] = color.map((channel) => (channel / 255 <= 0.04045 ? channel / 255 / 12.92 : ((channel / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    const [light, dark] = [luminance(front), luminance(back)].sort((left, right) => right - left);
    return (light + 0.05) / (dark + 0.05);
  }

  /** Paseo 0.22.4 自带的全部主题：surface0、surface2、次要文字；深色主题的正文与红色相同，只有一种的正文不同。 */
  const HOST_THEMES: ReadonlyArray<[string, string, string, string?]> = [
    ["#ffffff", "#f4f4f5", "#71717a", "#1a1a1e"], ["#181B1A", "#272A29", "#A1A5A4"], ["#18181b", "#27272a", "#a1a1aa"], ["#161820", "#252731", "#9a9db0"],
    ["#1f1f1e", "#2f2d2b", "#ada9a5"], ["#282c34", "#383c48", "#c8ccd8"], ["#222222", "#2f2e2c", "#9b968c", "#dad7cb"], ["#000000", "#181818", "#a1a1aa"],
  ];

  it.each(HOST_THEMES)("宿主主题 %s：执行中的按钮，文字与转圈在哪一层底色上都不低于 4.5，图标按钮的转圈不低于 3", (surface0, surface2, foregroundMuted, foreground = "#fafafa") => {
    const statusDanger = surface0 === "#ffffff" ? "#9d433b" : "#d8847b";
    const ui = resolveUiTheme({ colors: { ...theme(surface0).colors, surface2, foreground, foregroundMuted, statusDanger } }, web);
    const page = paint(ui.surface, [0, 0, 0]);
    const card = paint(ui.card, page);
    const layers = [page, card, paint(ui.raised, page), paint(ui.raised, card)];
    const failures = (["primary", "secondary", "next", "danger"] as const).flatMap((kind) => {
      const { tone, fill } = buttonColors(ui, { kind, quiet: false, busy: true });
      return layers.map((back) => paint(fill, back)).map((back) => contrast(paint(ui[tone], back), back))
        .filter((ratio) => !(ratio >= 4.5)).map((ratio) => `${kind} ${ratio.toFixed(2)}`);
    });
    expect(failures).toEqual([]);
    expect(layers.map((back) => contrast(paint(ui.textMuted, back), back)).filter((ratio) => !(ratio >= 3))).toEqual([]);
  });

  it("算法与 WCAG 的例子相符：黑白为 21，公司蓝上的白字为 7.84", () => {
    expect([contrast([0, 0, 0], [255, 255, 255]), contrast(paint("#FFFFFF", [0, 0, 0]), paint(CIS.primary, [0, 0, 0]))].map((ratio) => ratio.toFixed(2))).toEqual(["21.00", "7.84"]);
  });

  it("没有在执行的按钮颜色不变：主按钮是蓝底白字，安静的没有底色", () => {
    const ui = resolveUiTheme(theme("#ffffff"), web);
    const look = (kind: "primary" | "secondary" | "danger", quiet = false) => buttonColors(ui, { kind, quiet, busy: false });
    expect([look("primary"), look("secondary"), look("secondary", true), look("danger")]).toEqual([
      { tone: "onPrimary", fill: ui.primary }, { tone: "text", fill: ui.card }, { tone: "textMuted", fill: "transparent" }, { tone: "danger", fill: ui.card },
    ]);
  });
});

describe("收集经验", () => {
  it("N-05 标题为「收集经验」，进行中与完成后都不登记 workspace", () => {
    expect(jobTitle(jobReport(snapshot({ kind: "collect", status: "running" })))).toEqual([{ text: "收集知识：进行中" }]);
    for (const status of ["running", "succeeded", "failed"] as const) expect(needsWorkspaceRegister(snapshot({ kind: "collect", status }))).toBe(false);
  });
});
