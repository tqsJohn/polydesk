// 新建、补全与重新创建共用：发出 expand 请求、显示进度，并处理需要用户决定后重试的两种情况：新子仓没有主干、fetch 失败。
// job 的收尾由页面负责。重新注册会重建缺失的归属标记，所以只在用户点按钮时才发出。
import { useState } from "react";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView, View } from "react-native"; // 宿主的 ScrollView 会接管底部面板的手势，不能嵌套使用
import { type DiscoveredRepo, expandPoolRpc, type JobSnapshot, registerPoolRpc } from "../../shared/rpc";
import { useSubmit } from "../hooks/submissions";
import { expandOutcome } from "../logic/expand";
import { blockedText, type Hint, type Problem, thrownProblem, trunkHint } from "../logic/messages";
import type { UiTheme } from "../theme";
import { Button, Checkbox, Choices, type DialogAction, Notice, Outcome, Row, UiText } from "./controls";
import { JobProgress } from "./JobProgress";
import type { PoolDialogProps } from "./types";

type ExpandInput = RpcInput<typeof expandPoolRpc>;
type ExpandRange = Pick<ExpandInput, "startIndex" | "endIndex">;

export type ExpandJob = ReturnType<typeof useExpandJob>;

/** name 是没有完成时提示中的操作名称；label 是进度标题中的，省略时为「新建工作区」。 */
export function useExpandJob({ pool, onJobStarted, name, label }: Pick<PoolDialogProps, "pool" | "onJobStarted"> & { name: string; label?: string }) {
  const expandPool = useRpc(expandPoolRpc);
  const registerPool = useRpc(registerPoolRpc);
  const submit = useSubmit();
  const [syncTemplates, setSyncTemplates] = useState(true);
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState<"expand" | "load" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]); // 保留到对话框关闭
  // 需要用户决定后重试时，沿用这次的参数
  const [request, setRequest] = useState<ExpandInput | null>(null);
  const [missing, setMissing] = useState<string[]>([]); // 没有主干的新子仓
  const [candidates, setCandidates] = useState<DiscoveredRepo[] | null>(null); // 用户读取之前为 null
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [jobId, setJobId] = useState<string | null>(null);
  const [finished, setFinished] = useState<JobSnapshot | null>(null);

  const outcome = finished === null ? null : expandOutcome(finished);
  const running = jobId !== null && finished === null;
  const unchosen = (candidates ?? []).map(({ name }) => name).filter((name) => chosen[name] === undefined);

  /** 请求失败时显示原因，不抛错。 */
  async function attempt(kind: "expand" | "load" | "save", task: () => Promise<Problem | null>): Promise<Problem | null> {
    setBusy(kind);
    setError(null);
    try {
      return await task();
    } catch (failure) {
      const problem = thrownProblem(failure);
      setError(problem.text);
      return problem;
    } finally {
      setBusy(null);
    }
  }

  async function expand(input: ExpandInput): Promise<Problem | null> {
    setRequest(input);
    setJobId(null);
    setFinished(null);
    setMissing([]);
    setCandidates(null);
    setChosen({});
    const output = await expandPool(input);
    if (output.jobId !== undefined) {
      setJobId(output.jobId);
      onJobStarted(output.jobId, label);
    }
    if (output.needsDefaultRef !== undefined) {
      setMissing(output.needsDefaultRef);
      return { kind: "decide", text: missingText(output.needsDefaultRef) };
    }
    if (output.blockedReason === undefined) return null;
    const text = blockedText(output.blockedReason);
    setError(text);
    return { kind: "failed", text };
  }

  async function register(repos?: Array<{ name: string; defaultRef: string }>): Promise<RpcOutput<typeof registerPoolRpc>> {
    const output = await registerPool({ name: pool.name, rootDir: pool.rootDir, repos });
    setWarnings((current) => [...new Set([...current, ...output.warnings])]);
    if (output.blockedReason !== undefined) setError(blockedText(output.blockedReason));
    return output;
  }

  // 还没有选择，途中关闭也不用提示，所以不算提交
  const loadRefs = (): Promise<unknown> => attempt("load", async () => {
    const output = await register();
    if (output.blockedReason === undefined) setCandidates(output.discoveredRepos.filter(({ name }) => missing.includes(name)));
    return null;
  });

  const saveRefs = (input: ExpandInput): Promise<void> => submit(name, () => attempt("save", async () => {
    const output = await register(Object.entries(chosen).map(([repo, defaultRef]) => ({ name: repo, defaultRef })));
    const { blockedReason, warnings: lines } = output;
    if (blockedReason !== undefined) return { kind: "failed", text: blockedText(blockedReason), lines };
    return (await expand(input)) ?? (lines.length === 0 ? null : { kind: "decide", text: "基准分支已保存，但有需要留意的内容", lines });
  }));

  const start = (input: ExpandInput): void => void submit(name, () => attempt("expand", () => expand(input)));

  /** 底栏：正在选择主干时换成保存并重试，fetch 失败后多一个按钮，其余时候就是 submit。 */
  function footer(submit: DialogAction): { hint: Hint | null; actions: DialogAction[] } {
    if (request !== null && candidates !== null) {
      return {
        hint: trunkHint(unchosen),
        actions: [{
          kind: "primary", label: "保存基准分支并重试", testID: "polydesk-expand-save-refs", onPress: () => void saveRefs(request),
          busy: busy === "save", disabled: busy !== null || unchosen.length > 0,
        }],
      };
    }
    const retryStale: DialogAction[] = request === null || !outcome?.needsStaleConfirm ? [] : [{
      label: "使用本地的基准分支继续", testID: "polydesk-expand-confirm-stale", disabled: busy !== null || running,
      onPress: () => start({ ...request, confirmStaleBase: true }),
    }];
    return { hint: null, actions: [...retryStale, submit] };
  }

  return {
    start(range: ExpandRange): void {
      start({ poolId: pool.id, ...range, syncTemplates, forceOverwriteTemplates: syncTemplates && force });
    },
    footer,
    busy,
    /** 不能改动表单：正在请求或执行，或正在选择主干，之后会沿用上次的参数重试。 */
    locked: busy !== null || running || candidates !== null,
    /** 已交给服务端，关闭对话框不影响它。 */
    submitted: busy === "expand" || busy === "save" || running,
    /** 成功的那一次的编号，没有成功时为 null。 */
    succeeded: finished?.status === "succeeded" ? request : null,
    syncTemplates, setSyncTemplates, force, setForce,
    error, warnings, missing, candidates, chosen, setChosen, loadRefs,
    jobId, label, setFinished,
    problems: outcome?.problems ?? [],
  };
}

