Paseo 插件开发设计规格书：paseo-polydesk（通用多仓书桌池 + 多仓 Git 聚合；〔已去掉〕全局进度账本，见第 9.20 节）

文档用途：（本文正文与代码沿用旧名，界面用词见文末第 9 节的对照表；测试以本文行号编号，新增内容放文末，前文只做行内修改。）本规格书可直接交由任意 AI 编程助手（Claude Code / Codex / Gemini CLI / 千问 Qwen / Antigravity 等）按步骤开发并验收一个本地 Paseo 插件。 技术基线核验：

Paseo 插件 SDK 与生命周期：getpaseo/paseo 0.22.4（npm latest，2026-12-24 核验；要求 Paseo >=0.22.4；0.22.4 默认 pluginsEnabled: false，须在设置中开启；main 分支文档与 0.22.5 nightly 中的未发布 API 不可用）
Git：>=2.38（插件启动时检查，低于 2.38 拒绝写操作；只在 Git 2.43.0 上实测过，2.38～2.42 未实测）
可选知识底座适配：〔已实现〕catlog22/Maestro-Flow（以本机 v0.5.91 实测为准，2026-12-25）；〔延后〕catlog22/self-evolving-workflow（v0.14.1）
版本范围（依据 .workflow/project.md 决策 22、23、40～58）：
标注约定：〔已实现〕表示紧随首版之后的第一批，已在 v1.1.0 实现（v1.1.1 修复了遗留问题）；〔下一版〕表示已排期、尚未实现（目前没有）；〔延后〕表示暂不排期；〔已去掉〕表示曾经实现、现在已经去掉，不再是要求，原因与旧数据的处理见第 9.20 节；未标注的内容属于首版（v1.0.0，已实现）。已实现不等于已验收，验收状态见 .workflow/project.md。写在行首的标注作用于整行；表格中写在说明列开头，作用于整行；代码中写在注释开头，作用于该行或紧随其后的声明；写在章节编号或「模块 X：」之后，作用于整节，节内另有标注的行以该行为准。写在行中的标注作用于其后的全部内容，直到所在括号结束；括号外则直到下一个分号、句号或行末；其间出现新的标注时，从该处起以新标注为准。代码块与示例块随其引导行的标注。下一版与延后的内容原地保留，不删除；已去掉的只在原处留一句说明，行号不变。
首版：注册与注销多仓系统 → 建桌、扩容与补挂 → 书桌状态与全局 Fetch → 新建分支 → 安全复位 → 安全拆除，以及残缺、目录丢失、拆除未完成书桌的识别与修复和可恢复提交的处理。
〔已实现〕第一批：MaestroAdapter（建桌时自动共享知识、旧知识来源）、经验回流（自动收集到主书桌，用户确认后入库）。〔已去掉〕原属第一批的任务功能（见决策 58 与第 9.20 节）。〔延后〕原定的第二批：主干合并探测（见决策 52）；〔已实现〕恢复旧分支，改为「打开已有分支」（见决策 57 与第 9.19 节）。
〔延后〕.env.polydesk、多模型规则桥接、EvolveAdapter、组件预设组、收编已有的手工书桌目录、gh / glab 合并查询、逐仓 Diff 与批量 Commit & Push（原属第二批，见决策 51）、第 4.2 节的进阶功能。
1. 背景调研与产品定位
1.1 解决什么问题？

在真实工程开发中，一个业务系统常由 2～7+ 个独立 Git 仓库 组成（例如：Vue 前端 + Java Spring 后端 + API 网关 + 多个中间件/公共 SDK）。在 Paseo 中开发此类系统存在 5 个痛点：

Paseo 原生 worktree 仅支持单 Git 仓（参见官方社区讨论 getpaseo/paseo#3254）：无法对多仓系统一键创建/复用并行开发环境。
原生 Changes 面板看不到嵌套子仓 Diff：当多个 Git 仓放在同一个普通文件夹下作为 --isolation local 工作区时，Paseo 顶部/侧边的全局 Git 变更视图抓不到子仓改动（首版的多仓状态看板显示各子仓的改动数；〔延后〕逐仓 Diff）。
固定书桌池（Worktree Pool）缺乏可视化管理：社区已有单仓 worktree 池插件 OliverWalker1122/paseo-worktree-pool（插件目录 slug 为 oliverwalker1122/worktree-pool），多仓 worktree 插件已有 Zootree（目录按任务创建、随任务清理）与 Workweave，多仓 Git 面板也已有 GitTree、Git Panel、Git Dock、Multi-Repo Diff 等；尚无「固定编号、可复用的多仓书桌池」：一次建好多仓书桌后长期复用、随时扩容（如先建 10 张，随时扩到 15 张）、新增第 N 个组件后一键补挂、做完需求只做安全复位而不删目录。PolyDesk 的差异点限定在固定池、扩容、补挂与安全复位。
多书桌并行时的“进度失忆与撞车”：work2、work3、work4 各自开发合并后，容易出现“回到 work1 或在 work3 问下一步推进什么时，AI 不知道别的书桌已合完什么、正在干什么，甚至误重复开发别的书桌进行中的活”（〔已去掉〕原由全局进度账本解决，见第 9.20 节）。
多模型宿主混用割裂：开发者常同时使用 Claude Code、Codex、Gemini、阿里百炼千问（Qwen）等不同模型，规则文件名不统一（AGENTS.md / CLAUDE.md / GEMINI.md），且轻量/国产模型不擅长手拼复杂 CLI 命令（由〔延后〕的多模型规则桥接解决）。
1.2 核心设计理念（必须严格遵守）
通用优先，工作流解耦：默认 knowledgeEngine: "none"（零外部依赖，任何 Paseo 用户开箱即用）；maestro 和 evolve 作为可选适配器按需开启（首版不接入任何知识引擎；〔已实现〕MaestroAdapter 按第 4.1 节模块 C 实现；〔延后〕EvolveAdapter）。
外层书桌严禁初始化 Git：防止外层 .gitignore 导致代码图谱与 AI 内置搜索（Grep/Glob/ripgrep）跳过全部子组件源码（已通过 Maestro-Flow scan-scope.ts 源码核实）。
固定工位持久化复用 + 随时扩容：分身书桌通过 git worktree add --detach 挂载全部组件仓，做完需求只做安全复位而不删目录，保留 node_modules / Maven 缓存；主目录名与书桌前缀均可自定义（默认 work1 + work2..workN），兼容“主书桌兼做开发”和“主书桌纯做干净源仓”两种习惯。这是 PolyDesk 与同类插件的差异点。
〔延后〕多模型单源真理：统一以 AGENTS.md 为唯一指令源，自动生成/同步轻量指针给 CLAUDE.md、GEMINI.md、QWEN.md；
〔已去掉〕书桌身份自知：账本、身份牌与三栏进度汇报，见第 9.20 节。
对国产/轻量模型友好：新建分支与安全复位（〔延后〕多仓 Diff、批量提交）由插件 UI 按钮 + 确定性后端 RPC 执行，不依赖模型记忆复杂 CLI 参数。
双端一致（Desktop + Mobile）：所有 UI 采用 React Native 组件编写，桌面、Web、iOS/Android 全端可用。手机宽度下打不开 Workspace 插件面板，手机端以侧栏页面为入口（见第 2 节）。
2. Paseo 插件 SDK 铁律与编译边界（防幻觉约束）

IMPORTANT

开发时必须严格遵守以下 Paseo 官方插件规范（核验自 public-docs/plugins/index.md 与 public-docs/reference/plugins.md，并以 Paseo 0.22.4 的类型、宿主源码和私有 daemon 实测为准；main 分支文档中标为 Unreleased 的 API 不可用），违背将导致编译或加载失败：

目录即编译边界：

text
paseo-polydesk/
├── paseo-plugin.json        # 清单文件（必须声明 requirements.paseo，首版为 ">=0.22.4"）
├── index.client.tsx         # 客户端入口（仅运行于 Paseo App，导出 default contribute(client)）
├── index.server.ts          # 服务端入口（仅运行于 Daemon 子进程，导出 default contribute(server)）
├── client/                  # 仅编译进 App 包：禁止 import 任何 node:* 模块！
│   ├── screens/             # 独立管理页（书桌池总览、一键扩容、安全拆除、可恢复提交；手机端入口）
│   ├── panels/              # 书桌内 WorkspacePanel（多仓状态、新建分支、安全复位；〔延后〕恢复分支、Diff、提交）
│   └── web.ts               # （可选）唯一允许触碰 window/document 的文件
├── server/                  # 仅编译进 Daemon 包：可执行 node:fs / node:child_process
│   ├── registry.ts          # 唯一业务数据来源：load、mutate、schema 校验（串行队列 + 原子 rename），不调用 git
│   ├── git/
│   │   ├── run.ts           # 唯一子进程出口：白名单、超时、限流、进程组终止、环境变量清理、错误翻译
│   │   └── repo.ts          # 单仓 Git 原语（不认识书桌）
│   ├── desk-ops.ts          # 多仓编排：建桌、续做、开工、复位、拆除；安全检查入口
│   ├── jobs.ts              # 内存 job 表、完整快照、同书桌去重
│   ├── handlers.ts          # RPC 与订阅处理器
│   ├── legacy-files.ts      # 清理与列出旧版留下的任务文件，见第 9.20 节
│   ├── agent-rules.ts       # 〔延后〕多模型单源规则同步（AGENTS.md → CLAUDE.md/GEMINI.md/QWEN.md）
│   ├── knowledge-adapter.ts # 〔已实现〕可选适配器与经验收集：none | MaestroAdapter（〔延后〕EvolveAdapter）
│   └── hooks.ts             # 〔延后〕Agent 生命周期钩子与推送通知
├── shared/                  # 前后端共享：仅放 Zod Schema 与 defineRpc / defineSubscription 契约
│   └── rpc.ts
├── package.json
└── tsconfig.json
根目录除 index.client.tsx、index.server.ts 外的 .ts/.tsx 文件（如 vitest.config.ts）不得被入口 import：宿主只对被导入的模块做边界检查，入口 import 根目录其他文件会报 Plugin modules belong in client/, server/, or shared/。
禁止跨边界引用（client/ 不能导入 server/，server/ 不能导入 client/）。

运行时由 Paseo 宿主提供的模块（不要打包进运行时依赖）：

@getpaseo/plugin（defineRpc、defineSubscription、RpcInput）
@getpaseo/plugin/client（PluginClientContext、PluginSidebarItemProps、PluginWorkspacePanelProps、useHosts、useRpc、useSubscription、useWorkspace）
@getpaseo/plugin/client/ui（SidebarRow 等官方 UI 组件）
@getpaseo/plugin/server（PluginServerContext）
react、react-native、@tanstack/react-query、zod

跨平台 UI 铁律：

客户端代码必须使用 react-native 基础组件（View、Text、Pressable、ScrollView、TextInput、ActivityIndicator）和 theme.colors.* / layout.compact，禁止在 client/web.ts 以外使用 div、span、window、document。
手机宽度下 Workspace 标签切换器打不开插件面板，手机端入口用侧栏页面（addSidebarHeaderItem → addScreen），书桌的首版操作必须能在该页面完成；每个 App（桌面、Web、手机）首次使用时须在 App 内单独允许插件客户端代码。手机原生 App 能加载 requirements.paseo >=0.22.4 插件客户端的最低版本待定：只用 390×844 浏览器窗口验证过 0.22.4 自带的 Web 界面，未实测原生 App。

RPC 与上下文契约（官方实测语法）：

ts
// shared/rpc.ts
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
export const listPoolsRpc = defineRpc({
  name: "polydesk.pool.list", // 小写字母开头，允许小写字母/数字/点/连字符/下划线；多词一律用 kebab-case，如 polydesk.desk.fetch-all
  input: z.object({}),
  output: z.object({ pools: z.array(z.any()) }), // 仅演示语法，完整输出字段见第 5 节
});
服务端注册：server.handle(listPoolsRpc, async (input, context) => { ... })；长操作进度订阅用 defineSubscription({ name, input, event }) 定义，同样经 server.handle 注册，客户端用 useSubscription 订阅（polydesk.job.watch，见第 5 节）。
调用 Paseo 自身能力（如查询、创建、归档、恢复 Workspace，列出 Agent 与终端）：在 RPC handler 内使用 context.paseo。Paseo 0.22.4 中 context.paseo 是插件自己的 owner 会话，与调用者身份无关，整个插件进程共用一个对象；0.22.4 没有 server.paseo、server.dataDir 与调用者身份（context.account / context.origin），defineRpc 的 permissions 字段也不生效，这些只出现在 0.22.5 nightly 中，不得使用。0.22.4 对所有插件 RPC 与订阅统一要求 daemon.manage 权限，插件不能依赖调用者权限拦截危险操作，必须在服务端自行做安全校验（见第 6 节）。为兼容以后按调用者限定的 context.paseo，后台 job 只做 Git、文件工作与〔已实现〕server/git/run.ts 白名单内的 maestro 命令，不调用 Paseo API；Workspace 的注册、归档与恢复放在可重复执行的短 RPC 中。〔延后〕Hook 内使用回调第二个参数中的 paseo，不使用 server.paseo。

持久化路径：

