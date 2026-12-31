import type { PluginCleanup, PluginText } from "@getpaseo/plugin";
import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { listPoolsRpc } from "../shared/rpc";

const READ_INTERVAL_MS = 60_000;

let refresh: (() => void) | null = null;

const warn = (error: unknown): void => console.warn("[polydesk] 更新工作区顶部按钮失败", error);

/** 应当显示按钮的 Workspace；数据文件不可读时为 null。 */
async function readWorkspaceIds(client: PluginClientContext): Promise<Set<string> | null> {
  const { pools, registryError } = await client.rpc(listPoolsRpc, {});
  if (registryError) return null;
  // 经 symlink 指向同一目录的书桌会登记同一个 Workspace，重复注册按钮会抛错
  return new Set(
    pools.flatMap(({ desks }) => desks).flatMap(({ state, paseoWorkspaceId }) => (state !== "creating" && paseoWorkspaceId ? [paseoWorkspaceId] : [])),
  );
}

function addButton(client: PluginClientContext, workspaceId: string): PluginButtonRegistration<PluginText> {
  return client.addHeaderButton({
    id: "polydesk-desk",
    workspaceId,
    button: {
      title: "PolyDesk",
      icon: "GitBranch",
      behavior: {
        kind: "action",
        onPress() {
          try {
            client.workspaceLayout(workspaceId).open({ panelId: "polydesk-git" });
          } catch (error) {
            // 如该 App 不认识这个 Workspace
            console.warn("[polydesk] 无法打开多仓 Git 面板，改为打开 PolyDesk 页面", error);
            client.openScreen({ screenId: "polydesk" });
          }
        },
      },
    },
  });
}

/** 书桌 Workspace 顶部的快捷按钮：按 workspaceId 逐个注册，随书桌增减。 */
export function startHeaderButtons(client: PluginClientContext): PluginCleanup {
  const buttons = new Map<string, PluginButtonRegistration<PluginText>>();
  let stopped = false;
  let reading = false;
  let readAgain = false; // 读取期间又有请求
  let cooldown: ReturnType<typeof setTimeout> | undefined; // 有值时，Workspace 事件等到它结束再读取
  let eventPending = false;

  function show(workspaceIds: ReadonlySet<string>): void {
    for (const [workspaceId, button] of buttons) {
      if (workspaceIds.has(workspaceId)) continue;
      button.remove();
      buttons.delete(workspaceId);
    }
    for (const workspaceId of workspaceIds) {
      if (!buttons.has(workspaceId)) buttons.set(workspaceId, addButton(client, workspaceId));
    }
  }

  function startCooldown(): void {
    clearTimeout(cooldown);
    eventPending = false; // 即将开始的读取已包含此前的变化
    cooldown = setTimeout(() => {
      cooldown = undefined;
      if (eventPending) read();
    }, READ_INTERVAL_MS);
  }

  async function readUntilSettled(): Promise<void> {
    reading = true;
    do {
      readAgain = false;
      startCooldown();
      try {
        const workspaceIds = await readWorkspaceIds(client);
        if (workspaceIds && !stopped) show(workspaceIds);
      } catch (error) {
        warn(error); // 现有按钮保持不变
      }
    } while (readAgain && !stopped);
    reading = false;
  }

  function read(): void {
    if (reading) readAgain = true;
    else void readUntilSettled();
  }

  const unsubscribe = client.paseo.workspaces.subscribe(() => {
    // 一次读取会对全部书桌执行 git 查询，而 Agent 的每次状态变化都会产生事件
    if (cooldown === undefined) read();
    else eventPending = true;
  });
  // subscribe 只在本地监听，daemon 要收到这个请求才开始推送
  const streaming = client.paseo.workspaces.list({ subscribe: {}, page: { limit: 1 } }).then(
    ({ subscription }) => subscription,
    (error: unknown) => {
      warn(error);
      return null;
    },
  );

  refresh = read;
  read();

  return () => {
    if (stopped) return;
    stopped = true;
    if (refresh === read) refresh = null;
    unsubscribe();
    void streaming.then((subscription) => subscription?.release()).catch(warn);
    clearTimeout(cooldown);
    for (const button of buttons.values()) button.remove();
    buttons.clear();
  };
}

/** 书桌或 Workspace 有变化时调用，立即重新读取。 */
export function notifyDesksChanged(): void {
  refresh?.();
}
