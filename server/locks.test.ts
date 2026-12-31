import { describe, expect, it } from "vitest";
import { createDeskLocks, createKeyedQueue, deskKey } from "./locks";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe("createKeyedQueue", () => {
  it("同一 key 依次执行，不同 key 互不等待", async () => {
    const queue = createKeyedQueue();
    const first = gate();
    const events: string[] = [];
    const a1 = queue.run("a", async () => {
      events.push("a1 开始");
      await first.opened;
      events.push("a1 结束");
    });
    const a2 = queue.run("a", async () => void events.push("a2"));
    await queue.run("b", async () => void events.push("b"));
    expect(events).toEqual(["a1 开始", "b"]);
    first.open();
    await Promise.all([a1, a2]);
    expect(events).toEqual(["a1 开始", "b", "a1 结束", "a2"]);
  });

  it("前一个任务抛错时，错误只交给它的调用方，后面的任务照常执行", async () => {
    const queue = createKeyedQueue();
    const failed = queue.run("a", async () => {
      throw new Error("boom");
    });
    const thrown = queue.run("a", () => {
      throw new Error("同步抛错");
    });
    const next = queue.run("a", async () => "done");
    await expect(failed).rejects.toThrow("boom");
    await expect(thrown).rejects.toThrow("同步抛错");
    await expect(next).resolves.toBe("done");
  });

  it("队列清空之后同一 key 可以再次使用", async () => {
    const queue = createKeyedQueue();
    expect(await queue.run("a", async () => 1)).toBe(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await queue.run("a", async () => 2)).toBe(2);
  });
});

describe("createDeskLocks", () => {
  const key = deskKey("pool-1", "work2");
  const request = { operation: "reset", signature: "reset" } as const;

  it("deskKey 由池 ID 与书桌名组成", () => {
    expect(key).toBe("pool-1/work2");
  });

  it("已被占用时返回 null，不等待；释放后可以重新取得", () => {
    const locks = createDeskLocks();
    const lease = locks.tryAcquire(key, request);
    expect(lease).not.toBeNull();
    expect(locks.tryAcquire(key, { operation: "remove", signature: "remove" })).toBeNull();
    expect(locks.tryAcquire(deskKey("pool-1", "work3"), request)).not.toBeNull();
    lease?.release();
    expect(locks.holder(key)).toBeNull();
    expect(locks.tryAcquire(key, request)).not.toBeNull();
  });

  it("holder 给出占用者，setJobId 之后带 jobId，不改动传入的对象", () => {
    const locks = createDeskLocks();
    const holder = { operation: "expand", signature: "true,false" } as const;
    const lease = locks.tryAcquire(key, holder);
    expect(locks.holder(key)).toEqual(holder);
    lease?.setJobId("job-1");
    expect(locks.holder(key)).toEqual({ ...holder, jobId: "job-1" });
    expect(holder).not.toHaveProperty("jobId");
  });

  it("重复释放没有效果，也不会释放或改动后来者的锁", () => {
    const locks = createDeskLocks();
    const old = locks.tryAcquire(key, request);
    old?.release();
    old?.release();
    const next = locks.tryAcquire(key, { operation: "remove", signature: "remove" });
    next?.setJobId("job-2");
    old?.release();
    old?.setJobId("job-old");
    expect(locks.holder(key)).toEqual({ operation: "remove", signature: "remove", jobId: "job-2" });
  });
});
