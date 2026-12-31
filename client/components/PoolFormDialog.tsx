// 注册与修改设置。打开时只用已读到的设置预填；重建归属标记的请求只在用户点「重新发现子仓」或提交时发出。
import { useContext, useId, useState } from "react";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView, View } from "react-native"; // 宿主的 ScrollView 会接管底部面板的手势，不能嵌套使用
import { type DiscoveredRepo, type PoolSummary, registerPoolRpc, takeoverPoolRpc } from "../../shared/rpc";
import { AnnouncerContext, useAnnouncement } from "../hooks/announce";
import { useSubmit } from "../hooks/submissions";
import { useCopy } from "../hooks/useCopy";
import { poolFormFilled } from "../logic/filled";
import { blockedText, type Hint, type Problem, takeoverText, thrownProblem, trunkHint } from "../logic/messages";
import { addedText, AGENT_RULE_LINE, closesAfterSubmit, formProblem, orderRefs, type PoolForm, poolForm, registerLeftover, toRegisterInput, wrongField } from "../logic/register-form";
import type { UiTheme } from "../theme";
import { Button, Choices, Dialog, type DialogAction, Field, Notice, Outcome, Row, UiText } from "./controls";

type RegisterOutput = RpcOutput<typeof registerPoolRpc>;
/** submit 是注册或保存设置，rediscover 是重新发现子仓。接管成功后重发原来的那一个。 */
type RequestKind = "submit" | "rediscover";

const SAVED = "设置已保存";

interface PoolFormDialogProps {
  open: boolean;
  onClose(): void;
  /** 为 null 时是注册新系统。 */
  pool: PoolSummary | null;
  ui: UiTheme;
  /** 注册、保存、重新发现或接管成功后调用。 */
  onChanged(): void;
}