Paseo 0.22.4 没有 server.dataDir（只在 0.22.5 nightly 中出现）。所有数据统一持久化在 $PASEO_HOME/plugin-data/paseo-polydesk/：registry 为其中的 registry.json，忽略文件备份在其中的 backups/。路径集中在一个函数中解析：path.join(process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"), "plugin-data", "paseo-polydesk")；daemon 启动时会设置 PASEO_HOME，插件进程继承。该路径与官方将来 server.dataDir 的路径一致，以后不必迁移；在 0.22.4 上禁用或卸载插件（目录安装与 Git 托管安装）后该目录均保留。数据不得放在 $PASEO_HOME/plugin-settings/paseo-polydesk/ 或 $PASEO_HOME/plugins/paseo-polydesk/，卸载插件会删除这两处。registry.json 通过内存串行队列 + 同目录 .tmp 原子 rename 写入；读取失败时的处理见第 3.4 节。
3. 系统架构与核心机制
3.1 总体架构
组件与职责（目录见第 2 节）：
client/screens（书桌池页，也是手机端入口）与 client/panels（书桌内面板）只负责显示和发起请求，不推导业务状态，不存业务数据；
shared/rpc.ts：Zod 契约，包括同步短 RPC（总预算不超过 20s）、job 类 RPC 与进度订阅 polydesk.job.watch（见第 5 节）；
server/handlers.ts：校验输入，由 workspaceDir 或 poolId + deskName 定位书桌；
server/desk-ops.ts：多仓编排（建桌、续做、开工、复位、拆除），主书桌保护、路径白名单、归属标记与全部安全检查都在这里执行；
server/jobs.ts：内存 job 表与完整快照，同一书桌只允许一个 job；
server/git/repo.ts：单仓 Git 原语，不认识书桌；
server/git/run.ts：唯一的子进程出口，负责白名单、超时、并发限流、进程组终止、环境变量清理和错误翻译；
server/registry.ts：唯一的业务数据来源，负责 load、mutate 与 schema 校验，经串行队列与原子 rename 写入，不调用 git；
server/legacy-files.ts：清理旧版留下的 POLYDESK_BOARD.md 与 .polydesk-slot.json，并列出保留下来的，不生成任何文件，见第 9.20 节；
〔已实现〕server/knowledge-adapter.ts；〔延后〕server/agent-rules.ts。
事实来源：池配置与书桌意图状态只存在 registry.json；分支、脏状态、worktree 是否存在、合并情况以 Git 为准，按需查询；Paseo Workspace 是否存在以 Paseo 为准，registry 只记 ID。
依赖规则：registry 不依赖 git，git/* 不认识书桌，只有 desk-ops 同时使用两者；子进程只能由 git/run.ts 启动；job 只做 Git、文件工作与〔已实现〕server/git/run.ts 白名单内的 maestro 命令，不调用 Paseo API，Workspace 的注册、归档与恢复都在短 RPC 中完成；〔已实现〕知识适配器失败只产生警告，不影响书桌进入 ready。
主要数据流：
读取：客户端 → handler → registry 与实时 Git 查询 → 合成视图（不 fetch）；
建桌：job：每个主仓 fetch 一次（失败时确认 stale_base，不写 state）→ 逐仓判定，给新书桌与有缺失子仓的书桌写 state "creating" → git worktree add → 模板与本地配置 → state "ready" → 客户端调用 polydesk.pool.register-workspaces；
开工：同步预检 → job：每个主仓 fetch 一次（失败时确认 stale_base）→ 重新执行全部 Git 检查 → 逐仓写 rescue ref、在 registry 记录起点，再执行 git switch --no-overwrite-ignore --no-track -c → 全部成功后清除起点记录；
复位：同步预检（不带 confirmedHeads）→ 用户确认 → 带 confirmedHeads 执行 → job：（〔已实现〕先收集该书桌的经验，见第 8.4 节）每个主仓 fetch 一次（失败时确认 stale_base）→ 重新执行全部 Git 检查 → 写 rescue ref → git switch --no-overwrite-ignore --detach；
拆除：客户端先执行 polydesk.desk.fetch-all job → 同步预检（不带 confirmedHeads，只做本地检查；没有成功的 fetch 记录时确认 stale_base）→ 用户确认 → 带 confirmedHeads 执行：取得书桌锁，重做预检，写 state "removing"，归档 Workspace 并核对 archivedAt → job：（〔已实现〕先收集该书桌的经验，见第 8.4 节）重新执行全部 Git 检查 → 备份忽略散文件 → 写 rescue ref（到此为止中止的，恢复归档前的 state）→ git worktree remove → 清理书桌根目录 → 删除书桌记录；
启动：加载并校验 registry（不可读时到此为止，不做任何清理，见第 3.4 节）→ 清理满 30 天的忽略文件备份与冗余 rescue ref（冗余的判断见第 4.1 节「冗余 rescue ref 的自动删除」）→ 标出 state 为 creating 或 removing 的书桌；不联网，不自动继续破坏性操作；清理旧版留下的任务文件（见第 9.20 节）。
3.2 〔已去掉〕防误解机制：全局进度账本与书桌身份自知，见第 9.20 节

〔已去掉〕原来由插件在每张书桌生成两份文本文件，供 AI 汇报进度，见第 9.20 节。

〔已去掉〕全局账本 POLYDESK_BOARD.md，见第 9.20 节。
〔已去掉〕账本的三个分区，见第 9.20 节。



〔已去掉〕每张书桌的身份牌 .polydesk-slot.json，见第 9.20 节。











〔已去掉〕三栏汇报协议，见第 9.20 节。经验规则改为 Agent 规则的一段文字，由用户加入主书桌的 AGENTS.md，原文见第 9.20 节。
〔已去掉〕汇报的第一栏：当前工作区的任务，见第 9.20 节。
〔已去掉〕汇报的第二栏：待办任务，见第 9.20 节。
〔已去掉〕汇报的第三栏：其他工作区进行中的任务，见第 9.20 节。
〔延后〕主干已合并自动探测（支持多仓“部分合并”。原设计以任务为单位，任务功能去掉后按书桌当前的分支探测，实现前须重新设计）：
〔延后〕刷新状态或执行 Fetch 时，后端对书桌当前分支涉及的每一个组件仓分别探测，始终使用 ref 全名（refs/heads/<branch>、refs/remotes/origin/<branch>），不用短名：
〔延后〕主判断：分支上没有自有提交（git reflog show --format=%gs refs/heads/<branch> 中没有以 commit、cherry-pick、revert、am 开头的条目）→ no_commits；否则 git -C <repo> merge-base --is-ancestor refs/heads/<branch> <defaultRef> 返回 0 → merged，返回 1 → 进入辅助判断，返回其他退出码（如分支不存在）或该仓为浅克隆 → unknown；
〔延后〕辅助判断（兼容 Squash / Rebase Merge）：git cherry 或 squash-cherry（用 git commit-tree <branch>^{tree} -p <merge-base> 生成合成提交后再 git cherry）命中，且 git merge-tree --write-tree <defaultRef> refs/heads/<branch> 的结果等于主干 tree → merged_likely（需 Git >=2.38）；该分支曾有远程追踪但 origin/<branch> 已被远端删除 → remote_deleted_hint，只作提示，不计入已合并；其余 → active。
〔延后〕汇总判定（只有 merged 计入已合入）：
〔延后〕全部涉及组件均为 merged → 标注 [✅ 全部已合入主干]，UI 弹出快捷按钮「复位书桌」；任一组件为 merged_likely、no_commits 或 unknown 时只提示，不弹出快捷按钮；
〔延后〕仅部分组件为 merged（如 3 个仓里后端和网关合了，前端还在 CR）→ 标注 [⏳ 部分合入 2/3，剩余: frontend]，绝不误判为全部合入。
3.3 〔延后〕多模型单源规则机制（兼容 Claude / Codex / Gemini / 阿里百炼千问等）
〔延后〕单源维护：所有多仓规则、知识回传规矩只维护在主书桌的 AGENTS.md 一份文件里。
〔延后〕自动多宿主桥接：插件在初始化/同步模板时，按可配置列表 agentBridgeFiles（默认 ["CLAUDE.md", "GEMINI.md", "QWEN.md"]）为目标文件生成极简指针（若目标文件已存在且非插件托管则不覆盖，避免破坏用户手写内容）：
markdown

请先完整阅读并严格遵循同目录下的 AGENTS.md。

3.4 持久化数据结构（$PASEO_HOME/plugin-data/paseo-polydesk/registry.json，路径与写入方式见第 2 节）
ts
export interface RegistryFile {
  schemaVersion: 1;                        // 结构版本；以后新增可选字段时据此迁移
  registryId: string;                      // 首次创建时随机生成，写入 <rootDir>/.polydesk-owner.json 做归属检查
  pools: PoolConfig[];
}
// 〔延后〕组件预设组
export interface RepoPreset {
  id: string;                              // 如 "fullstack"
  name: string;                            // 如 "全栈（前后端+网关）"
  repos: string[];                         // ["frontend", "backend", "gateway"]
}
export interface RepoConfig {
  name: string;                            // 子仓目录名，如 "frontend"
  defaultRef: string;                      // 显式主干，ref 全名，如 "refs/remotes/origin/main"；探测不到时由用户选择，不回退到 HEAD
}
// 〔延后〕逐组件合并探测结果
export interface RepoMergeState {
  repo: string;
  state: "active" | "merged" | "merged_likely" | "no_commits" | "remote_deleted_hint" | "unknown";
}
// 〔已去掉〕任务 PoolTask：代码中不再有这个类型，见第 9.20 节













// path（rootDir + name）与 isMain（name === mainDeskName）不再存储，由服务端统一计算，只出现在 RPC 输出中
export interface DeskRecord {
  index: number;                           // 1, 2, 3, ... 10, 11...；1 固定为主书桌
  name: string;                            // 如 "work1" 或自定义前缀 "desk-1"；前缀改名不影响已有书桌
  state: "creating" | "ready" | "removing"; // 崩溃恢复所需的意图记录
  paseoWorkspaceId?: string; paseoProjectId?: string; // 后者为由插件归入的 Paseo 项目，恢复时据此核对；归组之前登记的没有，规则见第 4.1 节「归到同一个 Paseo 项目」
  startTask?: { branch: string; starts: Array<{ repo: string; sha: string }> }; // 新建分支的意图记录：目标分支与各仓起点，写入与清除规则见第 4.1 节模块 B
  archivedDirs?: string[];                 // 拆除时归档了 Workspace、尚未恢复的目录；规则见第 4.1 节「归档后的恢复」
}
// 带版本标注的字段均为可选：首版不写入；以后读到缺失时取注释中的默认值，没有写默认值的取空数组
export interface PoolConfig {
  id: string;
  name: string;
  rootDir: string;
  mainDeskName: string;                    // 默认 "work1"
  deskPrefix: string;                      // 默认 "work"
  repos: RepoConfig[];                     // 每个子仓的显式主干
  knowledgeEngine?: "none" | "maestro" | "evolve"; // 〔已实现〕默认 "none"（通用解耦），可选 "maestro"；〔延后〕"evolve"
  knowledgeSources?: Array<{ name: string; path: string }>; // 〔已实现〕额外的只读知识来源（如旧书桌目录），默认 []；name 用作链接别名，匹配 ^[A-Za-z0-9_][A-Za-z0-9_-]*$，不得为 main 或 current；path 为已存在的绝对路径，不得是本系统的书桌；两者都不得重复
  syncFiles: string[];                     // 书桌根目录模板文件，不得落在子仓目录之内，默认 ["AGENTS.md", "paseo.json"]
  copyIgnoredFiles: string[];              // 子仓内被 gitignore 的本地配置（如 ["frontend/.env.local", "backend/src/main/resources/application-local.yml"]）
  cacheDirNames: string[];                 // 拆除时可直接删除的被忽略缓存目录名，默认 ["node_modules", "target", "build", "dist", ".gradle", ".next", ".nuxt", ".venv", "__pycache__", ".pytest_cache", ".turbo", ".cache"]
  agentBridgeFiles?: string[];             // 〔延后〕默认 ["CLAUDE.md", "GEMINI.md", "QWEN.md"]
  presets?: RepoPreset[];                  // 〔延后〕组件快捷勾选预设组
  // 〔已去掉〕tasks：旧版的任务记录，作为未知字段原样读写，这个键不得重新使用，见第 9.20 节
  desks: DeskRecord[];
  createdAt: string;
  updatedAt: string;
}
书桌 state 是持久化的意图记录：creating 表示建桌或续做尚未完成（残缺书桌，不注册 Workspace）；ready 表示全部子仓已挂载；removing 表示拆除已开始：归档前写入，在改动任何子仓之前中止的，恢复为归档前的值；其余情况只允许继续拆除，每次继续都重新做全部安全检查。state 不是 ready 的书桌不能复位或新建分支（desk_not_ready）；主书桌在注册时登记，state 始终为 ready。插件启动时不联网，也不自动继续 creating 或 removing 的书桌。
startTask 只用来在重跑新建分支时识别已完成的组件，不是 job 记录，也不影响 state、健康状态、复位与拆除。
书桌健康状态由 state、Git 实况与 job 表计算，不持久化（类型 DeskHealth 见第 5 节）：ok（正常）；incomplete（残缺：state 为 creating，或有子仓不是 ready）；dir_missing（目录丢失：state 为 ready，且有子仓的登记仍在而目录不存在）；remove_unfinished（拆除未完成：state 为 removing）；busy（忙：书桌锁被占用，即有运行中的 job，或拆除正在归档）。多种情况同时成立时依次取 busy、remove_unfinished、dir_missing、incomplete。子仓检查失败时同样视为不是 ready，归入 incomplete；健康状态不为 ok 时，healthDetail 说明原因（含检查失败）。
job 不持久化：daemon 重启后内存中的 job 丢失，订阅收到 status: "lost"；书桌真实状态由 state 与 git worktree list --porcelain 推出。
registry.json 的读取：文件不存在才视为空数据；读取失败、解析失败、不符合 schema，或 schemaVersion 高于当前支持的版本时，视为不可读。不可读时全部写操作返回 registry_error，插件启动时的清理（忽略文件备份、冗余 rescue ref）也不执行；不覆盖、不重建、不改名原文件，用户修复该文件并重载插件后恢复。
registry.json 不可读时，polydesk.pool.list 与 polydesk.desk.status 返回 registryError（文件路径与原因），此时其余字段不作数；界面显示该路径与原因，不得显示为没有书桌池或书桌未纳管。
〔已去掉〕任务状态与书桌绑定的规则，见第 9.20 节。
4. 功能范围与分期设计
4.1 首版功能与后续版本（未标注即首版；〔已实现〕〔下一版〕〔延后〕的含义见题头「版本范围」）
模块 A：书桌池页（addScreen + addSidebarHeaderItem；手机端以此侧栏页面为入口）
注册多仓系统（Pool）：
输入系统名、总目录路径、主目录名（默认 work1）、书桌前缀（默认 work）；〔已实现〕可选知识引擎（默认 none，可选 maestro；主书桌已有 .workflow/ 时提示可以开启）与知识来源；〔延后〕evolve。
校验主目录存在、校验主目录根下不存在 .git（存在则拦截警告），自动发现主目录下全部包含 .git 的子组件仓（支持 2～10+ 个任意数量）。几个目录共用同一个 Git 仓（git common dir 相同，如 linked worktree）时只纳入一个：已保存的优先，其次是主仓本身，再按名称取第一个；其余不作为子仓，并在 warnings 中写明与哪个子仓共用（同一张书桌的各子仓写同名的 rescue ref，一起纳入时不能复位与拆除）。扩容时发现新增子仓也按此规则。
为每个子仓保存显式主干 defaultRef（ref 全名）：依次尝试 refs/remotes/origin/HEAD（用 git rev-parse --verify 验证其指向）、refs/remotes/origin/main、refs/remotes/origin/master；都探测不到时（如无远端）由用户选择，不回退到 HEAD。
修改已注册系统的设置：对同一 rootDir（按 realpath 比较，保存的路径不变）重新执行 polydesk.pool.register，只更新传入的 syncFiles、copyIgnoredFiles、cacheDirNames、deskPrefix 与 repos（〔已实现〕以及 knowledgeEngine、knowledgeSources），不重复建池；未传的字段保持不变，不得用默认值覆盖。syncFiles、copyIgnoredFiles、cacheDirNames 传入时整体替换；repos 按 name 更新 defaultRef 或加入新增子仓，不移除未列出的子仓。新的 syncFiles 与 copyIgnoredFiles 在下次对书桌执行 expand 时生效。
修改设置的限制：系统名、mainDeskName 与已有书桌不能借此改动，传入不同的系统名或 mainDeskName 时保持原值，并在 warnings 中说明。deskPrefix 只影响以后新建的书桌：expand 对已有编号沿用记录中的名称；新编号按新前缀生成的名称与其他编号的书桌重复时，拒绝新建该书桌（dir_exists）。
发现子仓含已初始化的 submodule 时提示：该仓可正常使用，但含 submodule 的书桌不支持拆除。
归属标记：注册时以独占创建（wx）写入 <rootDir>/.polydesk-owner.json，内容含本插件 registry 的 registryId；文件已存在且 registryId 不同则拒绝注册（not_owner）并说明原因，界面提供「手动接管」（polydesk.pool.takeover），确认框写明：原有书桌不在本插件 registry 中时，不能重新管理，它们仍可作为普通 Git worktree 使用；此后每次写操作前都核对该标记。
归属标记缺失或无法读取时，写操作同样返回 not_owner（例外：标记缺失时仍可注销，见下一条），提示用户手动接管或重新注册，不自动重建。只有两种用户主动执行的操作会重建标记：对已注册的 rootDir 重新注册（只在标记缺失时，以独占创建写入，并在 warnings 中说明）与手动接管。
注销多仓系统（Unregister Pool）：只删除插件记录和归属标记，即 registry 中的池，以及 registryId 属于本插件的 <rootDir>/.polydesk-owner.json；不改动书桌、worktree、Paseo Workspace、rescue ref 与忽略文件备份，不删除任何用户文件（数据文件中旧版的任务记录随池一起删除，见第 9.20 节）；标记文件已不存在时只删除池记录，标记属于其他 registryId 时返回 not_owner。池中仍有分身书桌时返回 needsConfirm: ["desks_exist"] 与书桌清单，用户确认后带 confirmedDeskNames 重试，与当前书桌不一致时重新要求确认；确认框写明：注销后重新注册时，首版不支持把原有书桌重新纳入，它们仍可作为普通 Git worktree 使用；该池有书桌忙时拒绝（desk_busy）。
一键批量建书桌 / 随时扩容 / 补挂新组件 / 续做残缺书桌 / 安全拆除（幂等）：
输入起止编号（如 2..10，以后扩容 11..15）或快捷按钮 +5 张书桌。单次最多 100 张，超过时拒绝并提示分几次扩容，不改动任何内容。
后端以 job 执行（立即返回 jobId，进度经 polydesk.job.watch 推送；部分书桌忙时见下文「部分书桌忙或被拒绝」），逐张执行：
先做只读检查，不写 state：目标书桌目录已存在但不在 registry 中（非插件创建）时拒绝该书桌（dir_exists）并说明原因；state 为 "removing" 的书桌跳过，并在 steps 中说明拆除未完成、只能继续拆除；〔延后〕收编已有的手工书桌目录。
每个主仓只 fetch 一次（按主仓去重，命令见第 6 节「fetch 的固定命令」）；fetch 失败时与复位一样返回 needsConfirm: ["stale_base"] 与上次成功 fetch 的时间，不挂载任何子仓，也不写任何书桌的 state（新书桌不产生记录），用户带 confirmStaleBase: true 重试后使用本地已知主干并注明可能过时；之后先做主干失效检查（见第 6 节），再使用注册时保存的各仓 defaultRef，建桌时不回退到 HEAD；
fetch 成功或用户确认使用本地主干之后，对每个子仓先用 git -C <mainRepo> worktree list --porcelain 与磁盘对照，判定为 ready（登记存在且未锁定、目录存在、git rev-parse --show-toplevel 等于预期路径）、interrupted_add（登记带 locked initializing，即被中断的 worktree add）或 missing（目录不存在）；只有新书桌和有子仓为 missing 或 interrupted_add 的书桌（没有子仓属于下述其余组合时），才在挂载前把 state 写为 "creating"，其余书桌的 state 不变。逐仓处理：ready 跳过（已挂载）；missing 且没有登记时执行 git -C <mainRepo> worktree add --detach <deskRepo> <defaultRef>；missing 但仍有登记（书桌被手工删除）时先按登记中的 HEAD 写 rescue ref，再执行 git worktree remove <deskRepo>，然后重新 add；interrupted_add 时先按登记中的 HEAD 写 rescue ref（HEAD 不是有效提交时跳过），把残留目录改名移入隔离区 <rootDir>/.polydesk-quarantine/<desk>-<repo>-<timestamp>/（不删除），再依次执行 git worktree unlock <deskRepo>、不带 --force 的 git worktree remove <deskRepo>，然后重新 add；任一子仓属于其余组合（目录存在但没有登记，登记与目录都在但不满足 ready，或登记因其他原因 locked）时，不改动该书桌的任何子仓与 state，返回 check_failed，说明原因（如锁定原因）并提示用户手工处理，不自动解锁，用户移走残留目录或解锁后可以继续。禁止 git worktree prune 与任何 --force；git status 返回 0 不能说明 worktree 完整。主书桌日后新增第 7/8 个组件仓后重跑即可自动补挂到所有书桌：启动 job 前先发现新仓并按注册时的顺序探测 defaultRef，探测不到时不启动 job，返回 needsDefaultRef，由用户选择后经 polydesk.pool.register（带 repos）保存再重试；
按 syncFiles 同步根目录模板（AGENTS.md、paseo.json — 目标已修改时先提示差异，不静默覆写）；按 copyIgnoredFiles 从主书桌复制子仓内被 .gitignore 忽略的本地配置（如 application-local.yml、.env.local）：复制前在目标书桌执行 git -C <deskRepo> check-ignore -q <path>，未被忽略则跳过并告警；源文件与目标父目录经 realpath 校验，以 COPYFILE_EXCL 复制，不覆盖目标已有文件；
强制同步模板（forceOverwriteTemplates: true）：只作用于 syncFiles 列出的文件。目标与主书桌内容不同时，先把原文件存入备份目录，备份成功才覆盖；备份失败则保留原文件，该 step 为 failed。这类备份与忽略文件备份同目录、同权限、同样满 30 天清理，本文所说的忽略文件备份包含它们。目标是 symlink 或不是普通文件时不覆盖，跳过并告警；
〔延后〕自动生成多模型桥接指针（CLAUDE.md / GEMINI.md / QWEN.md）；
〔延后〕生成 .env.polydesk（写入 POLYDESK_INDEX=<N>、POLYDESK_NAME=work<N>，供 Spring Boot / 中间件按工位号隔离数据库 Schema、Redis DB 或 MQ 消费组，防止多书桌同时跑联调时抢消费/表结构打架）；
〔已去掉〕生成 .polydesk-slot.json 与 POLYDESK_BOARD.md，见第 9.20 节；
〔已实现〕knowledgeEngine 为 "maestro" 时，子仓全部挂载并通过复查之后、state 改为 "ready" 之前调用 KnowledgeAdapter.setupDesk（见模块 C）；必须早于注册 Workspace，因为书桌第一次执行 maestro search 之前建立的链接才会立即生效；已是 ready 的书桌重跑 expand 时也调用，用来补链接。
全部子仓为 ready 后把书桌 state 改为 "ready"。job 不调用 Paseo API；job 结束后由客户端调用短 RPC polydesk.pool.register-workspaces，为缺少 paseoWorkspaceId 的 ready 书桌注册 Paseo Local Workspace（跳过忙的书桌）：先用 workspaces.list（带 includeBackground: true，取完全部分页）按书桌路径查重（按模块 B 安全复位的路径规则比较，只认与书桌根目录相等的；realpath 解析失败的视为不相等），已有则复用其 ID，没有才调用 workspaces.create({ source: { kind: "directory", path, projectId } })，projectId 见下文「归到同一个 Paseo 项目」；目录仍在的 ready 书桌已有 paseoWorkspaceId 但该 Workspace 已被归档时，用 workspaces.open(书桌目录) 恢复（取回同一 ID）；workspaces.create 对同一路径会重复登记，不得用于恢复；同一书桌池的 polydesk.pool.register-workspaces 调用串行执行，避免并发时重复创建。state 仍为 creating 的残缺书桌不注册 Workspace，界面显示为不可用并提供「续做」（重跑同一 expand）。〔已实现〕归到同一个 Paseo 项目：workspaces.create 不带 projectId 时，Paseo 为每个目录另建项目，侧栏每张书桌多一组。插件新建 Workspace 时，主书桌已有活动 Workspace 的用它所在的项目，否则用以 rootDir 为根的项目；都没有时以后台 Workspace 登记 rootDir，建出项目后立即归档它。归入的项目记在书桌的 paseoProjectId 中。已有的 Workspace 不移动，没有 paseoProjectId 的书桌按原来的方式恢复。恢复有 paseoProjectId 的书桌：该目录已有活动 Workspace 的直接使用；项目还在的执行 workspaces.open，取回的不在该项目中时归档它，再在组内新建，归档不了则继续使用它；项目已被移除的重新确定项目后新建。侧栏默认把新建的排在前面，所以按编号从大到小登记；主书桌已登记但没有 paseoProjectId 时最先处理，其他书桌才能跟随它。子目录的 Workspace 不归组。
部分书桌忙或被拒绝（expand）：启动时一次取得范围内全部空闲书桌（含尚未创建的编号）的书桌锁。范围内的书桌全部属于同一个运行中的 expand job，且 syncTemplates 与 forceOverwriteTemplates 都与它相同时，返回该 job 的 jobId；否则跳过忙的书桌（step 为 skipped，说明占用它的 jobId），其余书桌照常处理。某张书桌被拒绝（dir_exists 或 check_failed）不影响其他书桌，原因写在该书桌的 step 中。
安全拆除书桌（Remove Desk）：严禁直接 rm -rf（否则会在 6～7 个子仓留下僵尸 worktree 锁死分支）。拆除不再与复位共用同一套检查，按「fetch → 预检全部仓 → 用户确认 → 归档并核对 archivedAt → 重新检查 → 写 rescue ref → 移除 worktree」的顺序执行：
拆除前 fetch（job）：打开拆除对话框时，客户端先对该书桌执行 polydesk.desk.fetch-all，完成后再调用拆除预检（不带 confirmedHeads 的 polydesk.desk.remove）；fetch 失败不得静默忽略，由预检要求用户确认。
拆除预检（同步，只做本地检查，不联网，以满足插件 RPC 的 30s 限制；任一硬拦截触发则不改动任何仓）：不带 confirmedHeads 的调用只做预检，不写 state、不归档；执行必须带 confirmedHeads，覆盖全部工作区完整的子仓（没有时传空数组），服务端先重做预检，HEAD 与 confirmedHeads 不一致返回 head_changed，出现未确认的内容返回 needsConfirm（确认规则与模块 B 安全复位相同），两种情况都不写 state、不归档。预检返回各子仓的 HEAD 与上次成功 fetch 的时间；本插件进程内该书桌没有成功的 fetch 记录，或最近一次 fetch 失败（都不计跳过 fetch 的仓，见第 6 节）→ stale_base，用户带 confirmStaleBase: true 才能继续。Agent、终端与服务按模块 B 安全复位的规则检查；工作区完整的子仓执行模块 B 的其余硬拦截（desk_not_ready 除外）与软警示，此外子仓含已初始化的 submodule → submodule；被忽略的目录，或含受跟踪文件的目录中存在嵌套 Git 仓 → nested_repo（后者 git status 不显示，须逐个检查这些目录下的 .git）。忽略文件用 git status --porcelain --untracked-files=all --ignored=matching 列出：与主书桌同路径文件内容相同的跳过；内容不同，或主书桌没有同路径文件的散文件列出（ignored_files），确认后先备份再删除；被整个忽略的目录只列出，名称在 cacheDirNames 中的视为缓存、可直接删除，不统计大小（sizeBytes 为 null），名单外的同样归入 ignored_files，显示大小并须逐个勾选（confirmedIgnoredDirs）才能删除。书桌子目录下的其他 Workspace（如在子仓目录中打开终端时 Paseo 自动创建的 Workspace；路径匹配规则与 Agent 检查相同）列为 other_workspaces，确认后（confirmedWorkspaceIds）与书桌 Workspace 一起归档。路径等于书桌根目录的 Workspace 都算书桌 Workspace（可能不止 registry 登记的那个），全部随拆除归档，不列入 other_workspaces。
拆除逐仓判定：残缺、目录丢失、拆除未完成的书桌同样可以拆除，预检与执行都按 git worktree list --porcelain 与磁盘对照逐仓判定，不因目录缺失返回 check_failed。工作区完整（判定与建桌的 ready 相同）：执行上述全部检查；目录缺失但仍有登记：跳过工作区检查，执行时先按登记中的 HEAD 写 rescue ref，再 git worktree remove <deskRepo>；interrupted_add：跳过工作区检查，执行时先按登记中的 HEAD 写 rescue ref，把残留目录移入隔离区，再依次 git worktree unlock <deskRepo>、git worktree remove <deskRepo>；既无登记也无目录：视为已移除；其余组合（目录存在但没有登记，登记与目录都在但不满足 ready，或登记因其他原因 locked）：不做任何改动，返回 check_failed，说明原因并提示用户手工处理，用户移走残留目录或解锁后可以继续。登记中的 HEAD 不是有效提交时没有提交需要保管，不写 rescue ref。例外：目录缺失或 interrupted_add 的子仓，其登记目录（主仓 .git/worktrees/<id>/）中的 modules/ 非空，或有 autostash（rebase-merge/autostash、rebase-apply/autostash、MERGE_AUTOSTASH）时归入「其余组合」，无法读取时按检查失败处理，不移除登记（目录不在时 git 不检查这些内容，会连同其中未推送的提交与未提交的改动一起删除）；仍有进程在对该路径执行 git worktree 命令时同样归入「其余组合」（daemon 重启后旧的 git 会继续运行，其中 worktree add 失败时按路径删除目录与登记，即使该路径已重新挂载），只在 Linux 上检测（读取 /proc）；建桌、续做与重建同样适用。
拆除归档（同步）：用户确认后，带 confirmedHeads 的执行调用通过重做的预检，再把书桌 state 写为 "removing"，同时把将要归档的目录写入书桌记录的 archivedDirs（与其中尚未恢复的合并），然后归档书桌 Workspace 与已确认的子目录 Workspace（没有 Workspace 时跳过），并逐个核对 archivedAt。有 running 或待审批 Agent 时归档会正常 resolve，但 archivedAt 为 null 并带 agents.running 警告；任一 archivedAt 为 null 即中止，用 workspaces.open(目录) 恢复本次已归档的 Workspace（恢复成功的从 archivedDirs 移除），书桌 state 恢复为归档前的值（原为 "removing" 则保持 "removing"），不改动任何仓。归档会直接结束终端与服务且不发警告，所以终端与服务的确认必须在归档之前完成。
拆除的书桌锁：带 confirmedHeads 的执行调用在重做预检、写 state 与归档之前先取得书桌锁；书桌忙时返回 desk_busy，不写 state、不归档。预检未通过、归档中止或途中抛错时，先恢复再释放，恢复本身出错也要释放；job 启动后由 job 持有到结束（见第 5 节「书桌锁的释放」）。
拆除执行（job）：（〔已实现〕knowledgeEngine 为 "maestro" 时先收集该书桌的经验，见第 8.4 节，失败只警告）重新执行全部 Git 硬拦截与软警示检查（HEAD 与 confirmedHeads 不一致返回 head_changed，工作区、进行中操作或忽略文件清单出现未确认的新内容返回对应的 blockedReason 或 needsConfirm，不改动任何仓）→ 把确认过的忽略散文件备份到 $PASEO_HOME/plugin-data/paseo-polydesk/backups/<poolId>/<desk>/<timestamp>/（目录权限 0700、文件 0600；满 30 天后在插件启动时清理，界面显示到期日），任一文件备份失败即中止，不移除任何仓 → 每个子仓写 rescue ref，写入失败即中止，不移除任何仓 → 逐仓执行 git worktree remove <deskRepo>（不带 --force，不执行 git worktree prune；〔已实现〕子仓 .workflow 中被忽略的目录先移入隔离区，见第 8.4 节）→ 清理书桌根目录：〔已实现〕knowledgeEngine 为 "maestro" 时，先停止该书桌的搜索进程（失败只警告），再把 <deskPath>/.workflow 改名移入隔离区 <rootDir>/.polydesk-quarantine/<desk>-.workflow-<timestamp>/.workflow（保留名为 .workflow 的一层，否则 Maestro 读不到；不删除，因为其中有该书桌的 Session 记录与可能没有收集完的经验，留在原处则同一编号不能重建），改名失败则保留并列出，目录不存在则跳过，改名起即视为已开始改动，此后失败的 state 保持 "removing"；只删除内容未变的插件生成文件（与主书桌当前同名文件内容相同即视为未变，否则保留；旧版的 POLYDESK_BOARD.md 与 .polydesk-slot.json 按文件内的内容哈希与所属的池判断，另存的 .edited-* 副本一律保留并列出，见第 9.20 节），再用非递归的 fs.rmdir，目录非空则保留并列出剩余内容（删除失败的文件也算剩余内容，不中止）→ 删除 registry 中的书桌记录。
拆除中止（job）：在第一次改动任何子仓（残留目录移入隔离区、git worktree unlock 或 git worktree remove）之前中止的，不论原因（重新检查未通过、忽略文件备份失败、rescue ref 写入失败或抛错），都把书桌 state 恢复为归档前的值（原为 "removing" 则保持 "removing"），再释放锁并推送结束快照；客户端随后调用 polydesk.pool.register-workspaces 恢复 Workspace（归档时结束的终端与服务不会恢复）。之后书桌可以照常使用，也可以重新拆除。已写的备份与 rescue ref 保留，按各自的规则清理。恢复 state 时写入失败，或 daemon 在归档后、job 结束前重启的，书桌仍为 "removing"。
归档后的恢复：polydesk.pool.register-workspaces 遇到书桌记录中有 archivedDirs 时，不论 state，先对其中仍存在的目录逐个执行 workspaces.open，成功的与目录已不存在的从记录中移除，失败的保留到下次；open 书桌根目录返回的 ID 与登记不同时，更新 paseoWorkspaceId。只对这份清单中的目录这样做，因为 open 没有登记过的目录会新建 Workspace。同一目录归档了多个 Workspace 时，只恢复 open 返回的那一个。
拆除后书桌根目录仍有内容时，提示用户：该目录不再由插件管理，会使同一编号重新建桌被拒绝（dir_exists），须先自行移走剩余内容。
拆除中途失败：已经执行过上述改动命令的，即使该命令失败（可能只删了一半），书桌 state 也保持 "removing"（拆除未完成）；已移除的子仓视为成功，只允许继续拆除，每次继续都重新做全部检查；书桌目录仍在且已有 paseoWorkspaceId 时，客户端在 job 结束后调用 polydesk.pool.register-workspaces（跳过忙的书桌），用 workspaces.open(书桌目录) 恢复 Workspace（取回同一 ID）；登记已清除但目录残留时保留文件并提示用户手工处理，禁止递归删除。
书桌池总览：按「需要处理」「空闲」「使用中」分组显示，尚未读完 Git 状态的先放在「正在检查」。健康状态见第 3.4 节，残缺、目录丢失、拆除未完成的书桌，以及 Git 状态读取失败的，归入「需要处理」；同时满足以下条件的归入「空闲」，即可以放心拿来用：健康状态正常、没有未提交的改动、没有未推送的提交、没有进行中的操作、不在具名分支上（停在主干分支不算，主书桌平时就在那里）、没有正在查看别的分支（见第 9.19 节）；其余归入「使用中」，写明分支、有内容的仓与落后主干的提交数，都没有时不留空行。「使用中」逐桌显示未提交的文件数与未推送的提交数，及其所在的仓。Git 状态由 polydesk.pool.git-status（见第 9.2 节）在列表返回之后读取，不执行 fetch。对残缺的书桌提供「补全」、对目录丢失的书桌提供「重新创建」（都是对该书桌重跑 expand，对话框见第 9.4 节），两者都提供「删除」；对拆除未完成的书桌只提供「继续删除」；读取失败的提供「重试」；目录丢失时说明已提交到具名分支的内容仍在主仓中，未提交的内容插件无法恢复。点击书桌直接跳转对应 Paseo Workspace，该 Workspace 已被归档时先调用 polydesk.pool.register-workspaces 恢复再跳转；手机端在此页完成书桌状态查看、新建分支与安全复位。
可恢复提交：总览页列出各仓由 rescue ref（refs/polydesk/rescue/<desk>/<timestamp>）保管、且未被本地分支、tag 或该仓主干 defaultRef 包含的提交，由用户选择恢复为分支或删除。
冗余 rescue ref 的自动删除：插件启动时与列出时，对每个 rescue ref 执行 git rev-list --count <sha> --not --branches --tags <defaultRef>，命令成功且结果为 0 才算冗余，自动删除；结果不为 0，或命令出错（含 defaultRef 不存在）时一律保留并列出。其他远端分支不算：远端删除分支后，fetch 会移除对应的 ref，提交就可能不再有任何 ref；本地分支与 tag 不受插件的 fetch 影响（见第 6 节「fetch 的固定命令」）。归属标记不符或 Git 版本过低时不自动删除。
两条规则不要混用：上一条只决定能否删除 rescue ref，不使用 --remotes；状态看板的 detached 提交数与复位、拆除时的 detached_commits 提示（见模块 B）只用来提醒用户，仍把全部远端 ref 计入。
隔离区：总览页列出 <rootDir>/.polydesk-quarantine/ 下的残留目录（〔已实现〕含拆除时移入的 .workflow），插件不自动删除，由用户手动清理。
忽略文件备份：总览页列出现有备份与到期日，包括已注销的书桌池留下的备份。隔离区与备份的清单都由 polydesk.pool.list 返回。
〔已去掉〕全局任务账本 Tab（Board View），见第 9.20 节。
〔已去掉〕任务的增、改、删除、完结与从 Maestro 导入待办，见第 9.20 节。
〔已去掉〕「完成并重置」，见第 9.20 节：界面只有「重置」，PolyDesk 不检查分支是否已合并。〔延后〕合并探测的入口与归档的快捷操作，规则见第 3.2 节，不再以任务为单位，实现前须重新设计。
〔已去掉〕一览所有书桌当前绑定的任务，见第 9.20 节；活跃分支、健康状态与跳转见上方书桌池总览。
模块 B：书桌内「多仓 Git 面板」（addWorkspacePanel + addHeaderButton）

挂载位置：locations: ["workspace", "explorer"]，同时在纳管书桌顶部注册 addHeaderButton 快捷入口。addHeaderButton 必须按纳管书桌的 workspaceId 逐个注册（没有「全部 Workspace」的写法），随书桌增减动态维护，清理时调用其返回对象的 remove()。手机宽度下 Workspace 标签切换器打不开插件面板，手机端改从模块 A 的侧栏页面进入。

顶部：显示当前书桌身份（work3）与书桌健康状态（见第 3.4 节）。
〔已实现〕使用情况：显示「正在查看 <分支>」（见第 9.19 节）、「空闲」、「使用中」或「暂时无法确认」（健康状态不正常，或有仓库检查失败），空闲的规则见模块 A 的书桌池总览；只在 knowledgeEngine 为 "maestro" 或正在查看分支时显示。knowledgeEngine 为 "maestro" 时，另显示知识链接是否有效、主书桌的待审经验条数与「审核知识」入口（见第 8.4 节）。〔已去掉〕当前任务与「完成并重置」，见第 9.20 节。
多仓状态看板（受控并发扫描全部子组件）：
展示每个组件的：名称、当前分支（或 detached @ sha）、未提交文件数、未推送提交数（unpushedCommits：不在任何远端分支上的提交，detached 时同样计算；defaultRef 是本地分支且该仓没有任何远端 ref 时，相对该主干计算）、没有 upstream 或 upstream 已被删除、落后远程数（behind，相对 upstream；detached 或没有可用 upstream 时相对该仓的 defaultRef）、进行中操作（rebase / merge / cherry-pick / revert / bisect）。状态扫描同步返回，总预算不超过 20s；任一检查命令失败、超时或输出被截断的组件显示为「检查失败」，不得显示为 clean。
提供「获取远端更新」按钮（以 job 执行；绝不在打开页面时自动全量 fetch，避免 70 个 worktree 风暴）：按主仓去重，同一主仓只 fetch 一次（命令与远端的确定方式见第 6 节「fetch 的固定命令」），所有书桌共享新的远程 ref；逐仓报告失败，不得静默忽略。显示上次成功 fetch 的时间：以本插件进程内记录的最近一次成功 fetch 为准；没有记录时，取本次 fetch 开始之前读到的主仓非空 FETCH_HEAD 的修改时间；都没有则显示「未知」；fetch 失败不更新该时间（git fetch 在连接远端之前就会清空 FETCH_HEAD 并更新其修改时间）。涉及多个主仓时取其中最早的，任一主仓为未知则显示「未知」。〔延后〕拉取后自动顺带刷新当前分支的合并状态探测。
两种开活方式（Start Task；〔延后〕Reopen Branch）：
新建分支（Start Task，以 job 执行）：输入新分支名、勾选涉及的组件（〔延后〕组件预设组 Presets 一键勾选）→ 同步预检全部勾选的组件：书桌 state 不是 "ready" 返回 desk_not_ready，工作区不干净（含未跟踪文件）返回 dirty，存在进行中操作返回 operation_in_progress，已有同名本地分支（含名称互为上下级而无法创建，如已有 feat 时的 feat/a；重跑时已完成的组件除外，见下一条）返回 branch_exists，检查失败返回 check_failed，任一不通过则不改动任何仓 → job 中每个主仓按「获取远端更新」的方式 fetch 一次；fetch 失败时与复位一样返回 needsConfirm: ["stale_base"] 与上次成功 fetch 的时间，不改动任何仓，用户带 confirmStaleBase: true 重试后以本地已知主干为起点 → 主干失效检查（见第 6 节）→ 重新执行上述检查，任一不通过即中止 → 每个组件写 rescue ref → 记录起点（见下一条）→ git switch --no-overwrite-ignore --no-track -c <branch> <起点 sha>（新分支不自动跟踪主干）。失败后不自动删除已建的分支。
新建分支的重跑：每个组件执行 git switch 之前，先取得 defaultRef 当前的提交 sha，连同目标分支经 registry 写入书桌记录的 startTask，写入成功后才运行 git switch，并以该 sha 为起点，不再解析 defaultRef；写入失败即中止。重跑时同时满足以下条件的组件视为已完成：startTask 的分支名与本次相同并含该仓起点，当前书桌的该仓正处在该分支，起点是 HEAD 的祖先（git merge-base --is-ancestor <起点 sha> HEAD 返回 0）。已完成的组件不算同名分支冲突，不再写 rescue ref 与切换，其余检查照常；不与当前的 defaultRef 比较，所以主干前进不影响重跑。条件不全满足而同名本地分支已存在时（如由用户或其他书桌创建），返回 branch_exists。
startTask 的保留与清除：用同一分支名重跑时保留已有起点，只为本次要切换的组件写入起点；改用其他分支名时，写入第一个起点即整体替换旧记录，已建的旧分支保留，以后再用旧分支名按同名分支处理（branch_exists）。本次勾选的组件全部成功后，或该书桌全部组件复位成功后清除；拆除时随书桌记录一起删除。
〔已实现〕恢复旧分支（Reopen Branch），以第 9.19 节为准，以下为原设计：下拉列出各组件已有本地/远程分支，自动扫描 git worktree list --porcelain 标红已被其他书桌占用的分支（防撞车），选定未占用分支一键检出恢复现场。检出前同样写 rescue ref，并使用 git switch --no-overwrite-ignore。
〔延后〕逐仓 Diff + 逐仓/批量 Commit & Push：
〔延后〕点击任意组件展开 git status --short、git diff --stat 与 Diff 内容（超 200KB 自动截断提示）；
〔延后〕支持单仓 Commit/Push，以及面板顶部 “一键批量 Commit & Push”：目标为有改动的组件加上当前分支有未推送提交的组件（推送失败后重试不会漏掉已提交的仓）；逐仓拒绝以下情况：存在 unmerged 条目或进行中操作、处于 detached HEAD（提示先建分支）、当前分支是该仓的默认主干、待提交路径属于 copyIgnoredFiles、新增的 160000 条目（嵌套 Git 仓的 gitlink）不属于 submodule；提交前按仓列出未跟踪文件清单并确认一次，文件名疑似密钥（.env*、*.pem、id_*）的默认不勾选并标红；推送一律写完整 refspec：git push -u origin HEAD:refs/heads/<branch>，不使用 --force；逐仓返回 committed / pushed / error。
双重防呆安全复位（Reset Slot）+ 对话清零提示：
主书桌（isMain: true）强制禁止复位（UI 隐藏 + 后端硬拦截）；
硬拦截（任一触发即拒绝，不改动任何仓）：书桌 state 不是 "ready" → desk_not_ready；任意组件 git status --porcelain=v2 --branch --untracked-files=all --ignore-submodules=none 有文件条目 → dirty，并红字高亮脏组件名单；存在进行中操作 → operation_in_progress；任一检查命令非 exit 0、超时、输出被截断，存在 skip-worktree / assume-unchanged 条目，或 git rev-parse --show-toplevel 与预期路径不符 → check_failed；属于该书桌的 Agent 有 running 或待审批的 → active_agent（用 agents.list 与 workspaces.list 查询，都带 includeBackground: true 并按 pageInfo.nextCursor 取完全部分页；路径规则：对书桌根目录与 Paseo 记录的 cwd / Workspace 路径两侧，各取原路径和 realpath 比较，任一组合中后者等于书桌根目录，或以「书桌根目录 + 路径分隔符」开头，即视为属于该书桌，desk-1 不匹配 desk-10；目录已不存在时，取最近的仍存在的上级目录的 realpath 再拼上其余部分；其他情况下 realpath 解析失败（如悬空 symlink、无权限）→ check_failed，不得当作无活动）；Agent、Workspace、终端或服务的查询报错 → check_failed；
软警示（需用户确认，UI 按类列在确认清单中，见第 9.3 节）：具名分支 ahead > 0、没有 upstream，或 upstream 已被删除 → unpushed（按上述 git status 输出判断：没有 branch.ab 行即为后两种，不得当作 ahead = 0，也不返回 check_failed；PR 合并后远端自动删除分支属于这种情况）；HEAD 上有不被任何分支、tag 或远程 ref 包含的提交（git rev-list --count HEAD --not --branches --tags --remotes 大于 0；此处计入远端 ref，与模块 A「冗余 rescue ref 的自动删除」不是同一条规则）→ detached_commits；不带条件调用 terminals.list 后按上述路径规则过滤 cwd，发现终端 → terminals（PolyDesk 无法检测其中是否有正在运行的程序，清单中写明「请确认其中没有正在运行的程序」）；全部匹配的 Workspace 中 scripts[].lifecycle 为 running 的服务 → services。确认必须绑定所见内容：入参 confirmedHeads: { repo, headSha }[]、confirmedTerminalIds、confirmedServiceNames。不带 confirmedHeads 的调用只做预检，返回上述结果与全部组件的 HEAD，不启动 job；执行必须带 confirmedHeads，覆盖全部组件，服务端先重做预检，HEAD 与 confirmedHeads 不一致返回 head_changed，一致的组件视为已确认其 unpushed 与 detached_commits，其他未确认的内容返回 needsConfirm 与对应清单；
通过后以 job 执行：（〔已实现〕knowledgeEngine 为 "maestro" 时先收集该书桌的经验，见第 8.4 节，失败只警告）每个主仓按「获取远端更新」的方式 fetch 一次；fetch 失败时不得静默忽略，返回 needsConfirm: ["stale_base"] 与上次成功 fetch 的时间（取法见上方「获取远端更新」），用户带 confirmStaleBase: true 重试后复位到本地已知主干并注明可能过时 → 主干失效检查（见第 6 节）→ 重新执行全部 Git 硬拦截与软警示检查（job 不调用 Paseo API，Agent、终端与服务只在同步预检中检查）：HEAD 与 confirmedHeads 不一致返回 head_changed，出现未确认的新内容（与本次执行调用的预检结果相比，如 fetch 后才出现的 unpushed、detached_commits）返回对应的 blockedReason 或 needsConfirm，不改动任何仓，要求重新确认 → 每个组件写 rescue ref（git update-ref refs/polydesk/rescue/<desk>/<timestamp> <headSha> ""，写入失败即中止）→ git switch --no-overwrite-ignore --detach <defaultRef>（严禁 git checkout、-f、reset --hard）→ 逐仓记录结果，全部成功后清除书桌记录的 startTask，中途失败时列出已复位与未复位的组件。
对话清零引导：复位成功后在 UI 提示旧会话仍保留之前工作的上下文，并提供跳转到该书桌的入口，由用户在书桌中自行新建 Agent 会话；插件不自动创建 Agent（创建 Agent 必须指定 provider/model，API 也无法打开空白草稿页）。
模块 C：〔已实现〕可选知识底座适配器（server/knowledge-adapter.ts）
〔已实现〕首版不接入任何知识引擎；knowledgeEngine 为 "none" 或缺失时不调用适配器，行为与首版完全相同。适配器的任何失败都只产生警告（写入该书桌的 step），不影响书桌进入 ready。接口：
ts
export interface KnowledgeAdapter { // Checked<T> 见 server/types.ts
  readonly id: "maestro" | "evolve";
  setupDesk(params: { // 建桌、补挂与续做时调用，可重复执行
    mainDeskPath: string;
    deskPath: string;
    sources: Array<{ name: string; path: string }>;
  }): Promise<{ warnings: string[] }>;
  getDeskKnowledgeStatus(params: { mainDeskPath: string; deskPath: string }): Promise<{ linked: boolean; detail?: string }>;
    // 〔已去掉〕listIssues，见第 9.20 节
    // 经验回流的收集与读取待审区见第 8.4 节，签名由实现决定
}
〔已实现〕MaestroAdapter（可选；以下行为除另有说明外，在 Maestro 0.5.91 上实测，2026-12-25）。前提：PATH 中能找到 maestro，且主书桌已有 .workflow/。不满足时跳过并说明原因；插件不替用户初始化主书桌。Windows 首批不支持，按找不到 maestro 处理。提示中写明查找的是 daemon 的 PATH，它可能与终端不同。<deskPath>/.workflow 是 symlink 或不是目录时整个跳过并警告，否则会写进它指向的目录（可能就是主书桌）。
〔已实现〕setupDesk：主书桌执行 maestro workspace identity init（可重复执行，ID 不变）；创建 <deskPath>/.workflow/，project.md 与 state.json 仅在不存在时写入（前者复制自主书桌，后者为 {"version":"3.0","status":"idle","sessions":[]}），严禁复制 repository.json 与 config.json；在书桌执行 identity init；用 maestro workspace list --json 核对已有链接，缺少时才执行 link（同名重复 link 会以退出码 1 失败）；同名链接指向其他目录时只警告，不改动。
〔已实现〕链接主书桌：maestro workspace link <主书桌绝对路径> --name main --share spec,knowhow,domain，只读，不带 --write：带写权限时书桌能用 --repo main 写回，但查重只读本书桌的知识库，近似重复会直接入库；经验改由第 8.4 节的流程回到主书桌。链接知识来源：对 knowledgeSources 逐个执行 link <path> --name <name> --share knowhow,domain，不共享 spec，不授予写权限。不接旧规范的原因：接入 4 份后，探索与规划类子代理启动时应注入约 272 KB，经管道传输 3 次都被截断成无效 JSON，规范反而可能注入不进去（没有在真实 Claude Code 中验证后果）；通用子代理的注入从 314 字节增至约 12 KB。旧规范由用户筛选后写入主书桌，插件不做复制与合并。链接不会传递，所以每张书桌都要各自链接全部来源；来源目录不会被写入。从设置中移除来源时，已有书桌上的链接不自动删除，界面给出 unlink 命令。
〔已实现〕给已经用过的书桌补链接：搜索进程只在启动时读取链接，磁盘上的索引也不随链接更新，补链接之后须执行 maestro search-daemon stop 并删除 <deskPath>/.workflow/wiki-index.json（可重建的索引），否则搜不到新来源。只在本次确实新增了链接时执行。书桌中的经验默认只写入本书桌，其他书桌看不到，由第 8.4 节的流程回到主书桌。搜索进程的启动与停止都有延迟：停止之前先等 search-daemon-spawning 消失（最多 2 秒），停止之后等 search-daemon.json 消失（最多 5 秒），再删除索引或移动目录。
〔延后〕EvolveAdapter（预留骨架）：后续对接 self-evolving-workflow 的 .evolve/config.json components 与 evolve skill link。
4.2 〔延后〕进阶功能（首版跑稳后迭代）
〔延后〕自动上下文注入（多模型兜底）：通过 server.addHook("agent.create.before") 自动给分身书桌的 Agent 注入极短的书桌身份提示（如当前是 work3、所在分支），即使轻量国产模型未主动翻读 AGENTS.md 也不会串台。
〔延后〕并发完工桌面/手机推送：通过 server.addHook("agent.turn.after") 监听分身书桌非后台 Agent 完成/失败，调用 server.notifications.send() 推送通知提醒人工验收与审批知识沉淀。
〔延后〕主书桌一键知识体检：在 Maestro / Evolve 模式下，为 work1 面板提供快捷触发 /maestro-knowledge audit 或 evolve kb lint 的按钮。
〔延后〕磁盘占用看板与构建缓存清理：统计各书桌体积，辅助清理过期前端构建缓存。
5. RPC 契约总表（shared/rpc.ts）

所有前后端通信必须使用 Zod + defineRpc / defineSubscription 强类型定义（两者均从 @getpaseo/plugin 导入）。RPC 名一律小写 kebab-case：defineRpc 只接受 /^[a-z][a-z0-9._-]*$/，含大写字母会直接抛错；TypeScript 常量名可保持 camelCase。
调用方式分三类：同步（查询与预检，总预算不超过 20s）；job（校验、取书桌锁后立即返回 { jobId }，在后台执行，书桌 state 的写入时机见第 4.1 节，进度经 polydesk.job.watch 推送；书桌忙时的处理见下一条）；订阅（polydesk.job.watch）。原因：Paseo 0.22.4 的插件 RPC 在 daemon 侧固定 30s 超时，超时后 handler 不会被取消，用户重试会并发执行同一批 Git 操作，所以 handler 必须自行去重。首版不提供取消 job 的 RPC。
书桌忙（书桌锁已被占用）时不并发执行，在入参校验之后、其他检查之前判断：同一操作的重复请求返回现有 jobId，即对同一书桌再次调用同一个 RPC，start-task 还要求 branchName 与 repos 相同；其他情况返回 blockedReason: "desk_busy" 与占用书桌的 activeJobId，不做任何改动。不带 confirmedHeads 的复位与拆除预检不算重复请求，书桌忙时一律返回 desk_busy。拆除正在归档、job 尚未启动时还没有 jobId，此时一律返回 desk_busy，并省略 activeJobId。expand 覆盖多张书桌，按第 4.1 节「部分书桌忙或被拒绝」处理。
书桌锁的释放：任何退出路径都要释放书桌锁，包括归档或写 registry 时抛错；job 结束时先写完 registry 并释放锁，再推送结束快照，否则客户端紧接着调用的 polydesk.pool.register-workspaces 会跳过刚处理完的书桌。
polydesk.job.watch 的首个事件必须是完整快照，此后每次变化都推送完整快照（不推增量，重连后重新订阅即可恢复）；结束的 job 在本插件进程内保留最终快照，很快结束的 job 也能读到结果，不会被当成 lost；找不到 job（例如 daemon 重启后内存中的 job 已丢失）时推送 status: "lost"，客户端随后以书桌持久状态为准重新读取。App 端不能靠 useSubscription 的状态判断断线：断线期间订阅可能一直是 live，宿主重连后自行恢复（0.22.4 浏览器端断线约 10 秒实测，更长时间没有测）；是否断线用 useHosts() 查所属 host 是否 online。订阅仍可能停在 error 或 closed，此时客户端必须改变 input（递增 attempt）重新订阅。
job 因 blockedReason 或 needsConfirm 中止时，status 为 failed，尚未执行的 step 为 skipped。expand 因某个主仓 fetch 失败或主干失效而中止时，范围内未被跳过的每张书桌，该仓的 step 都为 failed，message 说明原因。
Paseo 0.22.4 对所有插件 RPC 与订阅统一要求 daemon.manage 权限，并忽略 defineRpc 的 permissions 字段；安全校验由服务端自行完成（见第 2 节、第 6 节）。
首版写操作 RPC 的输出都带 blockedReason?：registry.json 不可读、Git 版本过低、归属标记不符或缺失时，分别返回 registry_error、git_too_old、not_owner，不做任何改动（注册、手动接管与注销对标记的处理见第 4.1 节）。polydesk.rescue.list 会自动删除冗余 rescue ref，遇到 git_too_old 或 not_owner 时只跳过自动删除，仍返回列表。
入参校验（第 6 节对名称、路径与 ref 的校验）不通过时，RPC 以带说明的错误返回，不使用 blockedReason，也不做任何改动；例外是 polydesk.rescue.resolve 的 ref 与 sha，仍返回 check_failed。job 中才发现不通过的，对应 step 为 failed，message 说明原因。
复位、拆除与注销的确认必须绑定所见内容：confirmedHeads 绑定 { repo, headSha }，confirmedTerminalIds、confirmedServiceNames、confirmedIgnoredFiles、confirmedIgnoredDirs、confirmedWorkspaceIds 分别绑定当时列出的终端、服务（scriptName）、忽略散文件、忽略目录与子目录 Workspace，confirmedDeskNames 绑定注销时列出的分身书桌；stale_base 没有对应清单，用 confirmStaleBase: true 确认。复位与拆除的预检和执行共用同一个 RPC：不带 confirmedHeads 的调用只做预检，不写 state、不归档、不启动 job；执行必须带 confirmedHeads，覆盖全部工作区完整的子仓（没有时传空数组），服务端先重做预检，HEAD 与 confirmedHeads 不一致（含未覆盖的子仓）返回 head_changed，出现未确认的内容返回对应的 blockedReason 或 needsConfirm；job 在改动任何仓之前（复位在 fetch 之后，拆除在归档之后）重新执行全部 Git 硬拦截与软警示检查，规则相同。因此中止时，客户端重新调用预检，取得最新清单后再确认。
共享类型（shared/rpc.ts）：
ts
export type BlockedReason =
  | "main_desk" | "dirty" | "operation_in_progress" | "check_failed" | "active_agent"
  | "head_changed" | "submodule" | "nested_repo" | "branch_exists" | "not_owner" | "git_too_old"
  | "desk_not_ready"                      // 复位与新建分支：书桌 state 不是 "ready"
  | "dir_exists"                          // 仅 expand：目标书桌目录已存在但不在 registry 中，或名称与其他编号的书桌重复
  | "registry_error"                      // registry.json 不可读，拒绝全部写操作（见第 3.4 节）
  | "branch_missing" | "branch_occupied" | "branch_changed" | "desk_busy"; // 前三个仅 open-branch（见第 9.19 节）；desk_busy：书桌忙，或要注销的池中有书桌忙；同时返回 activeJobId（见上文「书桌忙」）
export type NeedsConfirm =
  | "unpushed" | "detached_commits" | "terminals" | "services"
  | "stale_base"                          // 复位、建桌、新建分支的 job 中 fetch 失败；拆除预检没有成功的 fetch 记录（不计跳过 fetch 的仓）
  | "ignored_files"                       // 仅拆除：内容不同，或主书桌没有同路径文件的忽略散文件（ignoredFiles），以及名单外的忽略目录（ignoredDirs 中 isCache 为 false 的项）
  | "other_workspaces"                    // 仅拆除：书桌子目录下的其他 Workspace（otherWorkspaces）
  | "desks_exist";                        // 仅注销：池中仍有分身书桌（desks）
export type DeskHealth = "ok" | "incomplete" | "dir_missing" | "remove_unfinished" | "busy";
export interface JobSnapshot {
  jobId: string;
  kind?: "expand" | "fetch-all" | "start-task" | "reset" | "remove" | "collect"; // "collect" 为〔已实现〕，见第 8.4 节；另有 "index" 与 "open-branch"，见第 9.18、9.19 节； 只有 status 为 "lost" 时省略
  status: "running" | "succeeded" | "failed" | "lost"; // 任一 step 为 failed，或因 blockedReason、needsConfirm 中止时，结束后为 failed；skipped 不影响 status，界面须另行显示（见第 7 节 Step 3）
  blockedReason?: BlockedReason;          // job 内重新检查未通过时给出；expand 中单张书桌被拒绝的原因写在该书桌的 step 中
  needsConfirm?: NeedsConfirm[];          // fetch 失败时的 stale_base，或 job 内重新检查出现的未确认内容
  lastFetchAt?: string;                   // 上次成功 fetch 的时间，needsConfirm 含 stale_base 时给出；取法见第 4.1 节「获取远端更新」，未知时省略；desk.status 与 desk.remove 的 lastFetchAt 相同
  steps: Array<{
    desk: string;
    repo?: string;                        // 省略表示书桌级结果，如目录已存在、模板有差异、拆除后根目录有剩余内容；同一书桌可有多条
    status: "pending" | "running" | "done" | "skipped" | "failed";
    blockedReason?: BlockedReason;        // expand 中该书桌或该仓被拒绝的原因
    message?: string;                     // 说明文字；涉及文件或目录时逐个列出；同时有 isNote: true 的（〔已实现〕，isNote?: boolean）只是说明，不是执行结果，见第 9.8 节
  }>;
}
RPC Name	Input 关键字段	Output 关键字段	说明
polydesk.pool.list	{}	{ pools: PoolSummary[], backups: Array<{ poolId, desk, path, expiresAt }>, registryError?: { path, message } }（PoolSummary 含 PoolConfig 的当前设置与 quarantine: Array<{ path, createdAt }>、〔已实现〕keptTaskFiles?: string[]；每张书桌含 state、health、healthDetail?、activeJobId?）	同步：列出全部已注册系统与书桌（不触发 git fetch）、各池隔离区的残留目录，以及全部忽略文件备份与到期日（含已注销的池）；registry.json 不可读时返回 registryError；〔已实现〕附各书桌中会一直保留的旧版任务文件（keptTaskFiles，绝对路径，以磁盘上的文件为准，没有时省略，规则见第 9.20 节），界面据此提示，用户删除这些文件后不再提示
polydesk.pool.register	{ name, rootDir, mainDeskName?, deskPrefix?, syncFiles?, copyIgnoredFiles?, cacheDirNames?, repos?: RepoConfig[] }	{ ok, pool?, discoveredRepos: Array<{ name, defaultRef?, candidateRefs: string[], hasSubmodules }>, needsDefaultRef: string[], blockedReason?, warnings }	同步：注册系统并自动发现主目录下全部子 Git 仓，为每仓保存显式主干（探测不到的仓列入 needsDefaultRef，由用户从该仓的 candidateRefs（可选主干的 ref 全名）中选择后带 repos 重试，不回退到 HEAD）；对已注册的同一 rootDir（按 realpath 比较）重新执行即更新传入的设置，未传的保持不变，不重复建池，可更新的字段与限制见第 4.1 节；以独占创建写 <rootDir>/.polydesk-owner.json，已属于其他 registryId 时返回 not_owner；含已初始化 submodule 的子仓在 warnings 中提示不支持拆除；〔已实现〕输入增加 knowledgeEngine、knowledgeSources，输出增加 maestroDetected?（主书桌已有 .workflow/，界面据此提示可以开启）；〔延后〕agentBridgeFiles 输入
polydesk.pool.unregister	{ poolId, confirmedDeskNames?: string[] }	{ ok, blockedReason?, needsConfirm?: NeedsConfirm[], desks?: string[], activeJobId? }	同步：注销书桌池，只删除 registry 中的池记录，以及 registryId 属于本插件的 <rootDir>/.polydesk-owner.json；不改动书桌目录、worktree、Paseo Workspace、rescue ref 与忽略文件备份；标记属于其他 registryId 时返回 not_owner；池中仍有分身书桌时返回 needsConfirm desks_exist 与书桌清单 desks，带 confirmedDeskNames 重试，与当前书桌不一致时重新要求确认；该池有书桌忙时拒绝，返回 desk_busy 与 activeJobId
polydesk.pool.takeover	{ rootDir }	{ ok, blockedReason?, previousRegistryId? }	同步：用户确认后手动接管，把 <rootDir>/.polydesk-owner.json 改写为本插件的 registryId；标记缺失或无法读取时同样写入，不返回 previousRegistryId
polydesk.pool.expand	{ poolId, startIndex, endIndex, syncTemplates?, forceOverwriteTemplates?, confirmStaleBase?: boolean }	{ jobId?, blockedReason?, needsDefaultRef?: string[] }（模板差异警告、按书桌的拒绝原因与逐仓结果在 JobSnapshot 的 steps 中）	job：startIndex、endIndex 为不小于 2 的整数（1 固定为主书桌）；幂等批量建桌、扩容、补挂新增子仓，并续做残缺与目录丢失的书桌（逐仓按 ready / interrupted_add / missing 判定，其余组合返回 check_failed 且不改动该书桌）；state 为 removing 的书桌与忙的书桌跳过；启动 job 前发现新增子仓并探测主干，探测不到时不启动 job，返回 needsDefaultRef，由用户选择后经 polydesk.pool.register（带 repos）保存再重试；job 中 fetch 失败时不挂载任何子仓、不改动书桌 state，返回 needsConfirm stale_base 与上次成功 fetch 的时间，带 confirmStaleBase: true 重试后使用本地已知主干；拷贝本地忽略配置；forceOverwriteTemplates 覆盖模板前先备份原文件；不调用 Paseo API；〔延后〕enableWrite 输入、.env.polydesk 与多模型桥接
polydesk.pool.register-workspaces	{ poolId }	{ blockedReason?, results: Array<{ desk, workspaceId?, status: "registered" | "existing" | "restored" | "skipped" | "error", message? }> }	同步：为缺少 paseoWorkspaceId 的 ready 书桌注册 Paseo Workspace（同一书桌池的调用串行执行；先用 workspaces.list 按书桌路径查重，比较规则见第 4.1 节，带 includeBackground: true 并取完全部分页，已有则复用其 ID，没有才 workspaces.create，并归到同一个 Paseo 项目，规则见第 4.1 节）；已有 paseoWorkspaceId 且目录仍在的书桌，state 为 removing，或 state 为 ready 而该 Workspace 已被归档时，用 workspaces.open(书桌目录) 恢复（有 paseoProjectId 的还要核对所属项目），没有 paseoWorkspaceId 的 removing 书桌跳过；creating 书桌与忙的书桌跳过；书桌不忙而记录中有 archivedDirs 时，不论 state 与上述跳过条件，都先恢复其中的目录，见第 4.1 节「归档后的恢复」；可重复执行
polydesk.job.watch	{ jobId, attempt?: number }	事件：JobSnapshot	订阅（defineSubscription）：首个事件为完整快照，此后每次变化推送完整快照；job 不存在时推送 status: "lost"；attempt 只用于 error 后改变 input 重新订阅
polydesk.desk.status	{ workspaceDir }	{ isManaged, isMain, poolId?, deskName?, deskState?, health?: DeskHealth, healthDetail?, activeJobId?, lastFetchAt?, repos: RepoGitStatus[], warnings, registryError?: { path, message } }（RepoGitStatus：{ repo, check: "ok" | "failed", checkMessage?, headSha?, branch?, dirtyFiles?, upstream?: "tracking" | "none" | "gone", ahead?, behind?, detachedCommits?, unpushedCommits?, operations? }；check 为 failed 时只有 repo、check、checkMessage；detached 时省略 branch 与 upstream；ahead 只在 upstream 为 tracking 时给出）	同步（总预算不超过 20s）：workspaceDir 按第 4.1 节模块 B 安全复位的路径规则与书桌根目录比较，只认相等的，其他带 workspaceDir 的 RPC 相同；受控并发扫描当前书桌全部子仓的分支、脏状态、未推送数、detached 提交数、ahead/behind 与进行中操作；查询失败的仓标为检查失败，不显示为 clean；registry.json 不可读时返回 registryError；〔已实现〕knowledgeStatus?: { linked, detail? }（读取失败时省略）；〔延后〕presets
polydesk.desk.fetch-all	{ workspaceDir }	{ jobId?, blockedReason?, activeJobId? }	job：对当前书桌全部子仓按主仓去重执行 fetch（命令见第 6 节「fetch 的固定命令」），逐仓报告失败，不静默忽略；打开拆除对话框时客户端先执行本 job；〔延后〕顺带刷新合并状态探测
polydesk.desk.start-task	{ workspaceDir, mode: "new", branchName, repos, confirmStaleBase?: boolean }（不再实现 mode: "reopen"，改用 polydesk.desk.open-branch，见第 9.19 节）	{ ok, jobId?, blockedReason?, activeJobId?, blockedRepos?: Array<{ repo, reason: BlockedReason, message }> }	同步预检 + job：书桌 state 不是 ready（desk_not_ready）、工作区不干净、存在进行中操作、已有同名本地分支（branch_exists，重跑时已完成的组件除外，见第 4.1 节）或检查失败时拒绝且不改动任何仓；job 中每主仓 fetch 一次（失败时不改动任何仓，返回 needsConfirm stale_base 与上次成功 fetch 的时间，带 confirmStaleBase: true 重试后以本地已知主干为起点）→ 重新执行全部 Git 检查 → 每仓写 rescue ref → 记录起点 → git switch --no-overwrite-ignore --no-track -c <branch> <起点 sha>
polydesk.desk.reset	{ workspaceDir, confirmedHeads?: { repo, headSha }[], confirmedTerminalIds?: string[], confirmedServiceNames?: string[], confirmStaleBase?: boolean }	{ ok, jobId?, blockedReason?, message?, activeJobId?, needsConfirm?: NeedsConfirm[], blockedRepos: Array<{ repo, reason: BlockedReason, message }>, heads: Array<{ repo, headSha, unpushed, detachedCommits, unpushedCommits?, upstream? }>（后两项见第 9.3 节）, terminals: Array<{ id, name, cwd }>, services: Array<{ scriptName, workspaceId, directory }> }	同步预检 + job：不带 confirmedHeads 的调用只做预检并返回全部子仓的 heads，不启动 job；执行必须带 confirmedHeads，覆盖全部子仓；硬拒绝 main_desk、desk_not_ready、dirty、operation_in_progress、check_failed、active_agent、not_owner、git_too_old、desk_busy；unpushed（含没有 upstream 与 upstream 已被删除）、detached_commits、terminals、services 须绑定内容确认；job 中 fetch 失败返回 needsConfirm stale_base 与上次成功 fetch 的时间；fetch 之后重新执行全部 Git 硬拦截与软警示检查，HEAD 与 confirmedHeads 不一致返回 head_changed，出现未确认的新内容返回对应的 blockedReason 或 needsConfirm；blockedReason 为 check_failed 时，message 给出具体原因；〔已实现〕job 开头先收集该书桌的经验（第 8.4 节）
polydesk.desk.remove	{ poolId, deskName, confirmedHeads?, confirmedTerminalIds?, confirmedServiceNames?, confirmedIgnoredFiles?: string[], confirmedIgnoredDirs?: string[], confirmedMovedDirs?: string[], confirmedWorkspaceIds?: string[], confirmStaleBase?: boolean }	{ ok, jobId?, blockedReason?, message?, activeJobId?, needsConfirm?: NeedsConfirm[], lastFetchAt?, blockedRepos（元素同 polydesk.desk.reset）, heads, terminals, services（三者的元素同 polydesk.desk.reset）, ignoredFiles: string[], ignoredDirs: Array<{ path, sizeBytes: number | null, isCache, isMoved?: boolean }>, movesWorkflow?: boolean, otherWorkspaces: Array<{ workspaceId, directory }>, archived: Array<{ workspaceId, archivedAt: string | null }> }	同步预检与归档 + job：客户端先执行 polydesk.desk.fetch-all，完成后再调用；不带 confirmedHeads 的调用只做预检，不写 state、不归档；执行必须带 confirmedHeads，覆盖全部工作区完整的子仓（没有时传空数组），服务端先重做预检，HEAD 与 confirmedHeads 不一致返回 head_changed；预检只做本地检查并返回上次成功 fetch 的时间，本插件进程内该书桌没有成功的 fetch 记录或最近一次 fetch 失败时返回 needsConfirm stale_base（不计跳过 fetch 的仓）；在复位的检查（desk_not_ready 除外）之外，硬拒绝 submodule、nested_repo，软警示 ignored_files（含名单外的忽略目录）与 other_workspaces；执行时先取得书桌锁，预检通过后归档书桌 Workspace 与已确认的子目录 Workspace 并逐个核对 archivedAt（任一为 null 即中止，用 workspaces.open 恢复已归档的，书桌 state 恢复为归档前的值）→ job：重新执行全部 Git 检查 → 备份忽略散文件（失败即中止，不移除任何仓）→ 写 rescue ref → 逐仓 git worktree remove（不带 --force，不执行 prune；目录缺失、interrupted_add 与其余组合的仓按第 4.1 节处理；改动任何子仓之前中止的，恢复归档前的 state，见第 4.1 节「拆除中止（job）」）→ 清理书桌根目录 → 删除书桌记录；blockedReason 为 check_failed，或归档中止时，message 给出具体原因；〔已实现〕job 开头先收集该书桌的经验，子仓 .workflow 中被忽略的目录移入隔离区（第 8.4 节）；ignoredDirs 中 isMoved 为 true 的目录改名移入隔离区，省略即随子仓删除；movesWorkflow 为 true 表示先收集经验，并把书桌根目录的 .workflow 移入隔离区，省略即留在原处；confirmedMovedDirs 是 confirmedIgnoredDirs 中预检写明 isMoved 的目录，其中执行时会删除而不是移走的（如确认之后关闭了知识引擎），按没有确认处理，返回 needsConfirm ignored_files，省略时不核对
polydesk.rescue.list	{ poolId }	{ blockedReason?, items: Array<{ repo, ref, sha, desk, createdAt, subject }> }	同步：列出由 rescue ref 保管、且未被本地分支、tag 或该仓 defaultRef 包含的提交（可恢复提交）；冗余 rescue ref 自动删除，判断命令见第 4.1 节「冗余 rescue ref 的自动删除」；给出 blockedReason 时没有执行自动删除
polydesk.rescue.resolve	{ poolId, repo, ref, sha, action: "restore" | "delete", branchName? }	{ ok, blockedReason?, branch? }	同步：由用户选择把可恢复提交恢复为新分支（git branch <branchName> <sha>）或删除该 rescue ref（git update-ref -d --no-deref <ref> <sha>）；ref 不在 refs/polydesk/rescue/ 下、在该仓列不出或与 sha 不符时返回 check_failed，恢复时已有同名本地分支（含名称互为上下级）返回 branch_exists，两种情况都不做任何改动
polydesk.desk.list-branches	{ workspaceDir }	见第 9.19 节	〔已实现〕同步：列出可检出的已有分支并标记其他书桌占用冲突；打开由 polydesk.desk.open-branch 执行
polydesk.desk.diff	{ workspaceDir, repoName }	{ statusShort, diffStat, diffText, truncated }	〔延后〕同步：读取指定子组件仓的详细变更
polydesk.desk.commit-push	{ workspaceDir, repos: string[], message, push: boolean, confirmedUntracked: { repo, paths: string[] }[] }	{ jobId }（JobSnapshot 的 steps 中逐仓给出 committed、pushed 与 error）	〔延后〕job：目标为有改动的仓加当前分支有未推送提交的仓；拒绝 unmerged 条目与进行中操作、detached HEAD、默认主干分支、copyIgnoredFiles 中的路径、不属于 submodule 的新增 gitlink（160000 条目）；未跟踪文件按仓确认；推送写完整 refspec
polydesk.board.upsert-task	—	—	〔已去掉〕，见第 9.20 节。第一批另新增 polydesk.knowledge.inbox 与 polydesk.knowledge.collect（第 8.5 节）
polydesk.board.delete-task	—	—	〔已去掉〕，见第 9.20 节
polydesk.board.sync-merge-status	待定	待定	〔延后〕逐组件探测分支的合并状态（active / merged / merged_likely / no_commits / remote_deleted_hint / unknown），规则见第 3.2 节；原设计按任务探测，任务功能去掉后，RPC 的名称、输入与输出须重新设计
polydesk.pool.save-presets	{ poolId, presets }	{ presets }	〔延后〕同步：保存/更新组件预设组
6. 安全与工程红线（AI 开发时必须遵守）
严禁 Shell 命令注入：
所有 git 调用（以及〔已实现〕的 maestro、〔延后〕的 evolve 调用）只能经 server/git/run.ts 这一个子进程出口（maestro 另有自己的子命令白名单：--version、workspace identity init、workspace list、workspace link、search-daemon stop、session list、session open、knowledge review、knowledge stage、kg sync；不执行 knowledge promote，入库只由用户确认后的 Agent 执行；单条命令超时 15 秒；不占用 Git 的名额，另有最多 2 个并发；kg sync 的限时、并发与调用位置不同，见第 9.18 节；只在持有书桌锁的 job、不取书桌锁的收集 job 或不持锁的同步 RPC 中调用（要写 registry 的，先读完再进入队列），不得在持有 Git 名额、主仓锁或 registry 队列时调用；启动前清除 MAESTRO_PROJECT_ROOT 与 MAESTRO_ROOT），使用 node:child_process 的 execFile / spawn（参数数组），禁止拼接命令字符串传给 exec()。
对用户输入的 repoName、branchName、deskPrefix、mainDeskName、cacheDirNames 以及 syncFiles、copyIgnoredFiles 路径（〔延后〕alias）做严格白名单校验（拒绝 ..、绝对路径穿越、以 - 开头的参数注入）；repoName 只在已发现的子仓列表中精确查找，不用用户输入拼接路径。
deskPrefix、mainDeskName 与 cacheDirNames 的每一项不得含路径分隔符；syncFiles 与 copyIgnoredFiles 只接受相对路径，分别限于书桌根目录与子仓之内。
syncFiles 的路径不得落在任何子仓目录之内：注册时与每次同步前都检查，并核对父目录的 realpath，父目录经 symlink 指向子仓或书桌之外时同样拒绝。
deskPrefix 与 mainDeskName 还必须能作为 ref 的路径段：用 git check-ref-format 检查 refs/polydesk/rescue/<deskPrefix>1/x 与 refs/polydesk/rescue/<mainDeskName>/x，不合法则拒绝；否则写不了 rescue ref，书桌将无法复位、拆除或新建分支。
repos[].defaultRef 只接受以 refs/heads/ 或 refs/remotes/ 开头、能用 git show-ref --verify 查到并能解析为提交的完整 ref，其余拒绝；否则传入 --remotes 之类的参数，会让冗余 rescue ref 的判断计入全部远端 ref。
polydesk.rescue.resolve 只接受 refs/polydesk/rescue/ 下、能在该仓用 git for-each-ref 列出且与入参 sha 相符的 ref，其余返回 blockedReason: "check_failed"；恢复用的 branchName 按上述白名单校验。
copyIgnoredFiles 拷贝时对源文件与目标父目录做 realpath，确认仍在各自子仓内；用 lstat 判断目标是否存在，并始终以 fs.constants.COPYFILE_EXCL 复制，不覆盖已有文件，也不经悬空 symlink 写到书桌之外。
子进程环境中删除 GIT_DIR、GIT_WORK_TREE、GIT_INDEX_FILE 等会改变仓库定位的变量，并把 GIT_CEILING_DIRECTORIES 设为书桌目录；对每个子仓先核对 git rev-parse --show-toplevel 等于预期路径。
run.ts 执行的全部 git 命令都带 -c submodule.recurse=false -c maintenance.auto=false -c gc.worktreePruneExpire=never。第一项：否则用户开启 submodule.recurse 时，git switch 会移动 submodule 的 HEAD，其中只由 HEAD 指向的提交会失去 ref；切换后 submodule 由用户自行更新。后两项：防止自动 gc 执行 git worktree prune，清掉暂时不可见书桌的登记；会触发自动 gc 的不只是 fetch，主仓是部分克隆时，建桌与切换按需补取对象也会触发。status 与 worktree list、remove、unlock 另带 -c core.ignorecase=false 与 -c core.untrackedCache=false。前一项：磁盘区分大小写而主仓误设 core.ignorecase=true 时，status 会漏掉只差大小写的文件，worktree remove 会移除路径只差大小写的另一个 worktree。后一项：用户开启 untracked cache 时，status 会复用按 core.ignorecase=true 得到的结果，仍然漏掉这类文件。
严禁破坏性 Git 操作：
任何流程都禁止使用 git checkout -f、git reset --hard、git clean -fd；切换 HEAD 一律使用 git switch --no-overwrite-ignore（复位用 --detach，开工用 --no-track -c），不使用 git checkout，避免静默覆盖被忽略的用户文件。
禁止执行 git worktree prune（它作用于整个主仓，会清掉其他暂时不可见书桌的登记），也不得经自动 gc 间接执行（由上文 run.ts 附加的参数保证）；禁止对 worktree 使用 --force（含 git worktree add 与 git worktree remove）；子仓含已初始化的 submodule 时拒绝拆除（blockedReason: "submodule"）。
移动 HEAD 或移除 worktree 之前，必须先为每个子仓写 rescue ref：git update-ref refs/polydesk/rescue/<desk>/<timestamp> <headSha> ""（<timestamp> 为不含冒号的 UTC 时间 YYYYMMDDTHHMMSSsssZ，隔离区与备份目录沿用同一格式）；写入失败即中止，不改动任何仓。
删除 rescue ref 一律带旧值：git update-ref -d --no-deref <ref> <sha>；自动删除只限第 4.1 节「冗余 rescue ref 的自动删除」规定的情况，其他远端分支不算，判断出错即保留。
fetch 的固定命令：插件只用这一条命令 fetch，参数以数组传入，并同样带 run.ts 附加的参数：git fetch --prune --no-prune-tags --no-tags --no-recurse-submodules --refmap= <remote> +refs/heads/*:refs/remotes/<remote>/* <排除项…>。它不改动本地分支与 tag：否则 fetch.pruneTags 或含 refs/tags/ 的 refspec 会删掉本地 tag，写向 refs/heads/ 的 refspec 会覆盖本地分支，递归 fetch 会在 submodule 中造成同样的后果，提交可能因此失去全部 ref。
fetch 的排除项：来自用户为该远端配置的 refspec（git config --get-all remote.<remote>.fetch），插件对被排除的远端 ref 既不更新也不删除，否则 --prune 会删掉它们。以 ^ 开头的负向 refspec 原样附上；目标是 refs/remotes/<remote>/<X>（<X> 可含 *）而来源不是 refs/heads/<X> 的，各追加一条 ^refs/heads/<X>，例如 +refs/pull/*/head:refs/remotes/origin/pr/* 对应 ^refs/heads/pr/*。目标中 * 之前的部分是 refs/remotes/<remote>/ 的前缀的（如 +refs/remotes/*:refs/remotes/*），无法逐一对应，追加一条 ^refs/heads/*；主干因此落在排除项内，不执行 fetch，按 fetch 失败处理。后一类不要改成附上原 refspec：来源在远端已删除、目标与同名分支重叠，或不带 + 而来源被强推时，fetch 会一直失败。
比较 refspec 前先补全简写：目标以 remotes/ 开头的补上 refs/；来源写成 heads/<X> 或 <X> 的视为 refs/heads/<X>（HEAD 除外，它指远端的 HEAD）。已知限制：来源的简写在远端既是分支又是 tag 时，按分支处理。
fetch 的 <remote> 由该仓的 defaultRef 得出，不看当前分支的 upstream：在 git remote 列出的名称中（名称可能含 /），取使 defaultRef 以 refs/remotes/<remote>/ 开头的那一个；其他远端的 ref 不更新。没有匹配，或匹配到的名称与另一个远端名互为路径前缀（如 team 与 team/up），或 defaultRef 对应的远端分支落在上述任一排除项（含用户的负向 refspec）内时，不执行 fetch，按 fetch 失败处理。
跳过 fetch 的仓：defaultRef 是 refs/heads/ 下的本地分支时，跳过该仓的 fetch，不算失败，不产生 stale_base，也不计入上次成功 fetch 的时间。fetch-all 中该仓的 step 为 skipped；复位、新建分支与建桌照常处理该仓，step 不受影响。
fetch 的已知限制：主仓是单分支克隆或浅克隆时，也会拉取该远端的全部分支，数据量大时可能超时，表现为 fetch 失败（stale_base）。
主干失效检查：复位、新建分支与建桌的 job 在 fetch 之后（含跳过 fetch，或用户确认使用本地已知主干）、改动任何仓与书桌 state 之前，确认涉及的各仓 defaultRef 仍能解析为提交。任一仓不能时（如远端主干改名，原 ref 已被 fetch 清理），整个 job 中止并返回 check_failed，不改动任何仓；该仓的 step 为 failed，message 提示重新注册并为该仓选择新的主干。
检查失败一律拒绝：只有 exit 0、未超时、输出未被截断的检查才算通过，其余一律返回 blockedReason: "check_failed"，空输出不等于 clean。状态命令固定为 git status --porcelain=v2 --branch --untracked-files=all --ignore-submodules=none；用 git ls-files -v 查找 skip-worktree 与 assume-unchanged 条目，存在即返回 check_failed；git status 返回 0 不能说明 worktree 完整，挂载状态以 git worktree list --porcelain 为准。
复位、拆除与开工前显式检查进行中操作：用 git rev-parse --git-path 定位 rebase-merge、rebase-apply、MERGE_HEAD、CHERRY_PICK_HEAD、REVERT_HEAD、BISECT_LOG、sequencer，任一存在即返回 blockedReason: "operation_in_progress"；插件不替用户执行 --abort 或 --quit。
复位与拆除前检查 Paseo 中的活动：是否属于该书桌按第 4.1 节模块 B 安全复位的路径规则判定；agents.list 与 workspaces.list 必须带 includeBackground: true（默认不返回后台 Agent 与后台 Workspace）并取完全部分页；有 running 或待审批（pendingPermissions 非空）的 Agent 即拒绝（blockedReason: "active_agent"）；Agent、Workspace、终端或服务任一查询报错同样拒绝（check_failed）；终端与全部匹配 Workspace 中的 running 服务须经用户确认。
需要用户确认的内容必须绑定当时展示的清单（如 confirmedHeads: { repo, headSha }[]），不得用一个布尔值放行，例外只有两项：stale_base 没有对应清单，用 confirmStaleBase: true 确认；forceOverwriteTemplates 只覆盖书桌根目录的模板，且覆盖前已备份原文件，可以找回；不带 confirmedHeads 的复位与拆除调用只做预检；job 在改动任何仓之前（复位在 fetch 之后，拆除在归档之后）重新执行全部 Git 硬拦截与软警示检查，HEAD 与 confirmedHeads 不一致即返回 blockedReason: "head_changed"，出现未确认的新内容返回对应的 blockedReason 或 needsConfirm。
被中断的 git worktree add 留下的残留目录只能改名移入隔离区 <rootDir>/.polydesk-quarantine/<desk>-<repo>-<timestamp>/，不得删除；〔已实现〕拆除时移入的 .workflow 命名见第 4.1 节与第 8.4 节；隔离区不自动清理，由用户在总览页查看后手动清理。
严禁对 isMain === true 的主书桌执行 reset 或 remove。主书桌保护、路径白名单、归属标记与上述检查都在服务端 desk-ops 入口执行，UI 隐藏按钮只是体验，不算安全措施。
严禁通过 fs.rm(..., { recursive: true }) 直接删除包含 Git worktree 的书桌，必须先经 git worktree remove 卸载全部子仓；书桌根目录只删除内容未变（与主书桌当前同名文件内容相同；旧版的任务文件按第 9.20 节判断）的插件生成文件，再用非递归的 fs.rmdir，目录非空则保留。
版本与权限校验：
插件启动时执行 git --version，低于 2.38 时说明原因并拒绝全部写操作（blockedReason: "git_too_old"）。
每次写操作前核对 <rootDir>/.polydesk-owner.json 中的 registryId 与本插件 registry 一致，不一致、标记缺失或无法读取时返回 blockedReason: "not_owner"，不自动重建标记；注册、手动接管与注销对标记的处理见第 4.1 节。
registry.json 不可读时拒绝全部写操作（blockedReason: "registry_error"），不覆盖、不重建原文件，启动时的清理也不执行（见第 3.4 节）。
Paseo 0.22.4 不按调用者区分权限（见第 2 节），所有危险操作的校验都必须由服务端自行完成。
跨平台兼容与友好锁提示（macOS / Linux / Windows）：
路径构造统一使用 node:path 绝对路径；
〔已去掉〕账本与身份牌的写法，见第 9.20 节；
〔延后〕Windows 上调用 maestro / evolve .cmd shim 时做好跨平台解析（〔已实现〕首批在 Windows 上跳过 Maestro 对接并说明原因）；
当 Git 操作遇到 index.lock / EPERM / EBUSY（常见于 IDEA、Java 后端进程或防病毒软件占用文件）时，必须返回清晰人话指引（按原因分别说明：锁文件还在、没有权限、磁盘空间不足；文件被占用时提示先停止运行中的服务或关闭占用的 IDE），而非仅抛原始 stderr；插件不得自动删除 index.lock。
性能限流、超时与并发安全：
禁止在打开总览页时对全部书桌自动触发 git fetch（7 仓 × 10 书桌 = 70 个 worktree 会引发进程风暴）；
书桌池批量状态扫描必须加并发限流（最多 4～6 个并发 git 子进程），按需刷新当前活跃书桌；
插件 RPC 在 daemon 侧固定 30s 超时，超时后 handler 不会被取消：同步 RPC 总预算不超过 20s；联网 Git 命令（fetch；〔延后〕push）只能在 job 中执行，超时 60s；git switch、git worktree add、git worktree remove 只在 job 中执行，不适用下述 5s 查询超时，其中 git worktree remove 不设短超时（中途终止会留下删除一半的目录）；本地查询（status / rev-parse / worktree list / merge-base）超时 5s；书桌忙时不并发执行，处理规则见第 5 节；
子进程超时后结束整个进程组：先发 SIGTERM，宽限 5s 仍未退出再发 SIGKILL（SIGKILL 会让 git worktree add 留下 locked initializing 登记，由续做流程处理）；
锁分三层：registry 串行队列只保护 registry.json 的读改写（同目录 .tmp + 原子 rename，持有期间不运行 git）；书桌锁覆盖一张书桌上的整个 job（拆除从重做预检开始）；主仓锁以 git rev-parse --path-format=absolute --git-common-dir 为 key，覆盖同一主仓的 fetch、git worktree add / remove 与建分支等单条命令；fetch 按主仓去重，一次 fetch 供所有书桌使用；
registry.json 是唯一业务数据来源；〔已去掉〕账本与身份牌的单向投影，见第 9.20 节。
7. 给 AI 的分步开发指令与验收清单

把本文档交给 AI（Claude / Codex / Gemini / 千问均可）时，直接附上提示词： “请严格按《paseo-polydesk 插件开发设计规格书》的 Step 1 到 Step 4 逐步实现首版（未标注〔已实现〕〔下一版〕〔延后〕的内容）。严格遵守第 2 节编译边界和第 6 节安全红线，每完成一步先跑 typecheck 和单元测试验证通过再进入下一步。”

Step 1：初始化插件脚手架
bash
mkdir -p /临时空目录/paseo-polydesk
paseo plugin init /临时空目录/paseo-polydesk --id paseo-polydesk
# 把 /临时空目录/paseo-polydesk 中生成的文件拷入 /绝对路径/paseo-polydesk（不覆盖仓库已有文件，如 .gitignore 需手动合并）
cd /绝对路径/paseo-polydesk
npm install
paseo plugin init 只接受空目录（本仓库已有 doc/、.workflow/ 与 .git，直接 init 会报 Plugin directory must be empty），所以先在临时空目录生成脚手架，再拷入本仓库。
配置 paseo-plugin.json："id": "paseo-polydesk"、"name": "PolyDesk"（脚手架不生成 name，需手动加入）、"requirements": { "paseo": ">=0.22.4" }。
运行环境：Paseo >=0.22.4；Git >=2.38（插件启动时执行 git --version 检查，低于 2.38 时说明原因并拒绝全部写操作）。
Step 2：实现 shared/ 与 server/ + 全量单测
实现 shared/rpc.ts（第 5 节未标注版本的 13 个 RPC 与 1 个订阅契约，以及 BlockedReason、NeedsConfirm、DeskHealth、JobSnapshot 类型）。
实现 server/registry.ts、server/git/run.ts、server/git/repo.ts、server/desk-ops.ts、server/jobs.ts、server/handlers.ts 和 index.server.ts；server/legacy-files.ts（见第 9.20 节）；〔已实现〕server/knowledge-adapter.ts；〔延后〕server/agent-rules.ts、server/hooks.ts。
编写 Node 单元测试（用临时目录创建 3 个本地 bare + clone Git 仓模拟前后端+中间件，其中 1 个主干叫 main、1 个叫 master）。首版发布门槛：下列未标注版本的测试全部通过；标注〔延后〕的提交与推送测试在实现提交功能的版本中作为发布门槛：
 自动发现全部 3 个子仓，正确探测 origin/main 与 origin/master，并以 ref 全名保存为各仓的 defaultRef；无远端、探测不到主干的仓返回 needsDefaultRef，不回退到 HEAD；对同一 rootDir 带 repos 重新注册可修改 defaultRef，且不重复建池；一个子仓是另一个子仓的 linked worktree 时只纳入后者并提示，建出的书桌可以复位与拆除；
 修改设置测试：对同一 rootDir 重新注册时只更新传入的 syncFiles、copyIgnoredFiles、cacheDirNames、deskPrefix 与 repos，未传的字段保持原值；传入不同的 mainDeskName 时保持原值并在 warnings 中说明；修改 deskPrefix 后已有书桌名称不变，重跑 expand 不重复建桌，新编号使用新前缀，与其他编号的书桌重名时返回 dir_exists；新增组件后补充 copyIgnoredFiles 并重跑 expand，该组件的本地配置拷贝到已有书桌；
 入参白名单测试：syncFiles 或 copyIgnoredFiles 含 .. 或为绝对路径，deskPrefix、mainDeskName 或 cacheDirNames 含路径分隔符，或 branchName 以 - 开头时拒绝，registry 与各仓都不变；
 注册校验测试：经 symlink 用另一路径注册同一目录时更新原有的池，不新建第二个池；defaultRef 为 --remotes、origin/main、refs/tags/x 或不存在的 ref 时拒绝；deskPrefix 含空格，或 mainDeskName 以 . 开头、以 .lock 结尾时拒绝；syncFiles 含 backend/config/app.yml 这类子仓内路径，或父目录经 symlink 指向子仓时拒绝；以上拒绝都以带说明的错误返回，registry 不变；
 幂等扩容、补挂与本地配置拷贝测试：work2..work3 → 扩容 work4..work5 → 主目录新增第 4 个子仓后重跑 2..5 仅补挂新仓；全部子仓已挂载的 ready 书桌重跑时 state 保持 ready，state 为 removing 的书桌被跳过并说明原因；新增子仓探测不到主干时返回 needsDefaultRef 且不启动 job；copyIgnoredFiles 正确拷贝 .env.local 且不覆盖已有文件；目标书桌中未被 git check-ignore 判为忽略的路径跳过并告警；目标父目录是指向书桌外的 symlink 时拒绝拷贝；目标书桌目录已存在但不是插件创建的，扩容拒绝该书桌（dir_exists）并说明原因；
 部分书桌忙或被拒绝测试：expand 范围内一张书桌返回 dir_exists、另一张正在执行 fetch-all 时，前者的 step 为 failed，后者为 skipped，其余书桌照常建好；范围内的书桌全部属于同一个运行中的 expand job 时，重复调用返回同一 jobId，syncTemplates 或 forceOverwriteTemplates 不同时跳过这些书桌；模板差异与拆除后根目录的剩余内容写在不带 repo 的 step 中；
 模板防覆写测试：分身书桌修改过的 AGENTS.md 在非强制同步时触发差异警告；
 强制同步模板测试：带 forceOverwriteTemplates: true 时，改过的 AGENTS.md 先备份再覆盖，备份出现在 polydesk.pool.list 的 backups 中；备份失败时原文件不变；目标是 symlink 时不覆盖；
 〔延后〕多模型桥接测试：自动生成 CLAUDE.md / GEMINI.md / QWEN.md 指针，不覆盖用户手写文件；.env.polydesk 写入正确 POLYDESK_INDEX；
 中断续做测试：对 git worktree add 发送 SIGKILL 后，续做把残留目录移入 <rootDir>/.polydesk-quarantine/<desk>-<repo>-<timestamp>/，再执行 git worktree unlock、不带 --force 的 git worktree remove 与 git worktree add，书桌恢复 clean；续做完成前书桌 state 为 creating 且不注册 Workspace；
 目录丢失测试：拆除 work2 时 work3 被临时移走，移回后仍可用（拆除不执行 git worktree prune）；整桌删除与单仓删除后重跑扩容，旧 detached 提交可由 rescue ref 找回，主仓中没有重复登记；对目录丢失、含 interrupted_add 子仓或 state 为 removing 的书桌执行拆除都能完成，旧 detached 提交可由 rescue ref 找回，主仓中无残留登记；子仓目录仍在但登记已清除，或 .git 文件缺失时，续做与拆除返回 check_failed 且不做任何改动，移走残留目录后可以继续；
 进行中操作测试：工作区 clean 但残留 rebase、merge、cherry-pick、revert 或 bisect 时，复位与拆除返回 operation_in_progress，插件不执行任何 --abort；
 detached 提交测试：detached HEAD 上有提交时复位、拆除、新建分支，提交都能从 refs/polydesk/rescue/<desk>/<timestamp> 找到；HEAD 停在 origin/x 且远端删除 x 后复位，提交仍有 ref；rescue ref 写入失败时操作中止且不改动任何仓；
 冗余 rescue ref 测试：detached 提交推到远端 feat 后，插件启动与 polydesk.rescue.list 都不删除它的 rescue ref；远端删除 feat 并执行 fetch 后，提交仍有 rescue ref；提交被本地分支、tag 或 defaultRef 包含时自动删除；defaultRef 不存在时保留；归属标记不符或 Git 版本低于 2.38 时仍返回列表但不删除；
 可恢复提交处理测试：polydesk.rescue.resolve 传入 refs/heads/x、该仓列不出的 ref 或不符的 sha 时返回 check_failed，恢复为已有的分支名时返回 branch_exists，都不改动任何 ref；删除时只删除指定的 rescue ref；
 fetch 隔离测试：fetch.pruneTags=true，或 remote.origin.fetch 含 +refs/tags/*:refs/tags/* 或 +refs/heads/x:refs/heads/x 时，插件 fetch 后本地 tag、本地分支 x 的未推送提交与 rescue ref 都在；remote.origin.tagOpt 为 --tags 且本地与远端的同名 tag 不同时，fetch 仍成功且本地 tag 不变；主仓当前分支跟踪 fork 时，origin 的主干仍会更新；远端名含 / 时能正确匹配；defaultRef 对不上已配置的远端时返回 stale_base；defaultRef 为本地分支时不执行 fetch，也不返回 stale_base（含拆除预检）；
 自动 gc 测试：work8 有未建分支的 detached 提交，目录暂时移走，登记超过 3 个月，且主仓松散对象达到 gc 阈值时，插件 fetch 后登记与提交都在，目录移回后仍可用；主仓是部分克隆（--filter=blob:none）时，建桌、新建分支、复位与拆除其他书桌之后同样如此；
 自定义远端 ref 测试：remote.origin.fetch 另有 +refs/pull/*/head:refs/remotes/origin/pr/*（以及非通配、不带 + 的写法）时，插件 fetch 后 origin/pr/* 不变，origin 的主干仍会更新；来源在远端已删除、被强推，或远端另有同名分支 pr/1 时，fetch 仍成功；另有 +refs/*:refs/remotes/origin/* 时不执行 fetch，返回 stale_base；
 负向与简写 refspec 测试：用户另有 ^refs/heads/archive/* 时，远端删除 archive/x 后插件 fetch 仍保留 origin/archive/x；负向 refspec 含主干时不执行 fetch，返回 stale_base；默认 refspec 写成 main:refs/remotes/origin/main 时主干照常更新；
 主干失效测试：远端主干改名后，复位、新建分支与建桌在 fetch 之后返回 check_failed，不改动任何仓与书桌 state；重新注册并选择新主干后恢复正常；
 忽略文件测试：主干开始跟踪同名 .env.local 时复位失败且用户内容不变；拆除时与主书桌内容不同，以及只存在于该书桌（主书桌没有同路径文件）的忽略散文件都被列出，确认后备份到 $PASEO_HOME/plugin-data/paseo-polydesk/backups/ 再删除；备份失败时中止且不移除任何仓；名单外的忽略目录未逐个勾选时拒绝拆除；忽略目录中含嵌套 Git 仓时返回 nested_repo；书桌根目录中与主书桌同名文件内容相同的插件生成文件被删除，改过的文件与未知文件保留，目录非空时保留并列出剩余内容；
 检查失败测试：检查命令超时、输出超过 maxBuffer、存在 skip-worktree 条目、子仓 .git 文件缺失且上层是 Git 仓时，复位与拆除都返回 check_failed；设置了 status.showUntrackedFiles=no 且有未跟踪文件，或插件进程环境带 GIT_DIR 且书桌有未提交改动时，复位与拆除仍返回 dirty；
 submodule 测试：注册时对含已初始化 submodule 的子仓给出不支持拆除的提示；submodule 中有未推送分支时拆除返回 submodule 且分支仍在；
 submodule 隔离测试：用户设置 submodule.recurse=true 时，复位与新建分支都不移动 submodule 的 HEAD；插件 fetch 后 submodule 中的 tag 与远端 ref 不变；
 竞态测试：预检之后注入一次提交，带 confirmedHeads 的执行调用返回 head_changed，拆除时书桌 state 不变且未归档；在复位 job 的 fetch 期间注入提交、注入未提交改动，或远端已删除当前分支，fetch 之后的重新检查分别返回 head_changed、dirty 与 needsConfirm 中的 unpushed；各情况都不改动任何仓；
 安全复位与安全拆除测试：不带 confirmedHeads 的复位与拆除调用只返回预检结果，书桌没有任何待确认项时也不启动 job、不写 state、不归档；state 为 creating 或 removing 的书桌执行复位与新建分支返回 desk_not_ready；未提交拦 dirty；已提交未推送返回 needsConfirm 中的 unpushed，确认须绑定 { repo, headSha }；当前分支没有 upstream，或 upstream 已被删除（如 PR 合并后远端自动删除分支）时同样返回 unpushed，不得当作 ahead = 0，确认后可以复位；主书桌拦 main_desk；有 running 或待审批 Agent（含后台 Agent）时拦 active_agent；终端或服务查询报错返回 check_failed；拆除 desk-1 时不匹配也不归档 desk-10 的 Workspace；归档被拦截时书桌 state 恢复为归档前的值；拆除中途第 2 个仓被锁定时书桌 state 保持 removing，解锁后重跑能完成；拆除 work5 后主仓 git worktree list 中无残留登记；没有 paseoWorkspaceId 的 removing 书桌不会新建 Workspace，ready 书桌的 Workspace 被归档后恢复为同一 ID；书桌根目录登记了两个 Workspace 时，拆除把两个都归档；
 拆除中止恢复测试：分别以 ready、creating、removing 的书桌拆除，在归档之后因复查发现新提交、忽略文件备份失败或第 2 个仓的 rescue ref 写入失败而中止时，没有移除任何仓，state 恢复为归档前的值，书桌锁已释放；随后调用 polydesk.pool.register-workspaces，书桌 Workspace 与一并归档的子目录 Workspace 都恢复，且不新建 Workspace；原为 ready 的书桌可以复位，也可以重新拆除；第 1 个仓的 git worktree remove 执行后失败时，state 保持 removing；归档后重启 daemon 时 state 为 removing，Workspace 同样可以恢复；
 活动检测 symlink 测试：rootDir 经过 symlink 注册，而 Paseo 记录的 cwd 是真实路径时，仍能检出书桌内 running 的 Agent，复位与拆除都返回 active_agent；反过来 rootDir 是真实路径、cwd 经过 symlink 时结果相同；两种情况下 polydesk.pool.register-workspaces 都能复用已有的 Workspace，并发调用两次也不重复创建；记录的 cwd 是悬空 symlink 时返回 check_failed；其他项目的记录指向已删除的目录时不影响本书桌；
 新建分支测试：工作区不干净时拒绝（dirty）；任一勾选的仓已有同名本地分支时返回 branch_exists 且不改动任何仓；在 push.default=upstream 下新建的分支没有 upstream；第 2 个仓失败后重跑全部成功且第 1 个仓不变；
 新建分支重跑测试：第 1 个仓成功、第 2 个仓失败后，即使主干已前进或被改写，或用户已在第 1 个仓的新分支上提交，重跑仍全部成功且第 1 个仓不变；同名分支由其他书桌检出，或由用户自行创建而没有起点记录时返回 branch_exists；全部成功或复位成功后书桌记录中没有 startTask；改用其他分支名重跑成功后，旧分支仍在，再用旧分支名返回 branch_exists；
 job 与并发测试：同一书桌带 confirmedHeads 重复调用 polydesk.desk.reset 返回同一 jobId；polydesk.job.watch 的首个事件为完整快照；不存在的 jobId 推送 status: "lost"，已结束的 job 推送最终快照；10 张书桌同时触发 Fetch 时每个主仓只执行 1 次 fetch 且没有 ref lock 错误；
 书桌忙测试：fetch-all 运行时执行复位、新建分支或拆除，都返回 desk_busy 与该 job 的 activeJobId，拆除时书桌 state 不变且未归档；start-task 运行时以相同分支名与组件再次调用返回同一 jobId，分支名或组件不同时返回 desk_busy；拆除正在归档时再次调用拆除返回 desk_busy，polydesk.pool.register-workspaces 跳过该书桌，归档中止或途中抛错后书桌锁已释放，可以重新执行；收到 job 的结束快照后立即调用 polydesk.pool.register-workspaces，不会跳过该书桌；
 离线测试：复位、建桌、新建分支的 job 在 fetch 失败时返回 needsConfirm 中的 stale_base 与上次成功 fetch 的时间（返回的时间不是本次失败的时刻，没有可用记录时为未知），且不改动任何仓与书桌 state；带 confirmStaleBase: true 重试后使用本地已知主干；拆除前没有成功的 fetch 记录或最近一次 fetch 失败时，拆除预检返回 needsConfirm 中的 stale_base；
 归属与版本测试：<rootDir>/.polydesk-owner.json 属于其他 registryId 时注册与写操作返回 not_owner，手动接管后可继续；池中仍有分身书桌时，未带 confirmedDeskNames 的注销返回 needsConfirm 中的 desks_exist 且不改动任何内容，确认后注销只删除池记录与归属标记，书桌目录、worktree 登记与 rescue ref 不变；Git 版本低于 2.38 时写操作返回 git_too_old；
 归属标记缺失测试：删除 <rootDir>/.polydesk-owner.json 后，写操作（含 polydesk.desk.fetch-all、polydesk.pool.register-workspaces 与 polydesk.rescue.resolve）返回 not_owner 且不重建标记；重新注册或手动接管后可继续；
 registry 不可读测试：registry.json 不存在时视为空数据；内容不是合法 JSON、不符合 schema、schemaVersion 高于当前支持的版本或没有读取权限时，写操作返回 registry_error，原文件逐字节不变，插件启动时不清理备份与 rescue ref，polydesk.pool.list 与 polydesk.desk.status 返回含文件路径的 registryError；
 隔离区与备份清单测试：polydesk.pool.list 返回各池隔离区的残留目录，以及忽略文件备份与到期日（备份时间加 30 天）；注销书桌池后仍返回它留下的备份；
 〔延后〕提交与推送测试：在 push.default=upstream 下推送后远端 main 的 sha 不变；存在 unmerged 条目（冲突标记）、处于 detached HEAD、当前为默认主干分支、待提交路径属于 copyIgnoredFiles、嵌套 Git 仓产生不属于 submodule 的新增 160000 条目时各被拒绝；未跟踪的 .env 未经确认不会进入提交；3 个仓中 1 个推送被拒绝后再次批量执行只重试该仓；
 〔已去掉〕全局账本与身份牌测试，见第 9.20 节；
 〔延后〕主干已合并自动探测测试（含部分合并）：刚创建、尚无提交的分支返回 no_commits；3 个仓中仅 2 个为 merged 时判为部分合入 (2/3)；第 3 个也为 merged 后才判为全部合入；任一仓为 merged_likely、no_commits 或 unknown 时不判为全部合入；
 〔已实现〕分支占用检测测试：work2 检出 feat/a 后，polydesk.desk.list-branches 正确标记 feat/a 的 occupiedByDesk: "work2"；
 〔已实现〕知识适配器、拆除保管 .workflow 与经验回流的测试见第 8 节。
Step 3：实现 client/（React Native 跨平台 UI）
实现 client/screens/PolyDeskScreen.tsx（多仓系统注册、修改设置与注销、书桌池总览与健康状态、一键扩容与续做、安全拆除、可恢复提交、隔离区与忽略文件备份列表、job 进度；手机端在此页完成书桌状态查看、新建分支与安全复位；〔延后〕合并探测；〔延后〕预设组管理）。
实现 client/panels/PolyGitPanel.tsx（顶部当前书桌身份、多仓状态表、新建分支弹窗、安全复位弹窗 + 复位后提示并跳转书桌、由用户新建 Agent 会话；〔已实现〕使用情况与知识链接状态；〔已实现〕打开已有分支弹窗；〔延后〕逐仓 Diff 折叠、逐仓与一键批量 Commit/Push）。
job 进度用 useSubscription 订阅 polydesk.job.watch：订阅停在 error 或 closed 时必须改变 input（递增 attempt）重新订阅，断线提示按 useHosts() 判断；收到 status: "lost" 时以书桌持久状态为准重新读取。
写操作返回 desk_busy 时，界面显示占用书桌的 job（activeJobId），不得当作本次操作的进度或结果。expand 的快照含 skipped 的 step 时，逐张显示原因（书桌忙时含占用它的 jobId），不得只显示成功。
在 index.client.tsx 注册 addScreen、addSidebarHeaderItem、addWorkspacePanel；addHeaderButton 按纳管书桌的 workspaceId 逐个注册并随书桌增减维护，清理时调用其返回对象的 remove()（返回值不可直接调用）；并在返回函数中完整清理。
Step 4：编译校验、本地安装与真实端到端验收
bash
npm run typecheck
npm test
paseo plugin install /绝对路径/paseo-polydesk
paseo plugin ls
paseo plugin logs paseo-polydesk

(Paseo 0.22.4 默认 pluginsEnabled: false，须在 Paseo Settings → Plugins 打开 Enable plugins；每个 App（桌面、Web、手机）首次使用时须在 App 内单独允许插件客户端代码；修改代码后跑 paseo plugin reload paseo-polydesk 热重载。若用私有 daemon 测试，除 --home / PASEO_HOME 外还须把 HOME 与 XDG_CONFIG_HOME、XDG_DATA_HOME、XDG_STATE_HOME、XDG_CACHE_HOME 指向临时目录，并在该 home 中开启 pluginsEnabled。)

端到端验收通过标准：

 在 Paseo 打开 PolyDesk，注册你的真实多组件系统（含前后端+中间件），配置 copyIgnoredFiles，一键建出 work2、work3 后本地配置文件全部到位、Workspace 已注册，重跑不产生重复 Workspace；
 在批量建桌的 job 挂载子仓期间重启 daemon，重新打开 PolyDesk 后进度订阅收到 lost，正在挂载的书桌显示为残缺且未注册 Workspace，续做后恢复正常；
 〔已去掉〕在全局账本建任务并分配给书桌的验收，见第 9.20 节；
 〔已去掉〕按三栏回答下一步做什么的验收，见第 9.20 节；
 〔延后〕在模拟远端仅合并一个分支的第 1 个组件后探测 → 显示 部分合入 1/2；合并第 2 个组件后再探测 → 显示 全部已合入主干，并可以复位 work2；
 在 work2 验证未提交红字硬拦、未推送与 detached 提交列在确认清单中、有 running 或待审批 Agent 时拒绝、终端一行写明「请确认其中没有正在运行的程序」、安全复位后提示并跳转书桌由用户新建 Agent 会话；验证安全拆除 work3 后各子仓无残留 worktree 登记、忽略散文件已备份并显示到期日；
 在手机端 Paseo App 从侧栏打开 PolyDesk 页面，页面排版正常、无报错，断线重连后 job 进度恢复。手机原生 App 的最低版本待定：只用 390×844 浏览器窗口验证过 0.22.4 自带的 Web 界面，未实测原生 App。
8. 〔已实现〕第一批的补充
〔已实现〕本节放在文末，是为了不改变前文行号：测试用例与发布门槛按行号引用规格。以后的补充同样写在本节。
〔已实现〕8.1 新增 RPC（接第 5 节的表）
〔已去掉〕polydesk.board.complete-task，见第 9.20 节
〔已去掉〕polydesk.board.list-issues，见第 9.20 节
〔已去掉〕polydesk.board.import-issues，见第 9.20 节
〔已实现〕8.2 测试
〔已实现〕知识适配器测试：knowledgeEngine 为 none 时不启动任何 maestro 进程；连续两次 setupDesk，第二次不新增链接、已有的 state.json 与 project.md 不变，且不复制 repository.json 与 config.json；主书桌的链接含 spec、knowhow、domain，没有写权限；知识来源的链接不含 spec、没有写权限，来源目录逐字节不变；maestro 不存在、超时或返回非 0 时书桌仍进入 ready 并有警告；补链接后旧索引被清除，没有新增链接时不清除；
〔已实现〕拆除保管 .workflow 测试：拆除后 .workflow 完整出现在隔离区的 <desk>-.workflow-<timestamp>/.workflow，在该隔离目录中执行 maestro session list 能列出原有 Session；子仓 .workflow 被整个忽略，或只忽略了 sessions/ 时，被忽略的目录同样移入隔离区的对应位置并能列出原有 Session，被 Git 跟踪的文件不动，改名失败时不移除该仓且 state 保持 removing；书桌目录已删除，同一编号可以重新建桌；改名失败时保留原目录并列出；
〔已去掉〕issue 导入测试，见第 9.20 节；
〔已实现〕8.3 端到端验收
〔已实现〕知识共享：在 work1 新增一条经验后，work2 的 maestro search 立即能搜到；work2 用 --repo main 写回被拒绝；拆除 work3 后用同一编号重新建桌成功；
〔已实现〕8.4 经验回流（决策 43、47、49、50；没有注明「源码」「判断」的行为，都在 Maestro 0.5.91 与 Paseo 0.22.4 上实测，2026-12-25）
〔已实现〕流程：需求中 Agent 用 maestro knowledge stage 把经验暂存在本书桌 → 复位或拆除时插件自动收集到主书桌的待审区，也可手动收集 → 界面显示待审条数 → 用户点「审核知识」，由主书桌的 Agent 与知识库对比，列出新增、重复、冲突和建议 → 用户确认后由该 Agent 逐条入库，之后所有书桌都能搜到。插件只负责收集、计数与交接指令，不判断内容，也不入库。knowledgeEngine 不是 "maestro"、找不到 maestro，或主书桌没有 .workflow/ 时不可用，说明原因。
〔已实现〕收集来源：来源是直接含有 .workflow 目录（不是 symlink）的目录，命令在该目录中执行；没有 .workflow 的目录直接跳过，不启动进程。自动收集只读本次复位或拆除的书桌，即书桌根目录与每个子仓。手动收集读全部分身书桌（同样含子仓）、主书桌及其子仓、隔离区中含 .workflow 的残留目录，以及 knowledgeSources 的各目录（最后一项见决策 50）。
〔已实现〕读取：用 session list --json 列出 Session，再对每个 Session 执行 knowledge review <session> --json（不带 --refresh），不会写来源目录，任务没有结束时也能读到已暂存的经验。为减少命令数，只读取 sessions/<id>/ 或 sessions/<id>/runs/*/ 下有 knowledge-delta.json 的 Session；有 Session 而一个都找不到时改为逐个读取，以免 Maestro 改变目录结构后不报错地漏收（判断）。session list 会不报错地略过损坏或旧版的 Session，所以磁盘上有该文件而列表中没有的，也直接执行 knowledge review，读不出就算该来源读取失败；待审 Session 出现这种情况时，待审区算读取失败，不得显示为 0 条。除 rejected 外都收，包括已在书桌内入库的（promoted）：它们只进入了本书桌的知识库，旧目录的手动候选 281 条中有 179 条属于这种情况。rejected 表示已在书桌内按重复或冲突处理过，视为已有结论，不收集也不提示，属已知限制。两个例外：主书桌根目录只收 pending，并跳过待审 Session（其子仓照一般来源处理）；knowledgeSources 只收手动暂存（source_kind 为 manual）的 pending。命令失败、超时或输出不能解析时按读取失败处理，不得当作没有经验。
〔已实现〕待审区：主书桌中两个 ID 固定的 Maestro Session。每次收集在创建或写入待审 Session 之前，先在主书桌执行一次 workspace identity init（可重复执行）：缺少仓库标识时，暂存会丢掉经验的类型。Session 用 session open "<固定说明>" --id <id> --participant polydesk 创建（不带执行者会报错），参数相同时可重复执行。polydesk-inbox 放手动暂存的；polydesk-inbox-auto 放任务结束时自动暂存的决定与约束（source_kind 不是 manual），界面单独折叠，默认不整理。已结束的 Session 不能再暂存，此时改用加 -2、-3 等后缀的新 Session，读取时合并同类的全部。插件不结束待审 Session；代价是主书桌一直有未结束的 Session：在主书桌执行 /maestro -c 时需要选择，不带 --session 的暂存会报错并列出全部 Session；各书桌用自己的 .workflow，不受影响。
〔已实现〕去重与证据：键为目标、标题、分类、类型与正文的 sha256，与来自哪张书桌无关（候选 ID 含仓库 ID，不能用来跨书桌去重）。正文原样写入 <主书桌>/.workflow/polydesk-inbox/<键>.md，内容固定为正文原文，先写临时文件再改名；它同时作为 --content-file 与 --evidence（<相对路径>:1）。原因：证据必须是主书桌内真实存在的文件；证据改变后不能入库；同一内容换证据再暂存会报错。来源（书桌、子仓、Session、候选 ID、原状态与原 action）写进旁注 <键>.json，多个来源合并。重新暂存一律用 propose，分类、类型与关键词照原样带上，其余元数据不带。收集前先读一次待审区（任一待审 Session 读取失败时这次不收集，以免重复），以候选引用的证据路径判断键是否已有：自动暂存的两类都看；手动暂存的看手动一类，以及自动一类中已入库或在 dismissed.txt 中的，自动一类中还在待审的不算已有；已有的不再暂存，只核对证据文件（缺失或与正文不同时按正文重写，恢复后即可入库）并补旁注。证据文件已写而没有对应候选的，视为没有收集。所以重复收集，或多张书桌有同一条经验，都不增加条目；已入库与「不要」的也不会重新出现。
〔已实现〕「不要」与待审条数：用户说不要的，由 Agent 把候选 ID 逐行追加到 <主书桌>/.workflow/polydesk-inbox/dismissed.txt，插件据此从条数中扣除，整理指令也要求跳过；Maestro 只在按重复或冲突处理（--as duplicate、--as conflict，目标须在匹配结果中）时把候选变为 rejected，没有直接拒绝的命令，所以「不要」的原候选保留为 pending。待审条数为 status 是 pending 且不在 dismissed.txt 中的候选数，手动与自动分开计，手动一类中已有的键不再计入自动。只显示条数，不主动提醒。
〔已实现〕收集的执行：同一系统的收集在 inbox:<poolId> 队列中串行，队列内不取书桌锁。复位与拆除的 job（含继续拆除）在开头、fetch 与复查之前收集，因为复位会切换子仓，拆除会删除子仓目录；之后照常执行全部检查，收集不改变也不跳过任何安全检查。自动收集最多 60 秒（含排队），手动收集是独立的 job，不取书桌锁，最多 10 分钟；到时停止，剩余的可再次收集。自动收集的结果写成不带 repo 的 step：done 写明收集条数与待审条数，失败或没有收完为 skipped 并写明原因，不得为 failed，也不影响复位与拆除的结果；手动收集每个来源一条 step，读取失败的为 failed，其余来源照常收集。书桌中直接写入、没有经过暂存的条目不在候选中，不会收集；step 中另写明其近似条数（knowhow/ 第一层的 .md 文件数加 specs/*.md 中 <spec-entry 的个数，减去已入库的候选数，大于 0 才显示；主书桌根目录不计算，它的条目本来就在主书桌）。手动收集的 step 名称须能区分来源，隔离区与知识来源分别写为「隔离区 <目录名>」「知识来源 <名称>」，以免与同名书桌合并成一条。
〔已实现〕失败与重试：单个 Session 读取失败或单条暂存失败时警告并继续其余；来源目录从不修改，随时可以重新收集。拆除时先收集、后移动：书桌的 .workflow 按第 4.1 节移入隔离区；子仓中被忽略的 .workflow 会随 git worktree remove 一起删除，所以在移除该仓之前，把忽略目录清单中等于 .workflow 或在它之下的目录（如只忽略了 .workflow/sessions/；名称在 cacheDirNames 中的缓存除外）逐个改名移入 <rootDir>/.polydesk-quarantine/<desk>-<repo>-.workflow-<timestamp>/ 的对应位置，保留 .workflow 一层（仍须经 confirmedIgnoredDirs 勾选，界面写明移入隔离区而不是删除；其中的散文件按第 4.1 节备份），改名起视为已开始改动，改名失败则不移除该仓，step 为 failed，可以继续拆除；是 symlink 时不移动。只在 knowledgeEngine 为 "maestro" 时这样做，改名之前同样先停止该目录的搜索进程（失败只警告）。被 Git 跟踪的部分随仓库保留，不移动。没有收完的，之后可用手动收集从隔离区补收。
〔已实现〕「审核知识」：书桌池页与书桌面板都显示待审条数与「审核知识」，书桌池页另有「收集知识」。对话框显示指令全文与「包含自动暂存的 N 条」选项（默认不选）。能从现有 Agent 得到最近使用的 provider 与 model 时，显示它们并提供「新建 Agent 并开始」：客户端用 workspaces.ref(<主书桌 Workspace>).agents.create（config.provider 为 "<provider>/<model>"）创建并带上指令，再用 navigation.openAgent 跳转；权限模式用默认值，不沿用其他 Agent 的（判断）。得不到或创建失败时，用「复制指令」与「打开主工作区」。创建 Agent 只由用户点击触发，且在客户端执行，不在 job 中。
〔已实现〕整理指令必须写明：在主书桌执行；用 knowledge review <待审 Session> --refresh --json 读取候选，跳过已入库的与 dismissed.txt 中的，自动一类中证据路径与手动一类相同的也跳过，超过 30 条时分批；用 maestro search 与知识库对比，并在候选之间互相对比（Maestro 只与已入库的比）；先列出清单（新增、重复、冲突，每条附来源书桌、是否已在书桌内入库与建议），用户确认之前不入库；确认后逐条执行，每条之前重新 --refresh，再按用户的决定只用三种做法：不要的（含重复）把候选 ID 写进 dismissed.txt；入库的用 promote <待审 Session> --candidate <ID>，Maestro 要求先处理匹配时，改用 promote --resolve <ID>，与匹配到的知识并存的带 --as related --target <知识 ID>，没有匹配的带 --as unique；替换旧条目的，旧条目在匹配结果中时用 --as supersede --target <旧 ID>，不在时先用 --as unique 入库，再用 maestro spec supersede 或 maestro knowhow supersede <旧 ID> --by <新 ID> 标记。目标不在 --refresh 的匹配结果中时，--target 会被拒绝，候选仍为 pending；新规范（spec）与现有规范标题相同而正文不同时不能并存，只能选「不要」或「替换」，要在清单中说明。不使用 --all（近似重复常只标为 related，会被放行）、--as duplicate 与 --as conflict（两者都会把候选变为 rejected 而不入库，后者还把旧条目标为有争议）；每条处理后重新读回，用户同意入库或替换的，status 必须是 promoted，否则报告；替换后，knowhow 的旧条目仍能搜到，spec 的不再单独出现，但搜索可能列出它所在的规范文件，要告诉用户；不结束待审 Session；最后用 maestro search 核对并报告结果。
〔已实现〕第一批不处理：术语表（domain），knowledge stage 只支持 spec 与 knowhow，各书桌经链接能搜到主书桌与知识来源的术语表，新术语由用户在主书桌写入；直接写入书桌的条目，只提示条数；书桌中已入库的经验再入主书桌后，在该书桌会搜到两份。
〔已实现〕8.5 经验回流的 RPC（接第 5 节的表）
polydesk.knowledge.inbox	{ poolId, includeAuto?: boolean }	{ pending?: number, autoPending?: number, instruction?: string, mainWorkspaceId?, blockedReason?, detail?, warnings: string[] }	〔已实现〕同步：读取主书桌的待审条数，并返回整理指令（includeAuto 为 true 时包含自动暂存的）；只读，待审 Session 不存在时条数为 0，不创建；读取失败或不可用时省略条数与指令，detail 说明原因；要启动进程，所以不并入 polydesk.pool.list
polydesk.knowledge.collect	{ poolId }	{ jobId?, blockedReason?, detail?, warnings: string[] }	〔已实现〕job（kind 为 "collect"）：手动收集；同一系统已有运行中的手动收集时返回其 jobId；归属标记不符等写操作的限制同其他 RPC
〔已实现〕8.6 经验回流的测试
〔已实现〕经验回流测试：书桌根目录、子仓与隔离区中的 pending 与 promoted 候选都进入待审区，rejected 不进入，自动暂存的进入 polydesk-inbox-auto；收集前后来源目录逐字节不变；重复收集与两张书桌有同一条经验时条目不增加，旁注中有两个来源；已入库与写进 dismissed.txt 的不计入条数，也不会重新出现；待审 Session 结束后改用新后缀，条数合并计算；同一内容先自动、后手动暂存时出现在手动一类；证据文件已在而上次暂存失败的，再次收集能补上；命令输出不能解析时算读取失败，不当作 0 条；来源中有读不出的 Session 时不得报告全部收完，待审 Session 损坏时不返回条数；证据文件被改动或删除后，再次收集能恢复；整理指令写明第 8.4 节的全部要求；复位与拆除在 fetch、复查之前收集，maestro 不存在、超时或返回非 0 时复位与拆除仍成功，step 为 skipped；自动收集到时停止，再手动收集能补齐，含已拆除书桌的隔离区；knowledgeEngine 为 none 时不启动任何 maestro 进程；插件执行的命令中没有 promote；
〔已实现〕8.7 经验回流的端到端验收
〔已实现〕经验回流：在 work2 的根目录与一个子仓各暂存一条经验，复位 work2 后界面显示 2 条待审；手动再收集仍为 2 条；按整理指令把其中一条入库、另一条写进 dismissed.txt 后条数为 0，work3 的 maestro search 能搜到入库的那条；在 work3 暂存一条后拆除，条数为 1，.workflow 在隔离区中，再次手动收集条数不变；点「新建 Agent 并开始」后跳到主书桌的新 Agent，指令完整（1280×800 与 390×844 各一次）；
9. v1.3.0 的补充
9.1 界面用词对照（2026-12-26 起，依据 Paseo 自带的中文界面）：本文正文与代码注释沿用旧名，与代码中的 desk、pool、trunk 等名称对应；界面、报错、OVERVIEW.md 与 doc/sop.md 一律用新名，新增文案也用新名。本文用「」引用的界面文字已改为新名。PolyDesk 这个名称、work1 这类目录名与已有的文件名不变。

| 本文与代码中的旧名 | 界面用词 |
|---|---|
| 书桌、主书桌、分身书桌 | 工作区、主工作区、其他工作区 |
| 书桌池、多仓系统、系统 | 多仓项目（简称项目） |
| 总目录、主目录名 | 项目根目录、主工作区目录名 |
| 子仓、组件、主仓 | 仓库 |
| 主干 | 基准分支 |
| 没有推送的提交、没有 upstream、detached | 未推送、无上游分支、无分支 |
| 注册、注销书桌池 | 添加项目、移除项目 |
| 注册 Workspace | 添加到 Paseo |
| 扩容、建桌 | 新建工作区 |
| 残缺与续做，目录丢失与重建 | 不完整与补全，目录缺失与重新创建 |
| 安全复位、安全拆除、继续拆除 | 重置、删除、继续删除 |
| 认领、开工、新建分支（指这个操作时） | 新建分支 |
| 任务账本、遗留 TODO、标 Done 并复位 | 〔已去掉〕，见第 9.20 节 |
| 全局 Fetch | 获取远端更新 |
| 经验，收集、整理经验 | 知识，收集、审核知识 |
| 根目录模板、本地忽略配置、归属标记 | 根目录文件、本地配置文件、归属文件 |
| 重新发现子仓、强制同步模板 | 重新扫描仓库、用主工作区的文件覆盖 |
| 隔离区、忽略文件备份、可恢复提交 | 待清理目录、文件备份、可恢复的提交 |

9.2 新增的 RPC（列与第 5 节的表相同）
polydesk.pool.git-status	{}	{ pools: Array<{ poolId, desks: Array<{ name, repos: RepoGitStatus[] }> }> }（元素同 polydesk.desk.status）	同步（总预算不超过 20s）：一次读取全部书桌池中健康状态正常的书桌的 Git 状态，最多 5 个并发 git 子进程，不执行 fetch；界面在 polydesk.pool.list 返回之后调用；忙、残缺、目录丢失与拆除未完成的书桌不列出；超时或读取失败的仓 check 为 failed；registry.json 不可读时 pools 为空

9.3 复位、拆除与注销对话框的清单（只涉及显示，第 4.1 节的拦截与确认规则不变）
heads 的元素新增 unpushedCommits?（含义同 polydesk.desk.status）与 upstream?（"tracking" | "none" | "gone"，detached 时省略）。unpushed 只看 upstream，所以提交都已在别的远端分支中时也为 true：此时 unpushedCommits 为 0，该仓仍须确认，但不列为「未推送的提交」，只在清单之下写明原因。unpushedCommits 缺省时按有未推送的提交显示，不写数量；
找不回来的内容放在最上面的红框中：拆除时是名单外的忽略目录，逐个勾选；注销时是对分身书桌的管理与项目设置，其中的书桌与 confirmedDeskNames 相同。会移入隔离区的忽略目录同样要勾选，但单独一框。其余内容合成一张清单，左边写内容，右边写去向，拆除时按后果从重到轻排列；
拆除没有查全，所以没有要勾选的目录时只写「没有检查到」，不断言没有：目录不在或挂载中断的子仓不在 heads 中，逐个列为「未检查」；只留在书桌 reflog 中的提交在清单之下说明；
提交按钮不可用时，旁边写明还要勾选哪些目录；

9.4 对话框的共用规则（只涉及显示，拦截、确认与执行规则不变）
底栏：按钮在对话框底部，主要操作在最右，「关闭」在左；不能提交时在左边写明还差什么（「还需填写：新分支名」「还需勾选：仓库」），内容不合法时写出原因。Web 端底栏固定在底部，手机 App 中位于内容末尾；
关闭前的确认：填写或选择过、与打开时不同、且还没有成功提交的，用关闭按钮、×、Esc、点遮罩或下拉关闭时，底栏先换成「放弃并关闭」与「继续填写」。正在提交（之后没有完成的见第 9.7 节）、job 正在执行与已提交成功的直接关闭；只有勾选确认的对话框（拆除、注销、重置、补全、审核知识）不拦；
单选用卡片，方向键移动并选中，空格选中，Tab 只停在选中的一项；
「补全」与「重新创建」逐仓写明去向，内容在打开时固定。polydesk.pool.list 的书桌在 health 为 incomplete 或 dir_missing 时新增 repoStates?: Array<{ repo, state, message? }>：state 为 ready、missing（既无登记也无目录）、lost（有登记而目录不在）、interrupted（挂载中断）、unsupported（不自动处理的其余组合）或 check_failed，后两种带 message。有一个子仓为后两种时，expand 不改动该书桌的任何子仓，界面在提交前写明。

9.5 键盘、焦点、标题、播报与错误信息（只涉及显示，拦截、确认与执行规则不变）
键盘：能点的都能用 Tab 移到，回车与空格的作用和点击相同。单选只停在选中的一项，方向键移动并选中。「⋯」菜单打开后焦点在第一项，上下键、Home、End 移动，Esc 或 Tab 关闭并回到「⋯」；用键盘移到的一项有蓝色内框，因为宿主的焦点环不包括菜单项。展开与收起的按钮写明当前状态；
焦点：对话框关闭后回到打开它的按钮，从菜单打开的回到「⋯」；该按钮已不在时，放到所在项目的名称上，整个项目都不在时放到页面上的第一个标题。对话框内的按钮随阶段消失时，放到底栏的第一个按钮。正在执行的按钮不真正禁用，只是点击不起作用。获得焦点时不滚动外层；
标题：项目名称是 1 级（工作区面板中是工作区名称），页内分组是 2 级，工作区名称与可恢复的提交是 3 级，不跳级；工具栏左侧的「工作区」只是文字，不设级别；
播报：读屏念出 job 的开始、结果、需要确认与重新连接，以及等待状态、底栏提示与「已复制」「设置已保存」等结果。job 只在状态变化时念一次并带上对象，不逐步骤念，结束时念标题与失败原因（第 9.8 节）；页面与对话框同时显示的只念一遍；自动重新读取不念。红色提示框自己会念，不再重复；
错误信息：插件自己的中文说明原样显示，不带宿主加上的 requestType、code 等；Paseo 的连接断开、超时、插件没有运行等英文错误换成中文并写明下一步；认不出的保留原文，前面写明是未识别的错误。重置或删除因未提交的改动、进行中的操作或运行中的 Agent 被拦下时，底栏提供「打开工作区」；从工作区的面板中打开重置时用户已经在这里，不提供。

9.6 进度卡片、突出的按钮、焦点与颜色（只涉及显示，拦截、确认与执行规则不变）
进度卡片：执行中与没有顺利完成的各占一张；全部成功且没有需要留意的内容的合成一张，每项收成一行，可以「全部清除」，不自动消失；标题与明细的写法见第 9.8 节。「获取远端更新」的进度在详情开着时只显示在详情里，收起后显示在页面顶部，收尾都由页面执行一次。标题用发起它的操作（「补全」「重新创建」「新建分支」），job 的 kind 不变；
工作区面板最多突出一个按钮：工作区空闲时是「新建分支」（第 9.9 节），其余情况都不突出，包括正在查看别的分支（第 9.19 节）。重置的提交按钮固定为「确认重置」；
焦点：在宽屏 Web 端，「新建分支」、添加项目与新建工作区的对话框打开时，焦点在第一个输入框；手机宽度不这样做，以免弹出键盘；
颜色：只用 client/theme.ts 中的 CIS 颜色。输入框、勾选框、单选与圆点对比度不低于 3:1；橙色与绿色的图标、圆点在浅色主题中达不到，旁边必须有文字说明同一件事。

9.7 关闭之后才知道没有完成的提交（只涉及显示，拦截、确认与执行规则不变）
提示：对话框在提交途中关闭、之后没有完成的，在页面顶部（进度卡片的位置）出现红色提示，从工作区面板打开的显示在面板最上面；每次提交占一条，不自动消失，也不自动弹出对话框。成功的与返回 jobId 的没有提示，收尾与没有关闭时相同；打开对话框时的自动检查与只读取内容的请求不算提交。没有完成之后不到 1 秒就关闭的，照途中关闭处理：手机上点遮罩或下拉时面板先收起，之后才算关闭，用户没有看到原因；
文字：「<操作名称>没有完成：<原因>」是插件返回了原因，或请求没有送到插件；「没有收到结果」是断线、超时、插件在执行途中停止或返回的内容读不懂，可能已经执行；「还需要处理」是还要用户决定或查看的：选择基准分支、内容已变化要重新确认、可以手动接管、已保存但有提醒。操作名称与界面上的相同，对象写在括号里；逐仓的原因每仓一行，读屏念出全部文字，只念一次；
按钮：填写或选择过内容的是「继续填写」，其余是「重新打开」，都回到原来的对话框，内容、勾选与原因都在，可以接着提交。例外：补全与重新创建的清单按当前情况重新列出；「关闭」不再保留这些内容。项目或工作区在途中已不在的，提示与内容仍保留；
没有对话框的操作：「获取远端更新」「收集知识」与可恢复的提交的「恢复为分支」「删除」，途中收起或取消之后没有完成的，同样在页面顶部提示。后两项可以回到原来的位置，分支名还在；
整个页面都已离开时，改用 Paseo 的 toast 写出原因，填写的内容不再保留。「审核知识」一直用 toast；
焦点：提交途中关闭时就回到打开对话框的按钮，从提示中重新打开后再关闭也回到这个按钮，它已不在时按第 9.5 节处理。

9.8 进度的标题与明细（只涉及显示，拦截、确认与执行规则不变）
标题：写明完成数、总数与失败数（「新建工作区：31 / 60 完成，1 个失败」），有跳过的再写「2 个已跳过」，没有失败与跳过的不写。只有一个工作区的操作写明工作区，按仓库计数（「重置 work4：1 / 3 个仓库完成」）；没有仓库失败而操作仍没有完成的，在数量之前写「未完成」。总数从 job 的步骤得到，只是说明的（step 的 isNote）不计入：例如收集知识的汇总，写在主工作区上；
明细：按结果分行，顺序是失败、已跳过、需留意、进行中、结果未知、完成、等待，没有的不显示。同一种结果的工作区合成一行，连续三个以上的编号写成范围（「work2～work16、work18」）；只有一个工作区的逐仓写。失败用红底、已跳过与需留意用橙底，都写出原因；进行中写出还没有完成的仓库。「需留意」是已经完成、但有内容没有处理的，例如根目录文件与主工作区不同而没有覆盖，计入完成数；
说明：文字相同的合成一条，注明是哪些工作区。只有「已创建」「已更新」这类与结果相同的不显示，其余的一条都不省略；
收起：页面顶部的每一张在任何状态都有「收起」「展开」，收起后只剩标题。进行中的收起之后仍会收尾，之后失败时标题、图标与失败数照样变化，也照样念，不自动展开。全部成功的自动收起，一次新建多个的写出编号范围。结束之后添加到 Paseo 失败的不自动收起，用户自己收起的在标题之后写明。对话框、详情与工作区面板中的进度排列相同，没有「收起」；
丢失：插件重启后读不到进度时，沿用界面上最后一次收到的内容，标题写「新建工作区的进度已丢失，此前 31 / 60 完成，1 个失败」，没有结束的列为「结果未知」，已经结束的结果不变。没有收到过内容的只写「进度已丢失」，以工作区的当前状态为准；
播报：进行中只念操作与对象，进度变化时不念；结束时念标题与失败原因，超过三条的念前三条与剩余条数。

9.9 新建分支的名称、成功之后与分支名（只涉及显示，拦截、确认与执行规则不变）
名称：在工作区中为所选仓库新建同名分支，这个操作在界面上只叫「新建分支」，不论从 PolyDesk 页还是工作区面板打开；按钮、标题（「新建分支：work3」）、提交按钮、进度、播报与「工作区正在执行「新建分支」」都用它。对话框的第一行说明从各仓库基准分支的最新提交开始。RPC 名称（polydesk.desk.start-task）与 job 的 kind 不变；
入口：在 PolyDesk 页的工作区上与工作区面板中。工作区面板的「新建分支」与「重置」并排，工作区空闲时突出；
成功之后：表单不能再改，也不能再提交，提交按钮换成「打开工作区」，点击后关闭对话框并打开该工作区；从工作区面板打开的只有「关闭」，因为用户已经在这里（与第 9.5 节的重置相同）。没有成功的（含只完成一部分仓库）仍可以修改并重试。执行中与成功后显示的是实际提交的内容，用本地的基准分支重试时沿用上一次提交的，没有成功时恢复之后改过的；
分支名：填写时就检查，规则与 polydesk.desk.start-task、polydesk.rescue.resolve 的检查相同，两者仍会再查；界面不得拒绝它们接受的名称。不合法时在输入框下面用红字写出是哪里不合法（「分支名不能包含空格」），代替原来的说明，对话框的底栏写同一句，提交按钮不可用，改对后立即消失。只是还没有写完的（「feat/」）不出现红字，只写在底栏。前后的空格自动去掉，不算不合法。「恢复为分支」的「新分支名」相同，它没有底栏，都写在输入框下面。读屏在停止输入之后念一次，原因不变时不再念。

9.10 看得清、听得到（只涉及显示，拦截、确认与执行规则不变）
提示：「收集知识」没有开始的原因在按钮下面单独占一行，按窗口宽度换行，没有空格的长路径也换行，按钮不移动；再次点击后消失。已经离开的仍按第 9.7 节在页面顶部提示，同一次不重复显示；
执行中的按钮：不再整个变淡，改为淡色底、正文颜色的字与转圈，没有边框与阴影；不可用的仍是变淡，没有转圈。执行中的文字与转圈，在 Paseo 自带的各种主题、各层底色上，对比度都不低于 4.5:1，只有图标的按钮不低于 3:1。文字不用蓝字与红字，它们在部分深色主题的卡片上达不到；
读屏能知道按钮正在执行（Web 端用 aria-busy），结束后去掉这个属性；
输入框：读屏移到输入框时，先念名称，再念下面的说明。填错的标为出错（aria-invalid），并念出原因，原因写在输入框下面、对话框底栏或提交后的红色提示中都一样，改过之后不再标。只在能确定是哪一项时才标：分支名不合法或已有同名分支、编号填错、项目设置中原因以那一项的名称开头的。「主工作区不存在」可能是根目录填错，也可能是目录名填错，工作区忙与检查失败改了输入框也没有用，都不标；还没有填写的编号不算填错。占位的示例文字不算说明；
状态表：读屏按表格念，名称是「work3 的仓库状态」，每行以仓库名开头。宽度放不下全部列、没有列名一行时，每格仍念得出是分支、未提交、未推送还是远端；没有读到状态的仓库念出原因。进度的明细没有列名，是列表，每种结果一条；
减少动态效果：系统设置了减少动态效果时，插件的全部转圈停住，只显示一段静止的圆弧，旁边的文字与读屏照常说明正在进行；中途修改系统设置立即生效。手机 App 中的转圈是系统自己的控件，由系统决定。Paseo 侧栏的转圈不属于插件。

9.11 新建分支时检查远端的同名分支
检查：job 取得远端更新之后的复查中，除本地分支外，还在每个仓库的基准分支所属的远端里查同名或互为上下级的分支（<remote>/HEAD 不算），有就返回 branch_exists，全部仓库不变，逐仓写明「远端已有分支 origin/feat/x，与 feat/x 同名或互为上下级，请换一个分支名」。不拦的话，要到推送时才被远端拒绝；
不检查的：同步预检（那时本机的远端记录可能过时，远端已删除的分支会被误拦）；重跑时已经在这个分支上的仓库；defaultRef 是本地分支的仓库；「恢复为分支」。用本地的基准分支重试时，按本机已有的远端记录检查；基准分支对不上唯一的远端时不拦，因为获取更新已经因此失败，用户确认过继续；
提示：因同名分支没有成功时，对话框写「请换一个分支名，然后重试」，不再写可以使用同一分支名重试，输入框标为出错（第 9.10 节）。

9.12 重置后把侧栏名称改回工作区名称
选项：重置检查通过后，用户在 Paseo 侧栏改过该工作区的名称时，在说明之下显示「把侧栏名称改回 work2」，默认勾选，右边是现在的侧栏名称。没有改过（Paseo 的 title 为空或就是 work2），或工作区不在 Paseo 中时不显示；
执行：由界面在 job 成功之后调用 Paseo 的 setTitle(工作区名称)，每个 job 只执行一次，job 与 RPC 都不变，对话框关闭后也会执行；使用本地的基准分支重试的沿用原来的选择。job 没有成功或进度丢失时不改。传工作区名称而不是 null：项目目录在某个 Git 仓库之内时，null 会让侧栏显示分支名；
失败：重置仍显示为成功，另写「侧栏名称没有改回 work2：<原因>。可以在侧栏右键改名」，显示在对话框、工作区面板与页面顶部的进度卡中，进度卡不自动收起，收起后在标题之后写明。job 结束之前离开了整个 PolyDesk 页或面板时不会执行（与添加到 Paseo 相同）。

9.13 在工作区列表中显示侧栏名称
显示：工作区在 Paseo 侧栏的名称与 workN 不同时，写在 workN 下面一行，灰字，一行放不下就截断；用户在侧栏改名后立即更新。相同，或工作区不在 Paseo 中时不显示。使用中、需要处理与空闲的都一样，主工作区也一样；
名称：用 Paseo 给出的 name，即侧栏显示的：用户改过的名称，没有改过时是目录名；项目目录在某个 Git 仓库之内时是分支名，所以没有改过也会显示。界面直接读取，RPC 不变；
读屏：打开工作区的链接念作「打开 work2，侧栏名称 work2 按城市筛选」，下面的一行不再单独念。

9.14 重复添加同一目录
提示：添加的目录已经是 PolyDesk 的项目时，成功后写「项目已存在，已更新设置」，不再写「项目已添加」；对话框中、关闭后的播报与页面顶部的提示相同。填写的内容照常更新到原来的项目，留空的保持不变，规则没有改；
接口：polydesk.pool.register 的输出增加可选的 existed，更新已有的项目时为 true，首次添加时省略。

9.15 选择基准分支时的顺序
顺序：添加项目与项目设置中，每个仓库可选的基准分支把当前值（已保存的，新仓库是检测到的）排在最前，其次是各远端的 dev、main、master，其余顺序不变；有多个远端时，各远端的 dev 都在 main 之前。本地分支与 feature/dev 这样的分支不提前。点选其他项时列表不重新排列；
限制：界面不知道远端的名称，名称本身含 / 的远端，它的 dev、main、master 不提前。

9.16 本地配置文件未复制时写明做法
提示：文件在新工作区中没有被 Git 忽略而未复制时，除原因外再写「请在这个工作区该仓库的 .gitignore 或主工作区该仓库的 .git/info/exclude 中加入它，再对该编号执行一次「新建工作区」」。检查与复制的规则不变：检查的是新工作区，所以只改主工作区的 .gitignore、没有合入新工作区时仍不会复制；.git/info/exclude 由全部工作区共用，也不会被提交。

9.17 落后基准分支的提交数
取值：RepoGitStatus 新增可选的 behindBase，总是相对该仓的 defaultRef，不论有没有上游；defaultRef 不能解析时省略；有上游而没有读到时也省略，不影响 check，没有上游时它就是 behind，读不到仍算检查失败。原有的 behind 不变：有上游时相对上游，没有时相对 defaultRef；
主页面：使用中的一行写「落后 dev 最多 N 个提交」，N 是各仓的最大值，全部为 0 时不写；各仓的基准分支名称不同时写「落后基准分支」；
详情：状态表新增「落后 dev」一列，未知时写「未知」；「远端」一列只说明与上游的比较，没有分支时写「无」。放不下六列时，各格写明列名；
限制：不执行 fetch，以上次获取的远端更新为准。

9.18 自动更新代码索引
条件：书桌池的知识引擎为 Maestro，且书桌根目录有 .workflow 目录。新建与补全（只对补上了子仓或新链接了知识的书桌）、新建分支、打开已有分支、重置成功后，在后台执行 maestro kg sync。是否执行以排队时的项目设置为准，操作期间改过知识引擎或移除项目的，按改后的处理；
执行：kind 为 "index" 的 job，不占书桌锁，期间可以新建分支、重置与拆除。全部书桌池同时只执行 1 个，同一书桌在排队时再次请求不重复排队，正在执行时再排一次。单次限时 10 分钟，不占用其他 maestro 命令的名额。实测每次约 30～40 秒（没有改动时约 40 秒），内存最多约 900 MB；
目录：以书桌根目录为项目根目录执行，外层是 Git 仓库时也不会写到外层；
收尾：失败或被终止时，只删除本次留下、且其中的进程已经不在的锁文件。执行前没有 .maestroignore 的，删除 Maestro 新生成的默认文件，内容不同时保留并说明，否则拆除后同一编号不能再用；
切换代码：新建分支、打开已有分支与重置在逐仓切换之前，先停止该书桌的索引并等它结束，步骤写明「工作区要切换代码，已停止，切换后重新建立」；切换成功或失败之后都重新排队，没有要切换的仓时不影响索引。拆除：先停止该书桌的索引并等它结束，再开始拆除，索引的步骤写明「工作区正在删除，已停止」。自己执行 maestro kg sync 留下的默认 .maestroignore 一并删除，内容不同的保留并列出。注销书桌池、改为不使用 Maestro、插件停用或重新加载时同样停止，不会自动继续；
失败：期间有文件被删除或改名而失败的，自动重试一次。只写在自己的 job 中，不影响发起它的操作。polydesk.pool.list 的书桌池新增可选的 failedIndexJobId，页面重新打开后仍能看到；用户关闭进度卡时调用 polydesk.job.dismiss（输入 { jobIds }，输出 {}，只改内存中的记录），之后不再返回，刷新页面也不再出现。没有 maestro 时，新建书桌的知识链接已经写明原因，不再执行索引。

9.19 打开已有分支
RPC：polydesk.desk.list-branches 输入 { workspaceDir }，输出 { blockedReason?, lastFetchAt?, repos: Array<{ repo, checkMessage?, remote?, branches: Array<{ name, committedAt, occupiedByDesk?, occupiedPath? }> }> }，同步，不执行 fetch。polydesk.desk.open-branch 输入 { workspaceDir, branchName, purpose: "develop" | "view", expectedRepos?, confirmStaleBase? }，省略 expectedRepos 时只做预检并返回逐仓的处理方式，带上时执行同步预检 + job；
拒绝：主书桌、书桌 state 不是 ready、工作区不干净、有进行中的操作、检查失败，规则同新建分支；没有仓库有该分支（branch_missing）；继续开发而分支已在其他目录检出，包括正在 rebase 或 bisect 的（branch_occupied）；本地已有互为上下级的分支（branch_exists）；单分支克隆的仓不能建立跟踪远端的分支（check_failed，写明要执行的 git remote set-branches，或改用只看不改）。任一仓被拒绝时，不改动任何仓；
执行：每主仓 fetch 一次，失败时的确认同新建分支 → 重新检查，有该分支的仓库与 expectedRepos 不同时返回 branch_changed，不改动任何仓 → 每仓写 rescue ref → 逐仓切换。没有该分支的仓 detach 到基准分支最新。不使用 --force 与 --ignore-other-worktrees，保留 --no-overwrite-ignore；
继续开发：本地没有时建立跟踪远端的分支；本地落后时先快进再切换；两边都有新提交时切到本地的，不合并并写明；已在该分支上的不改动；
只看不改：detach 在远端分支的提交上，远端没有时用本地的。书桌记录新增 viewing（分支名），在切换之前写入，新建分支、继续开发与重置成功后清除，全部子仓重新创建时也清除；新建分支或继续开发只切换了一部分仓就失败时，已有仓在该分支上的同样清除，只切到基准分支最新的不清除，否则会被当作空闲；有 viewing 的书桌列在「使用中」，写「正在查看 <分支>」，不算空闲，工作区面板不突出任何按钮；
中断：被忽略的文件与目标分支冲突时，git 拒绝覆盖，此时可能只切换了一部分仓，结果列出已切换与未切换的仓。处理后可以再次打开，已完成的仓不再改动；
界面：入口在书桌的「⋯」与「多仓 Git」面板。分支按最近提交排序，最多列 8 个，其余用名称筛选；不能选的分支写明在哪里打开；「各仓库」逐仓写明会怎样处理。

9.20 去掉任务功能（2026-12-28）
原因：真实项目的 11 个工作区从未建过任务，任务文件却在每个工作区中写着「进行中：（无）」，会误导 Agent，让它以为没有进行中的工作。用户决定全部去掉；
去掉的内容：任务页与全部任务操作，新建分支、打开已有分支、重置与拆除中的任务部分，从 Maestro 导入待办，三栏汇报协议，POLYDESK_BOARD.md 与 .polydesk-slot.json 的生成。5 个 RPC 一并删除：polydesk.board 下的 upsert-task、delete-task、complete-task、list-issues、import-issues；其余 RPC 中的 taskId、createTaskTitle、confirmedTaskId、completeTask、currentTask、currentTaskId、tasks 与 needsConfirm 的 current_task 同时删除。maestro 命令白名单去掉 issue list；
界面：「开始任务」改叫「新建分支」（第 9.9 节）；PolyDesk 页不再分「工作区」与「任务」两页；「空闲」的条件去掉「没有任务」，其余不变；重置的提交按钮固定为「确认重置」，没有可填写的内容，关闭时不再要求确认；
旧的任务记录：registry.json 中已有的 tasks 不迁移、不清理、不显示，作为未知字段原样读写，内容残缺或状态不认识的也不影响读取；schemaVersion 仍为 1。tasks 这个键不得重新使用，否则会读到旧内容。注销书桌池时随该池的记录一起删除；
旧文件的清理：插件启动时处理每个池中 state 不是 removing 的书桌，先核对归属标记（同其他写操作）。POLYDESK_BOARD.md 与 .polydesk-slot.json 是普通文件、内容哈希与文件内写明的一致、且属于本池的，删除；其余一律不动。同名的 .polydesk.tmp 只在是普通文件时删除。书桌目录必须是真实目录，主书桌可以是 symlink。一处失败不影响其他文件与书桌，写入日志，下次启动再试。拆除书桌时按同一规则清理；
旧文件的列出：polydesk.pool.list 每个书桌池的 keptTaskFiles 是会一直保留的文件的绝对路径，没有时省略，取代原来的 editedCopies：手改过的、不属于本池的、不是普通文件的，以及另存的 POLYDESK_BOARD.edited-<时间>.md 与 .polydesk-slot.edited-<时间>.json。没有改过、只是还没有清理的不列，否则启动时会闪一下；读不到时写日志并当作没有。界面写「旧版的任务文件没有自动删除」，说明原因并逐个列出路径，用户删除后不再提示；
根目录文件：syncFiles 仍不接受 POLYDESK_BOARD.md 与 .polydesk-slot.json，说明改为「该文件名属于旧版 PolyDesk 的任务文件，不能填写在此处」；
Agent 规则：只在表单中的知识引擎为 Maestro 时显示，由用户加入主书桌的 AGENTS.md，并把该文件保留在 syncFiles 中。原文为「值得复用的知识用 `maestro knowledge stage` 暂存在当前工作区，不要用 `maestro knowhow add` 或 `maestro spec add` 直接写入，也不要自行写到主工作区；每条都用 `--evidence` 写明依据（如 `文件:行号`），不写会报错；在主工作区暂存时，还要用 `--session` 写明自己的 Session。暂存的知识在重置或删除工作区时由 PolyDesk 收集。」以前加过读取 .polydesk-slot.json 那一行的，提示用户删掉；
重复请求的判断：判断是否为同一操作时，复位不再比较参数，新建分支只比较分支名与仓库（不计顺序），打开已有分支比较分支名、用途与仓库；
没有改动的内容：复位与拆除的检查、顺序与其余确认项，rescue ref、书桌锁与最后一次检查；RPC 名 polydesk.desk.start-task、job 的 kind "start-task"，以及书桌记录中的 startTask 与 viewing。这些是内部名称，startTask 已写进用户的数据文件，所以不改名；
测试：旧 tasks 在修改设置、新建分支、打开已有分支、复位与拆除之后逐字段不变；没有改过的旧文件被清理，手改过的、不属于本池的、不是普通文件的与另存的副本保留并列出；上述操作之后不再生成任务文件。
