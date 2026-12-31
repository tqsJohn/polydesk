import type { DeskSummary, PoolSummary } from "../../shared/rpc";
import type { SidebarRename } from "../logic/sidebar-name";
import type { UiTheme } from "../theme";

export interface PoolDialogProps {
  open: boolean;
  onClose(): void;
  pool: PoolSummary;
  ui: UiTheme;
  compact: boolean;
  /** job 的进度与收尾由页面负责，对话框只报告 jobId。label 是用户点的操作的名称，与 job 的种类不同时才给。rename 只有重置会给。 */
  onJobStarted(jobId: string, label?: string, rename?: SidebarRename): void;
}

export interface DeskDialogProps extends PoolDialogProps {
  desk: DeskSummary;
}

export type BackupEntry = { poolId: string; desk: string; path: string; expiresAt: string };
