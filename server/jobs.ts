// job 只在内存中：插件进程退出后全部丢失，订阅者得到 lost，再以书桌的持久状态为准。
import { randomUUID } from "node:crypto";
import type { JobSnapshot, JobStep } from "../shared/rpc";
import type { JobControl, Jobs, JobSpec } from "./types";

interface Job {
  poolId: string;
  snapshot: JobSnapshot;
  watchers: Set<(snapshot: JobSnapshot) => void>;
  aborted: boolean;
}

/** 推送的是拷贝，订阅者改动它不影响 job。 */
function send(job: Job, push: (snapshot: JobSnapshot) => void): void {
  try {
    push(structuredClone(job.snapshot));
  } catch (error) {
    // 一个订阅者出错不能影响其他订阅者，更不能中断 job
    console.error(`推送 job ${job.snapshot.jobId} 的快照失败`, error);
  }
}

function publish(job: Job): void {
  for (const push of job.watchers) send(job, push);
}

function createControl(job: Job): JobControl {
  const { snapshot } = job;
  const change = (update: () => void): void => {
    // run 返回之后迟到的更新不得改动已经公布的结果
    if (snapshot.status !== "running") return;
    update();
    publish(job);
  };
  return {
    step(key, patch) {
      change(() => {
        const found = snapshot.steps.find((step) => step.desk === key.desk && step.repo === key.repo);
        if (found) Object.assign(found, patch);
        else snapshot.steps.push({ ...key, status: "pending", ...patch });
      });
    },
    addDeskStep(step) {
      change(() => {
        snapshot.steps.push({ ...step });
      });
    },
    trackDeskStep(step) {
      const added = { ...step };
      change(() => {
        snapshot.steps.push(added);
      });
      return (patch) => change(() => {
        Object.assign(added, patch);
      });
    },
    abort(reason) {
      if (job.aborted) return;
      change(() => {
        job.aborted = true;
        if (reason.blockedReason) snapshot.blockedReason = reason.blockedReason;
        if (reason.needsConfirm) snapshot.needsConfirm = [...reason.needsConfirm];
        if (reason.lastFetchAt) snapshot.lastFetchAt = reason.lastFetchAt;
      });
    },
  };
}

/** 给 run 结束时仍没有结果的 step 定下结果；failure 为 run 抛出的错误说明，没有抛错时为 null。 */
function settleSteps(job: Job, failure: string | null): void {
  const { steps } = job.snapshot;
  const unfinished = steps.filter((step) => step.status === "pending" || step.status === "running");
  const outcome: Pick<JobStep, "status" | "message"> = job.aborted
    ? { status: "skipped" }
    : { status: "failed", message: failure ?? "操作结束时该步骤没有结果" };
  for (const step of unfinished) Object.assign(step, outcome);
  // 没有 step 能带上这个错误时另加一条，否则它不会出现在结果中
  if (failure !== null && (job.aborted || unfinished.length === 0)) {
    steps.push({ desk: steps[0]?.desk ?? "", status: "failed", message: failure });
  }
}

async function execute(job: Job, spec: JobSpec): Promise<void> {
  let failure: string | null = null;
  try {
    await spec.run(createControl(job));
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  settleSteps(job, failure);
  // 先释放锁再推送结束快照，否则客户端紧接着的调用会把这张书桌当作忙
  for (const lease of spec.leases) {
    try {
      lease.release();
    } catch (error) {
      console.error(`job ${job.snapshot.jobId} 释放工作区锁失败`, error);
    }
  }
  const failed = job.aborted || job.snapshot.steps.some((step) => step.status === "failed");
  job.snapshot.status = failed ? "failed" : "succeeded";
  publish(job);
}

export function createJobs(options: { newId?: () => string } = {}): Jobs {
  const newId = options.newId ?? randomUUID;
  const jobs = new Map<string, Job>(); // 结束的 job 不删除，很快结束的 job 也能读到结果
  return {
    start(spec) {
      const jobId = newId();
      const job: Job = {
        poolId: spec.poolId,
        snapshot: { jobId, kind: spec.kind, status: "running", steps: structuredClone(spec.steps) },
        watchers: new Set(),
        aborted: false,
      };
      jobs.set(jobId, job);
      for (const lease of spec.leases) lease.setJobId(jobId);
      queueMicrotask(() => void execute(job, spec));
      return jobId;
    },
    running: (poolId) => [...jobs.values()].filter((job) => job.poolId === poolId && job.snapshot.status === "running").map(({ snapshot }) => snapshot.jobId),
    get(jobId) {
      const job = jobs.get(jobId);
      return job ? structuredClone(job.snapshot) : null;
    },
    watch(jobId, push) {
      const job = jobs.get(jobId);
      if (!job) {
        push({ jobId, status: "lost", steps: [] });
        return () => undefined;
      }
      // 包一层，同一个 push 订阅两次时可以分别取消
      const watcher = (snapshot: JobSnapshot): void => push(snapshot);
      job.watchers.add(watcher);
      send(job, watcher);
      return () => void job.watchers.delete(watcher);
    },
  };
}
