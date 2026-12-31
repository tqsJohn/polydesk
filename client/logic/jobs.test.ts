import { describe, expect, it } from "vitest";
import type { JobSnapshot, JobStep } from "../../shared/rpc";
import { joinDesks, type JobReport, jobReport, jobSpeech, jobTitle, keepLast } from "./jobs";

const REPOS = ["backend", "frontend", "middleware"];
const MADE = "已创建";
const names = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, index) => `work${from + index}`);
const repo = (desk: string, name: string, status: JobStep["status"], message?: string): JobStep => ({ desk, repo: name, status, ...(message === undefined ? {} : { message }) });
/** 一个工作区的各仓结果相同。 */
const all = (desk: string, status: JobStep["status"], message = status === "done" ? MADE : undefined): JobStep[] => REPOS.map((name) => repo(desk, name, status, message));
const note = (desk: string, status: JobStep["status"], message: string): JobStep => ({ desk, status, message });

const snapshot = (fields: Partial<JobSnapshot>): JobSnapshot => ({ jobId: "job", kind: "expand", status: "running", steps: [], ...fields });
const title = (fields: Partial<JobSnapshot>, label?: string): string => jobTitle(jobReport(snapshot(fields), label)).map(({ text }) => text).join("");
/** 每行写成「结果 数量｜名称｜说明」。 */
const table = ({ rows }: JobReport): string[] => rows.flatMap(({ outcome, count, lines }) => lines.map(({ names: who, text }) => `${outcome} ${count}｜${who}｜${text ?? ""}`));
const rowsOf = (fields: Partial<JobSnapshot>): string[] => table(jobReport(snapshot(fields)));

describe("joinDesks", () => {
  it.each<[string, string[], string]>([
    ["三个以上连续的写成范围", names(2, 16), "work2～work16"],
    ["两个的逐个写", ["work3", "work4"], "work3、work4"],
    ["不连续的分开", [...names(2, 4), "work6", ...names(8, 11)], "work2～work4、work6、work8～work11"],
    ["前缀不同的不合并", ["work2", "work3", "desk4", "desk5", "desk6"], "work2、work3、desk4～desk6"],
    ["前缀中有数字", ["v2-work9", "v2-work10", "v2-work11"], "v2-work9～v2-work11"],
    ["没有编号的照写", ["知识来源 旧项目", "待清理目录 甲"], "知识来源 旧项目、待清理目录 甲"],
    ["一个", ["work2"], "work2"],
    ["没有", [], ""],
  ])("%s", (_title, list, expected) => {
    expect(joinDesks(list)).toBe(expected);
  });
});

