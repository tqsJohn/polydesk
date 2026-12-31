import { describe, expect, it } from "vitest";
import type { JobSnapshot } from "../../shared/rpc";
import { isJobDone, jobProblem, withJob } from "./jobs";
import { changedSidebarName, restoreSidebarName } from "./sidebar-name";

const RENAME = { workspaceId: "wks_2", name: "work2" };
const snapshot = (status: JobSnapshot["status"]): JobSnapshot => ({ jobId: "job", kind: "reset", status, steps: [] });

it("只有在侧栏改过名称时才有要改回的；没有改过、已经是工作区名称、不在 Paseo 中的都没有", () => {
  expect(changedSidebarName("work2 按城市筛选", "work2")).toBe("work2 按城市筛选");
  expect(changedSidebarName("work3", "work2")).toBe("work3");
  for (const title of [null, "work2"]) expect(changedSidebarName(title, "work2")).toBeNull();
});

it("列表中写出侧栏显示的名称：与工作区名称相同、不在 Paseo 中的不写；没有改过而侧栏显示分支名的也写", () => {
  expect(changedSidebarName("work2 按城市筛选", "work2")).toBe("work2 按城市筛选");
  expect(changedSidebarName("main", "work2")).toBe("main");
  for (const name of [null, "work2"]) expect(changedSidebarName(name, "work2")).toBeNull();
});

describe("restoreSidebarName", () => {
  const run = async (status: JobSnapshot["status"], rename: typeof RENAME | undefined = RENAME) => {
    const calls: string[][] = [];
    const error = await restoreSidebarName(rename, snapshot(status), async (...args) => void calls.push(args));
    return { calls, error };
  };

  it("重置成功后改为工作区名称，只执行一次", async () => {
    expect(await run("succeeded")).toEqual({ calls: [["wks_2", "work2"]], error: undefined });
  });

  it("没有成功或进度丢失时不改", async () => {
    for (const status of ["failed", "lost", "running"] as const) expect(await run(status), status).toEqual({ calls: [], error: undefined });
  });

  it("没有勾选时不改", async () => {
    const calls: string[][] = [];
    expect(await restoreSidebarName(undefined, snapshot("succeeded"), async (...args) => void calls.push(args))).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("失败时不抛错，写明原因与怎样手动改", async () => {
    const reject = (message: string) => restoreSidebarName(RENAME, snapshot("succeeded"), () => Promise.reject(new Error(message)));
    expect(await reject("Workspace not found")).toBe("侧栏名称没有改回 work2：出现未识别的错误，原文为「Workspace not found」。可以在侧栏右键改名");
    expect(await reject("Transport closed")).toBe("侧栏名称没有改回 work2：与 Paseo 的连接已断开，恢复后请重试。可以在侧栏右键改名");
  });
});

describe("页面顶部的进度", () => {
  it("要改回的名称随 job 保存", () => {
    expect(withJob([], { jobId: "job", poolId: "pool", rename: RENAME })).toMatchObject([{ jobId: "job", rename: RENAME, settled: false }]);
  });

  it("改名失败时重置仍是成功，但卡片不收起，标题与添加到 Paseo 失败不同", () => {
    const [job] = withJob([], { jobId: "job", poolId: "pool", rename: RENAME }).map((entry) => ({ ...entry, settled: true, succeeded: true }));
    expect([isJobDone(job), jobProblem(job)]).toEqual([true, null]);
    const failed = { ...job, renameError: "侧栏名称没有改回 work2：超时" };
    expect([failed.succeeded, isJobDone(failed), jobProblem(failed)]).toEqual([true, false, "侧栏名称没有改回"]);
    expect(jobProblem({ ...job, errors: ["work2：添加到 Paseo 失败"] })).toBe("添加到 Paseo 失败");
  });
});
