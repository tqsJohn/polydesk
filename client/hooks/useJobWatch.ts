import { useEffect, useRef, useState } from "react";
import { useSubscription } from "@getpaseo/plugin/client";
import { type JobSnapshot, jobWatchSubscription } from "../../shared/rpc";
import { isReconnecting, keepLast } from "../logic/jobs";
import { useHostOnline } from "./host";

const RETRY_MS = 2_000;

/** jobId 为 null 时不监听。onSettled 在 job 结束（含进度丢失）时调用，每个 jobId 只调用一次。 */
export function useJobWatch(
  jobId: string | null,
  onSettled?: (snapshot: JobSnapshot) => void,
): { snapshot: JobSnapshot | null; reconnecting: boolean } {
  const online = useHostOnline();
  const [attempt, setAttempt] = useState(0);
  const [received, setReceived] = useState<JobSnapshot | null>(null);
  const settledJobId = useRef<string | null>(null);

  const subscription = useSubscription(jobWatchSubscription, { jobId: jobId ?? "none", attempt }, (event) => {
    if (event.jobId !== jobId) return;
    setReceived((last) => keepLast(last, event));
    if (event.status === "running" || settledJobId.current === jobId) return;
    settledJobId.current = jobId;
    onSettled?.(event);
  });

  const snapshot = received?.jobId === jobId ? received : null; // jobId 变化后不再显示原来的快照
  const watching = jobId !== null && (snapshot === null || snapshot.status === "running");
  const disconnected = watching && (subscription.status === "error" || subscription.status === "closed");

  // 宿主重新连上后通常会自行恢复订阅；停在 error 或 closed 的，只有 input 变化才会重新订阅
  useEffect(() => {
    if (!disconnected) return;
    const timer = setTimeout(() => setAttempt((current) => current + 1), RETRY_MS);
    return () => clearTimeout(timer);
  }, [disconnected, attempt]);

  return { snapshot, reconnecting: watching && isReconnecting({ online, subscription: subscription.status, received: snapshot !== null }) };
}