describe("批量新建的进度", () => {
  const reason = "目录已存在但不由 PolyDesk 管理：/data/pool/work17。请移走该目录或使用其他编号";
  const skippedRepos = all("work17", "skipped", "未处理，原因见该工作区的说明");
  const desks = names(2, 61);
  const running: JobStep[] = [
    ...desks.flatMap((desk, index) => {
      if (desk === "work17") return skippedRepos;
      if (desk === "work34") return [repo(desk, "backend", "done", MADE), repo(desk, "frontend", "running"), repo(desk, "middleware", "pending")];
      return all(desk, index < 32 ? "done" : "pending");
    }),
    { desk: "work17", status: "failed", blockedReason: "dir_exists", message: reason },
    note("work3", "done", "已备份并覆盖根目录文件 AGENTS.md"),
    ...[...names(7, 16), ...names(18, 33)].map((desk) => note(desk, "done", "已链接知识：main")),
  ];

  it("60 个工作区：失败在最前并写明原因，完成与等待各合成一行，不写「已创建」", () => {
    expect(title({ steps: running })).toBe("新建工作区：31 / 60 完成，1 个失败");
    expect(rowsOf({ steps: running })).toEqual([
      `failed 1｜work17｜${reason}`,
      "running 1｜work34｜frontend、middleware",
      "done 31｜work2～work16、work18～work33｜",
      "done 31｜work3｜已备份并覆盖根目录文件 AGENTS.md",
      "done 31｜work7～work16、work18～work33｜已链接知识：main",
      "waiting 27｜work35～work61｜",
    ]);
  });

  it("失败数单独一段，用红字", () => {
    expect(jobTitle(jobReport(snapshot({ steps: running }))).filter(({ danger }) => danger)).toEqual([{ text: "1 个失败", danger: true }]);
  });

  it("刚开始时都在等待，即使已经写了工作区的说明", () => {
    const steps = [...names(2, 4).flatMap((desk) => all(desk, "pending")), note("work2", "done", "仓库 middleware 含 submodule")];
    expect(title({ steps })).toBe("新建工作区：0 / 3 完成");
    expect(rowsOf({ steps })).toEqual(["done 0｜work2｜仓库 middleware 含 submodule", "waiting 3｜work2～work4｜"]);
  });

  it("正在执行其他操作的工作区算作已跳过，标题写明数量", () => {
    const steps = [...all("work2", "done"), note("work3", "skipped", "工作区正在执行「重置」，结束后重试即可"), note("work4", "skipped", "删除未完成，请继续删除"), ...all("work5", "done")];
    expect(title({ status: "succeeded", steps })).toBe("新建工作区：2 / 4 完成，2 个已跳过");
    expect(rowsOf({ status: "succeeded", steps })).toEqual([
      "skipped 2｜work3｜工作区正在执行「重置」，结束后重试即可", "skipped 2｜work4｜删除未完成，请继续删除", "done 2｜work2、work5｜",
    ]);
  });

  it("根目录文件没有覆盖的工作区算完成，说明排在完成之前，相同的合并", () => {
    const text = "根目录文件 AGENTS.md 与主工作区不同，未覆盖；需要覆盖时勾选「用主工作区的文件覆盖」，会先备份";
    const steps = [...names(2, 5).flatMap((desk) => all(desk, "done")), ...names(3, 5).map((desk) => note(desk, "skipped", text))];
    expect(title({ status: "succeeded", steps })).toBe("新建工作区：4 / 4 完成");
    expect(rowsOf({ status: "succeeded", steps })).toEqual([`notice 0｜work3～work5｜${text}`, "done 4｜work2～work5｜"]);
  });

  it("各仓的失败写明仓库，原因相同的仓库与工作区都合并；没有执行的仓库跟着写", () => {
    const failed = (desk: string): JobStep[] => [
      repo(desk, "backend", "failed", "git 超时"), repo(desk, "frontend", "failed", "git 超时"), repo(desk, "middleware", "skipped", "同一工作区的 backend、frontend 需要先处理"),
    ];
    expect(rowsOf({ status: "failed", steps: names(2, 4).flatMap(failed) })).toEqual([
      "failed 3｜work2～work4｜backend、frontend：git 超时", "failed 3｜work2～work4｜middleware：同一工作区的 backend、frontend 需要先处理",
    ]);
  });

  it("失败的工作区中已经做完的说明也保留", () => {
    const steps = [repo("work2", "backend", "failed", "git 超时"), repo("work2", "frontend", "done", MADE), note("work2", "done", "已复制本地配置文件 frontend/.env.local"), ...all("work3", "done")];
    expect(rowsOf({ status: "failed", steps })).toEqual([
      "failed 1｜work2｜backend：git 超时", "done 1｜work3｜", "done 1｜work2｜已复制本地配置文件 frontend/.env.local",
    ]);
  });

  it("途中中止时，没有说明的已跳过也列出名称", () => {
    expect(rowsOf({ status: "failed", steps: [...all("work2", "skipped"), ...all("work3", "skipped")] })).toEqual(["skipped 2｜work2、work3｜"]);
  });
});

describe("进度丢失", () => {
  const steps = [...all("work2", "done"), ...all("work3", "running"), ...all("work4", "pending"), note("work5", "failed", "磁盘写满")];

  it("写出丢失之前的结果，没有结束的是结果未知", () => {
    expect(title({ status: "lost", steps })).toBe("新建工作区的进度已丢失，此前 1 / 4 完成，1 个失败");
    expect(rowsOf({ status: "lost", steps })).toEqual(["failed 1｜work5｜磁盘写满", "unknown 2｜work3、work4｜", "done 1｜work2｜"]);
  });

  it("页面重新加载之后没有以前的内容，沿用原来的文字", () => {
    expect(title({ kind: undefined, status: "lost" })).toBe("进度已丢失");
    expect(title({ kind: undefined, status: "lost" }, "重新创建")).toBe("重新创建：进度已丢失");
    expect(rowsOf({ kind: undefined, status: "lost" })).toEqual([]);
  });

  it("收到空的步骤时保留最后一次的内容；已经结束的不变，别的 job 不沿用", () => {
    const last = snapshot({ steps });
    const lost: JobSnapshot = { jobId: "job", status: "lost", steps: [] };
    expect(keepLast(last, lost)).toEqual({ ...last, status: "lost" });
    expect(keepLast({ ...last, status: "succeeded" }, lost).status).toBe("succeeded");
    expect(keepLast(null, lost)).toBe(lost);
    expect(keepLast(last, { ...lost, jobId: "other" }).steps).toEqual([]);
    expect(keepLast(last, snapshot({ status: "failed" })).status).toBe("failed");
  });
});