const missingText = (repos: readonly string[]): string => `新仓库 ${repos.join("、")} 未检测到基准分支，没有改动任何工作区`;

export function TemplateOptions({ ui, job, testID }: { ui: UiTheme; job: ExpandJob; testID: string }) {
  const { syncTemplates, setSyncTemplates, force, setForce, locked } = job;
  return (
    <View style={{ gap: 4 }}>
      <Checkbox ui={ui} label="同步根目录文件" testID={`${testID}-sync`} checked={syncTemplates} disabled={locked} onToggle={() => setSyncTemplates(!syncTemplates)} />
      <Checkbox
        ui={ui} label="用主工作区的文件覆盖（先备份）" testID={`${testID}-force`} checked={syncTemplates && force}
        disabled={locked || !syncTemplates} onToggle={() => setForce(!force)}
      />
    </View>
  );
}

/** 请求发出之后的内容。没有完成的逐项原因在 JobProgress 中，不再另列一遍。 */
export function ExpandProgress({ ui, job }: { ui: UiTheme; job: ExpandJob }) {
  const { warnings, missing, jobId, label, setFinished, error } = job;
  return (
    <Outcome>
      {warnings.length === 0 ? null : (
        <Notice ui={ui} tone="warning" spoken={warnings.join("。")}>
          {warnings.map((line, index) => <UiText key={index} ui={ui} size={13}>{line}</UiText>)}
        </Notice>
      )}
      {missing.length === 0 ? null : <MissingRefs ui={ui} job={job} />}
      {jobId === null ? null : <JobProgress key={jobId} jobId={jobId} label={label} ui={ui} onSettled={setFinished} />}
      {error === null ? null : <Notice ui={ui} tone="danger">{error}</Notice>}
    </Outcome>
  );
}

function MissingRefs({ ui, job: { missing, candidates, chosen, setChosen, busy, loadRefs } }: { ui: UiTheme; job: ExpandJob }) {
  return (
    <View style={{ gap: 10 }}>
      <Notice ui={ui} tone="warning">{missingText(missing)}</Notice>
      <Row>
        <Button ui={ui} label="加载可选的基准分支" testID="polydesk-expand-load-refs" onPress={() => void loadRefs()} busy={busy === "load"} disabled={busy !== null} />
      </Row>
      <UiText ui={ui} size={12} tone="textMuted">加载与保存时会更新项目记录；归属文件缺失时会自动重建。</UiText>
      {candidates?.map(({ name, candidateRefs }) => (
        <View key={name} testID={`polydesk-expand-ref-${name}`} style={{ gap: 6 }}>
          <UiText ui={ui} size={13} bold>{`${name}：请选择基准分支`}</UiText>
          {candidateRefs.length === 0 ? <UiText ui={ui} size={13}>该仓库没有任何分支，请先提交一次</UiText> : (
            <ScrollView nestedScrollEnabled style={{ maxHeight: 200 }}>
              <Choices
                ui={ui}
                label={`${name} 的基准分支`}
                items={candidateRefs.map((ref) => ({ key: ref, label: ref, testID: `polydesk-expand-ref-${name}-${ref}` }))}
                selected={chosen[name]}
                onSelect={(ref) => setChosen((current) => ({ ...current, [name]: ref }))}
                disabled={busy !== null}
                columns={1}
              />
            </ScrollView>
          )}
        </View>
      ))}
    </View>
  );
}