export function PoolFormDialog({ open, onClose, pool, ui, onChanged }: PoolFormDialogProps) {
  const registerPool = useRpc(registerPoolRpc);
  const takeoverPool = useRpc(takeoverPoolRpc);
  // 与打开时（或上次保存后）的设置比较得出改动，不受页面重新读取影响
  const [saved, setSaved] = useState(pool);
  const [form, setForm] = useState(() => poolForm(pool));
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [discovered, setDiscovered] = useState<DiscoveredRepo[]>([]);
  const [result, setResult] = useState<{ kind: RequestKind; output: RegisterOutput } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(form); // 最近一次提交的内容
  const [busy, setBusy] = useState<RequestKind | "takeover" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [showMore, setShowMore] = useState(pool !== null);
  const { say } = useContext(AnnouncerContext);
  const submit = useSubmit();
  const ofPool = (verb: string): string => (pool === null ? verb : `${verb}（${pool.name}）`);
  const nameOf = (kind: RequestKind): string => (kind === "rediscover" ? ofPool("重新扫描仓库") : pool === null ? "添加多仓项目" : ofPool("保存设置"));

  function change(key: keyof PoolForm, value: string): void {
    setForm((current) => ({ ...current, [key]: value }));
    if (key !== "rootDir" && key !== "mainDeskName") return;
    // 已发现的子仓属于原来的目录
    setDiscovered([]);
    setChosen({});
    setResult(null);
  }

  async function send(kind: RequestKind): Promise<void> {
    const problem = formProblem(form, saved);
    setSent(form);
    if (kind === "submit" && problem !== null) {
      setError(problem);
      return;
    }
    await submit(nameOf(kind), () => request(kind));
  }

  async function request(kind: RequestKind): Promise<Problem | null> {
    const input: RpcInput<typeof registerPoolRpc> =
      kind === "submit" ? toRegisterInput(form, saved, chosen) : { name: form.name, rootDir: form.rootDir };
    setBusy(kind);
    setError(null);
    setResult(null);
    try {
      const output = await registerPool(input);
      setResult({ kind, output });
      // 修改设置时没有点过重新发现，就不出现主干选项
      const showRepos = pool === null || kind === "rediscover" || discovered.length > 0;
      if (output.blockedReason === undefined && showRepos) setDiscovered(output.discoveredRepos);
      const done = kind === "rediscover" ? "扫描完成" : pool === null ? addedText(output.existed) : SAVED;
      const leftover = registerLeftover(output, done);
      if (!output.ok) return leftover;
      onChanged();
      if (kind === "rediscover" || output.pool === undefined) return leftover;
      setSaved(output.pool);
      setForm(poolForm(output.pool));
      setChosen({});
      if (!closesAfterSubmit(pool === null, output)) return leftover;
      say(done); // 对话框立即关闭，看得见的提示不会出现
      onClose();
      return null;
    } catch (failure) {
      const problem = thrownProblem(failure);
      setError(problem.text);
      return problem;
    } finally {
      setBusy(null);
    }
  }

  async function takeover(retry: RequestKind): Promise<Problem & { name?: string } | null> {
    setBusy("takeover");
    setError(null);
    try {
      const { blockedReason } = await takeoverPool({ rootDir: form.rootDir.trim() });
      if (blockedReason !== undefined) {
        const text = blockedText(blockedReason);
        setError(text);
        return { kind: "failed", text };
      }
    } catch (failure) {
      const problem = thrownProblem(failure);
      setError(problem.text);
      return problem;
    } finally {
      setBusy(null);
    }
    onChanged();
    setConfirming(false);
    const problem = await request(retry); // 与接管是同一次提交，途中关闭对话框也要接着做完
    return problem && { ...problem, name: nameOf(retry) };
  }

  const errorId = useId();
  const wrong = error === null ? null : wrongField(error);
  const field = (key: keyof PoolForm) => ({
    ui, value: form[key], disabled: busy !== null, onChangeText: (value: string) => change(key, value),
    problemId: key === wrong && form[key] === sent[key] ? errorId : undefined,
  });
  const editing = pool !== null;
  const output = result?.output;
  // 没有分支可选的仓不阻止提交：用户补上提交后再点一次即可重新读取
  const unchosen = editing ? [] : discovered.filter(({ name, defaultRef, candidateRefs }) =>
    defaultRef === undefined && candidateRefs.length > 0 && chosen[name] === undefined).map(({ name }) => name);
  useAnnouncement(result?.kind === "rediscover" && result.output.ok ? `扫描完成，共 ${discovered.length} 个仓库` : null);
  const stage = confirming && result ? "takeover" : !editing && output?.ok ? "added" : "form";

  function footer(): { hint?: Hint | null; actions?: DialogAction[] } {
    if (stage === "added") return {};
    if (stage === "takeover" && result) {
      return {
        actions: [
          {
            label: "返回", testID: "polydesk-takeover-back", disabled: busy !== null,
            onPress: () => {
              setError(null);
              setConfirming(false);
            },
          },
          { kind: "danger", label: "确认接管", testID: "polydesk-takeover-confirm", onPress: () => void submit(ofPool("手动接管"), () => takeover(result.kind)), busy: busy !== null },
        ],
      };
    }
    return {
      hint: trunkHint(unchosen),
      actions: [{
        kind: "primary", label: editing ? "保存设置" : "添加", testID: "polydesk-register-submit", onPress: () => void send("submit"),
        busy: busy === "submit", disabled: busy !== null || unchosen.length > 0,
      }],
    };
  }

  function renderBody() {
    if (stage === "takeover") {
      return (
        <>
          <UiText ui={ui}>{takeoverText(form.rootDir.trim())}</UiText>
          <Warnings ui={ui} warnings={output?.warnings ?? []} />
          {error === null ? null : <Notice ui={ui} tone="danger">{error}</Notice>}
        </>
      );
    }
    if (stage === "added") {
      return (
        <>
          <Notice ui={ui} tone="success">{addedText(output?.existed)}</Notice>
          {output?.maestroDetected ? <MaestroHint ui={ui} next="请在该项目的设置中开启" /> : null}
          <Warnings ui={ui} warnings={output?.warnings ?? []} />
        </>
      );
    }
    return (
      <>
        {editing ? (
          <>
            <Field ui={ui} label="项目名称" value={form.name} />
            <Field ui={ui} label="项目根目录" value={form.rootDir} />
            <Field ui={ui} label="主工作区目录名" value={form.mainDeskName} />
          </>
        ) : (
          <>
            <Field {...field("name")} label="项目名称" testID="polydesk-register-name" autoFocus={!ui.compact} />
            <Field {...field("rootDir")} label="项目根目录" testID="polydesk-register-root" hint="绝对路径。主工作区位于此目录下，新工作区也创建在此目录下。" />
            <Field {...field("mainDeskName")} label="主工作区目录名" testID="polydesk-register-main" placeholder="work1" />
          </>
        )}
        <Field
          {...field("deskPrefix")}
          label="工作区名称前缀"
          testID="polydesk-register-prefix"
          placeholder="work"
          hint={editing ? "只影响之后新建的工作区。" : undefined}
        />
        {showMore ? (
          <>
            <Field {...field("syncFiles")} label="根目录文件" multiline autoFocus={!editing} hint={`相对主工作区的路径，每行一项，新建工作区时复制。${listHint(editing)}`} />
            <Field {...field("copyIgnoredFiles")} label="本地配置文件" multiline hint="被 Git 忽略但新工作区需要的文件，格式为 <仓库>/<路径>，每行一项。" />
            <Field {...field("cacheDirNames")} label="缓存目录名" multiline hint={`删除工作区时直接删除、不备份的目录名，每行一项。${listHint(editing)}`} />
            <View style={{ gap: 6 }}>
              <UiText ui={ui} size={13} bold>知识引擎</UiText>
              <Choices
                ui={ui} label="知识引擎" items={ENGINES} selected={form.knowledgeEngine} disabled={busy !== null}
                onSelect={(engine) => change("knowledgeEngine", engine)}
              />
              <UiText ui={ui} size={12} tone="textMuted">选择 Maestro 后，新工作区可以搜索主工作区的知识。主工作区须已有 .workflow/。</UiText>
            </View>
            {form.knowledgeEngine === "maestro" ? (
              <Field
                {...field("knowledgeSources")}
                label="知识来源"
                testID="polydesk-register-knowledge-sources"
                multiline
                placeholder="old1=/data/old/work1"
                hint="以只读方式接入其他目录的 knowhow 与 domain，不含 spec。每行一个，格式为 <名称>=<绝对路径>。"
              />
            ) : null}
            {form.knowledgeEngine === "maestro" ? <AgentRule ui={ui} /> : null}
          </>
        ) : (
          <Row><Button ui={ui} label="更多设置" expanded={false} onPress={() => setShowMore(true)} /></Row>
        )}

        <View style={{ gap: 10 }}>
          <UiText ui={ui} size={13} bold>各仓库的基准分支</UiText>
          {discovered.length > 0
            ? discovered.map((repo) => (
                <RepoTrunk
                  key={repo.name}
                  ui={ui}
                  repo={repo}
                  mode={trunkMode(repo, saved)}
                  selected={chosen[repo.name]}
                  onSelect={(ref) => setChosen((current) => ({ ...current, [repo.name]: ref }))}
                />
              ))
            : saved?.repos.map(({ name, defaultRef }) => <UiText key={name} ui={ui} size={13}>{`${name}：${defaultRef}`}</UiText>)}
          {!editing && discovered.length === 0 ? <UiText ui={ui} size={12} tone="textMuted">添加时自动识别主工作区中的仓库及其基准分支。</UiText> : null}
          {editing ? (
            <>
              <Row>
                <Button
                  ui={ui}
                  label="重新扫描仓库"
                  testID="polydesk-pool-rediscover"
                  onPress={() => void send("rediscover")}
                  busy={busy === "rediscover"}
                  disabled={busy !== null}
                />
              </Row>
              <UiText ui={ui} size={12} tone="textMuted">重新识别主工作区中的仓库与可选的基准分支。归属文件缺失时会自动重建。</UiText>
            </>
          ) : null}
        </View>

        {editing ? <UiText ui={ui} size={12} tone="textMuted">保存时会更新项目记录；归属文件缺失时会自动重建。</UiText> : null}
        <Outcome>
          {editing && result?.kind === "submit" && output?.ok ? <Notice ui={ui} tone="success">{SAVED}</Notice> : null}
          {output?.maestroDetected ? <MaestroHint ui={ui} /> : null}
          {editing && output && output.needsDefaultRef.length > 0 ? (
            <Notice ui={ui} tone="warning">
              {`以下仓库未设置基准分支：${output.needsDefaultRef.join("、")}。${discovered.length > 0 ? "请在上方选择后保存。" : "点「重新扫描仓库」选择。"}`}
            </Notice>
          ) : null}
          {output?.blockedReason ? <Notice ui={ui} tone="danger">{blockedText(output.blockedReason)}</Notice> : null}
          {output?.warnings.length ? <Warnings ui={ui} warnings={output.warnings} /> : null}
          {output?.blockedReason === "not_owner" ? (
            <Row><Button ui={ui} kind="danger" label="手动接管" testID="polydesk-register-takeover" onPress={() => setConfirming(true)} /></Row>
          ) : null}
          {error === null ? null : <Notice ui={ui} id={errorId} tone="danger">{error}</Notice>}
        </Outcome>
      </>
    );
  }

  return (
    <Dialog
      ui={ui}
      title={editing ? `设置：${pool.name}` : "添加多仓项目"}
      open={open}
      onClose={onClose}
      closeTestID="polydesk-register-close"
      dirty={stage !== "added" && busy !== "submit" && poolFormFilled(form, saved, chosen)}
      {...footer()}
    >
      {renderBody()}
    </Dialog>
  );
}