describe("单个工作区的操作", () => {
  const reset = (status: JobSnapshot["status"], steps: JobStep[]): Partial<JobSnapshot> => ({ kind: "reset", status, steps });

  it("按仓库计数，逐仓写", () => {
    const fields = reset("running", [repo("work4", "backend", "done", "已重置到 refs/remotes/origin/master"), repo("work4", "frontend", "running"), repo("work4", "middleware", "pending")]);
    expect(title(fields)).toBe("重置 work4：1 / 3 个仓库完成");
    expect(rowsOf(fields)).toEqual(["running 1｜frontend｜", "done 1｜backend｜已重置到 refs/remotes/origin/master", "waiting 1｜middleware｜"]);
    expect(title({ ...fields, status: "lost" })).toBe("重置 work4 的进度已丢失，此前 1 / 3 个仓库完成");
  });

  it("删除之前的备份写在进行中，不计入总数；进度丢失后结果未知", () => {
    const steps = [repo("work4", "backend", "pending"), repo("work4", "frontend", "pending"), note("work4", "running", "正在备份被 Git 忽略的文件：20 / 3000")];
    expect(title({ kind: "remove", steps })).toBe("删除 work4：0 / 2 个仓库完成");
    expect(rowsOf({ kind: "remove", steps })).toEqual(["running 0｜｜正在备份被 Git 忽略的文件：20 / 3000", "waiting 2｜backend、frontend｜"]);
    expect(rowsOf({ kind: "remove", status: "lost", steps })).toEqual(["unknown 2｜backend、frontend｜", "unknown 2｜｜正在备份被 Git 忽略的文件：20 / 3000"]);
  });

  it("有几个项目时写明是哪一个，读屏也念", () => {
    const fields = reset("running", [repo("work4", "backend", "pending")]);
    const titled = (more: Partial<JobSnapshot>): string => jobTitle(jobReport(snapshot({ ...fields, ...more }), undefined, "甲项目")).map(({ text }) => text).join("");
    expect(titled({})).toBe("重置 work4（甲项目）：0 / 1 个仓库完成");
    expect(titled({ status: "lost" })).toBe("重置 work4（甲项目）的进度已丢失，此前 0 / 1 个仓库完成");
    expect(titled({ kind: "expand", steps: all("work2", "done").concat(all("work3", "done")), status: "succeeded" })).toBe("新建工作区（甲项目）：2 / 2 完成");
    expect(jobSpeech(snapshot(fields), false, undefined, "甲项目")).toBe("重置（甲项目），work4：进行中");
    expect(jobSpeech(snapshot({ kind: undefined, status: "running" }), false, undefined, "甲项目")).toBe("进行中");
  });

  it("整个工作区的说明不带名称，不计入总数", () => {
    const fields = reset("failed", [repo("work4", "backend", "failed", "文件被占用"), repo("work4", "frontend", "skipped"), note("work4", "failed", "已重置：无；未重置：backend、frontend"), note("work4", "skipped", "知识未收集完")]);
    expect(title(fields)).toBe("重置 work4：0 / 2 个仓库完成，1 个失败，1 个已跳过");
    expect(rowsOf(fields)).toEqual([
      "failed 1｜backend｜文件被占用", "failed 1｜｜已重置：无；未重置：backend、frontend", "skipped 1｜frontend｜", "notice 0｜｜知识未收集完",
    ]);
  });

  it("别的工作区的说明写明是哪一个，不计入总数，进行中也不念", () => {
    const other = (desk: string): JobStep => ({ ...note(desk, "skipped", "有 1 条知识未收集"), isNote: true });
    const steps = [...all("work2", "done", "已重置到 main"), note("work2", "done", "已收集 0 条知识"), other("work2"), other("work3")];
    expect(title(reset("succeeded", steps))).toBe("重置 work2：3 / 3 个仓库完成");
    expect(rowsOf(reset("succeeded", steps))).toEqual([
      "notice 0｜work2、work3｜有 1 条知识未收集", "done 3｜backend、frontend、middleware｜已重置到 main", "done 3｜｜已收集 0 条知识",
    ]);
    expect(jobSpeech(snapshot(reset("running", steps)), false)).toBe("重置，work2：进行中");
    // 批量新建时同样不计入
    const many = [...all("work2", "done"), ...all("work3", "done"), other("work4")];
    expect([title({ status: "succeeded", steps: many }), rowsOf({ status: "succeeded", steps: many })]).toEqual([
      "新建工作区：2 / 2 完成", ["notice 0｜work4｜有 1 条知识未收集", "done 2｜work2、work3｜"],
    ]);
  });

  it("各仓都完成而之后的步骤失败时，标题写明未完成", () => {
    const fields = reset("failed", [...all("work4", "done", "已重置到 main"), note("work4", "failed", "清除起点记录失败")]);
    expect(title(fields)).toBe("重置 work4：未完成，3 / 3 个仓库完成");
    expect(rowsOf(fields)).toEqual(["failed 0｜｜清除起点记录失败", "done 3｜backend、frontend、middleware｜已重置到 main"]);
  });

  it("名称是用户点的操作；没有逐仓结果的仍按工作区写", () => {
    expect(title({ status: "succeeded", steps: all("work8", "done") }, "补全")).toBe("补全 work8：3 / 3 个仓库完成");
    expect(title({ status: "succeeded", steps: [note("work8", "skipped", "删除未完成，请继续删除")] })).toBe("新建工作区：0 / 1 完成，1 个已跳过");
  });

  it("只有拒绝原因、没有说明的，写出原因", () => {
    expect(rowsOf(reset("failed", [{ desk: "work4", repo: "backend", status: "failed", blockedReason: "dirty" }]))).toEqual(["failed 1｜backend｜有未提交的改动，请先提交或处理"]);
  });
});

