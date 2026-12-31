import { useCallback, useEffect, useState } from "react";
import { errorText } from "../logic/messages";

interface ResourceState<T> { data: T | null; error: string | null; loading: boolean }

/** deps 变化或 reload 时重新读取。读取期间与失败时保留旧 data；只采用最后一次读取的结果。 */
export function useResource<T>(load: () => Promise<T>, deps: readonly unknown[]): ResourceState<T> & { reload(): void } {
  const [state, setState] = useState<ResourceState<T>>({ data: null, error: null, loading: true });
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((current) => current + 1), []);

  useEffect(() => {
    let latest = true;
    setState((current) => ({ ...current, loading: true }));
    load().then(
      (data) => {
        if (latest) setState({ data, error: null, loading: false });
      },
      (error: unknown) => {
        if (latest) setState(({ data }) => ({ data, error: errorText(error), loading: false }));
      },
    );
    return () => {
      latest = false;
    };
  }, [...deps, version]);

  return { ...state, reload };
}