const ENGINES = [
  { key: "none", label: "不使用", testID: "polydesk-register-engine-none" },
  { key: "maestro", label: "Maestro", testID: "polydesk-register-engine-maestro" },
] as const;

/** 与警告分开显示：它不是问题，不需要处理也能继续使用。 */
function MaestroHint({ ui, next }: { ui: UiTheme; next?: string }) {
  return (
    <Notice ui={ui}>
      <UiText ui={ui}>主工作区已有 .workflow/，可以开启 Maestro 知识共享</UiText>
      {next === undefined ? null : <UiText ui={ui} size={13}>{next}</UiText>}
    </Notice>
  );
}

function AgentRule({ ui }: { ui: UiTheme }) {
  const { outcome, copy } = useCopy();
  return (
    <View style={{ gap: 6 }}>
      <UiText ui={ui} size={13} bold>Agent 规则</UiText>
      <UiText ui={ui} size={13}>{AGENT_RULE_LINE}</UiText>
      <Row>
        <Button ui={ui} label="复制" testID="polydesk-register-copy-rule" onPress={() => copy(AGENT_RULE_LINE)} />
        {outcome === null ? null : <UiText ui={ui} size={12} tone="textMuted">{outcome.message}</UiText>}
      </Row>
      <UiText ui={ui} size={12} tone="textMuted">加入主工作区的 AGENTS.md，并将该文件保留在「根目录文件」中。以前加过读取 .polydesk-slot.json 那一行的，请删掉。</UiText>
    </View>
  );
}