describe("收集知识的进度", () => {
  it("逐个来源写，只有一个来源时也不按仓库计数", () => {
    const steps = [repo("work2", "backend", "done", "已收集 0 条"), note("work2", "done", "已收集 2 条"), note("待清理目录 甲", "running", "")];
    expect(title({ kind: "collect", steps })).toBe("收集知识：1 / 2 完成");
    expect(rowsOf({ kind: "collect", steps })).toEqual(["running 1｜待清理目录 甲｜", "done 1｜work2｜", "done 1｜work2｜backend：已收集 0 条", "done 1｜work2｜已收集 2 条"]);
    expect(title({ kind: "collect", steps: steps.slice(0, 2) })).toBe("收集知识：1 / 1 完成");
    expect(title({ kind: "collect" })).toBe("收集知识：进行中");
  });

  it("汇总写在主工作区上，不改变主工作区自己的结果", () => {
    const summary: JobStep = { desk: "work1", status: "skipped", message: "已收集 2 条知识；有 1 个来源未收集完", isNote: true };
    const fields: Partial<JobSnapshot> = { kind: "collect", status: "failed", steps: [note("work2", "failed", "读取失败"), note("work3", "done", "已收集 2 条"), note("work1", "done", "已收集 0 条"), summary] };
    expect(title(fields)).toBe("收集知识：2 / 3 完成，1 个失败");
    expect(rowsOf(fields)).toEqual([
      "failed 1｜work2｜读取失败", "notice 0｜work1｜已收集 2 条知识；有 1 个来源未收集完", "done 2｜work3、work1｜", "done 2｜work3｜已收集 2 条", "done 2｜work1｜已收集 0 条",
    ]);
  });
});

it("每一步的说明都找得到，不论写在哪一行", () => {
  const statuses: JobStep["status"][] = ["done", "skipped", "failed"];
  for (const kind of ["expand", "reset", "collect"] as const) for (const first of statuses) for (const second of statuses) for (const own of statuses) {
    const steps = [repo("work2", "backend", first, "甲"), repo("work2", "frontend", second, "乙"), note("work2", own, "丙")];
    const more = kind === "expand" ? [...steps, ...all("work3", "done")] : steps;
    const text = rowsOf({ kind, status: "failed", steps: more }).join();
    for (const message of ["甲", "乙", "丙"]) expect(text, `${kind} ${first} ${second} ${own}`).toContain(message);
  }
});

describe("建立代码索引的进度", () => {
  const steps: JobStep[] = [{ desk: "work3", status: "done" }, { desk: "work4", status: "running" }];

  it("进行中写明可以照常使用，结束之后不写", () => {
    expect(title({ kind: "index", steps })).toBe("建立代码索引：1 / 2 完成，可以照常使用工作区");
    expect(rowsOf({ kind: "index", steps })).toEqual(["running 1｜work4｜", "done 1｜work3｜"]);
    expect(title({ kind: "index", status: "succeeded", steps: [steps[0]] })).toBe("建立代码索引：1 / 1 完成");
  });

  it("失败时写明原因", () => {
    const failed: JobStep = { desk: "work4", status: "failed", message: "找不到 maestro" };
    expect(title({ kind: "index", status: "failed", steps: [steps[0], failed] })).toBe("建立代码索引：1 / 2 完成，1 个失败");
    expect(rowsOf({ kind: "index", status: "failed", steps: [failed] })).toEqual(["failed 1｜work4｜找不到 maestro"]);
  });
});
