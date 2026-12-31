import { type ReactNode, useState } from "react";
import { View } from "react-native";
import type { PoolSummary } from "../../shared/rpc";
import { useCopy } from "../hooks/useCopy";
import { fetchTimeText, quarantineNote } from "../logic/messages";
import type { UiTheme } from "../theme";
import { Button, FoldButton, Row, UiText } from "./controls";
import type { BackupEntry } from "./types";

function localDate(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 多于这么多条时，先只显示最近的几条。 */
const SHOWN = 5;

/** 刚移入或刚备份的在最前。 */
const newestFirst = <T,>(items: readonly T[], timeOf: (item: T) => string): T[] =>
  [...items].sort((left, right) => Date.parse(timeOf(right)) - Date.parse(timeOf(left)));

interface StorageSectionProps { pools: PoolSummary[]; backups: BackupEntry[]; ui: UiTheme }

/** 隔离区残留与忽略文件备份，数据来自书桌池列表。 */
export function StorageSection({ pools, backups, ui }: StorageSectionProps) {
  const { outcome, copy } = useCopy(); // 共用一个，只有最近复制的一条写「已复制」
  const entry = (path: string) => ({ ui, path, onCopy: () => copy(path), outcome: outcome?.text === path ? outcome.message : null });
  const poolName = (poolId: string): string => pools.find(({ id }) => id === poolId)?.name ?? "已移除的项目";
  return (
    <View testID="polydesk-storage" style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 20, rowGap: 8 }}>
      <StorageList
        ui={ui}
        title="待清理目录"
        note={quarantineNote(pools.some(({ knowledgeEngine }) => knowledgeEngine === "maestro"))}
        testID="polydesk-storage-quarantine"
      >
        {newestFirst(pools.flatMap(({ name, quarantine }) => quarantine.map((item) => ({ ...item, name }))), ({ createdAt }) => createdAt).map(({ name, path, createdAt }) => (
          <StorageEntry key={path} {...entry(path)} title={name} detail={`移入时间 ${fetchTimeText(createdAt, new Date())}`} />
        ))}
      </StorageList>
      <StorageList
        ui={ui}
        title="文件备份"
        note="删除工作区或覆盖根目录文件前备份的文件；操作失败时的备份可能不完整"
        testID="polydesk-storage-backups"
      >
        {newestFirst(backups, ({ expiresAt }) => expiresAt).map(({ poolId, desk, path, expiresAt }) => (
          <StorageEntry
            key={path}
            {...entry(path)}
            title={`${poolName(poolId)} · ${desk}`}
            detail={`到期日 ${localDate(expiresAt)}，到期后在插件下次启动时删除`}
          />
        ))}
      </StorageList>
    </View>
  );
}

/** 两项都为空时排在同一行。 */
function StorageList({ ui, title, note, testID, children }: { ui: UiTheme; title: string; note: string; testID: string; children: ReactNode[] }) {
  const [open, setOpen] = useState(false);
  if (children.length === 0) {
    return (
      <View testID={testID}>
        <UiText ui={ui} size={13} tone="textMuted" level={2}>{`${title}：无`}</UiText>
      </View>
    );
  }
  return (
    <View testID={testID} style={{ width: "100%", gap: 8, paddingBottom: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <UiText ui={ui} size={15} bold level={2}>{title}</UiText>
          <UiText ui={ui} size={12} tone="textMuted">{note}</UiText>
        </View>
        {children.length > SHOWN ? <FoldButton ui={ui} open={open} total={`${children.length} 条`} owner={title} testID={`${testID}-fold`} onToggle={() => setOpen(!open)} /> : null}
      </View>
      {open ? children : children.slice(0, SHOWN)}
    </View>
  );
}

interface StorageEntryProps { ui: UiTheme; title: string; path: string; detail: string; onCopy(): void; /** 复制的结果，没有复制过时为 null。 */ outcome: string | null }

function StorageEntry({ ui, title, path, detail, onCopy, outcome }: StorageEntryProps) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: ui.border }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <UiText ui={ui} size={13} bold>{title}</UiText>
        <UiText ui={ui} size={13}>{path}</UiText>
        <Row>
          <UiText ui={ui} size={12} tone="textMuted">{detail}</UiText>
          {outcome === null ? null : <UiText ui={ui} size={12}>{outcome}</UiText>}
        </Row>
      </View>
      <Button ui={ui} quiet label="复制路径" owner={path} testID={`polydesk-storage-copy-${path}`} onPress={onCopy} />
    </View>
  );
}