const listHint = (editing: boolean): string => (editing ? "" : "留空时使用默认值，添加后可在设置中查看。");

function Warnings({ ui, warnings }: { ui: UiTheme; warnings: readonly string[] }) {
  if (warnings.length === 0) return null;
  return (
    <Notice ui={ui} tone="warning" spoken={warnings.join("。")}>
      {warnings.map((warning, index) => <UiText key={index} ui={ui} size={13}>{warning}</UiText>)}
    </Notice>
  );
}

/** probed：注册时已探测到主干，不需要选择；missing：必须选择；saved：可改选；found：新发现，选择后才加入。 */
type TrunkMode = "probed" | "missing" | "saved" | "found";

function trunkMode({ name, defaultRef }: DiscoveredRepo, saved: PoolSummary | null): TrunkMode {
  if (defaultRef === undefined) return "missing";
  if (saved === null) return "probed";
  return saved.repos.some((repo) => repo.name === name) ? "saved" : "found";
}

const TRUNK_TITLE: Record<TrunkMode, (name: string, defaultRef?: string) => string> = {
  probed: (name, defaultRef) => `${name}：${defaultRef}`,
  missing: (name) => `${name}：未检测到基准分支，请选择`,
  saved: (name, defaultRef) => `${name}：当前基准分支 ${defaultRef}`,
  found: (name, defaultRef) => `${name}：新仓库，选择基准分支并保存后加入（检测到 ${defaultRef}）`,
};

interface RepoTrunkProps { ui: UiTheme; repo: DiscoveredRepo; mode: TrunkMode; selected: string | undefined; onSelect(ref: string): void }

function RepoTrunk({ ui, repo: { name, defaultRef, candidateRefs }, mode, selected, onSelect }: RepoTrunkProps) {
  const current = selected ?? (mode === "saved" ? defaultRef : undefined);
  return (
    <View style={{ gap: 6 }}>
      <UiText ui={ui} size={13} bold={mode === "missing"}>{TRUNK_TITLE[mode](name, defaultRef)}</UiText>
      {mode === "missing" ? (
        <UiText ui={ui} size={12} tone="textMuted">{candidateRefs.length > 0 ? "PolyDesk 不会自动使用当前分支" : "该仓库没有任何分支，请先提交一次"}</UiText>
      ) : null}
      {mode === "probed" || candidateRefs.length === 0 ? null : (
        <ScrollView nestedScrollEnabled style={{ maxHeight: 200 }}>
          <Choices
            ui={ui}
            label={`${name} 的基准分支`}
            items={orderRefs(candidateRefs, defaultRef).map((ref) => ({ key: ref, label: ref, testID: `polydesk-register-ref-${name}-${ref}` }))}
            selected={current}
            onSelect={onSelect}
            columns={1}
          />
        </ScrollView>
      )}
    </View>
  );
}
