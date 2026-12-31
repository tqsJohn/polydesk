import os from "node:os";
import path from "node:path";

/** 与官方将来的插件数据目录相同，以后不必迁移。plugin-settings/ 与 plugins/ 会随卸载删除，数据不得放在那两处。 */
export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.PASEO_HOME || path.join(os.homedir(), ".paseo");
  const expanded = base === "~" || base.startsWith("~/") ? path.join(os.homedir(), base.slice(1)) : base;
  return path.resolve(expanded, "plugin-data", "paseo-polydesk");
}

/** rescue ref、隔离区与备份目录共用的 UTC 时间：YYYYMMDDTHHMMSSsssZ，不含冒号，能作 ref 与目录名。 */
export function utcStamp(date: Date): string {
  return date.toISOString().replace(/[-:.]/g, "");
}

/** 给人看的本地时间 YYYY-MM-DD HH:mm。不是合法时间时返回原文。 */
export function localTimeText(iso: string): string {
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? iso : time.toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
}

export function parseUtcStamp(text: string): Date | null {
  const match = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z$/.exec(text);
  if (!match) return null;
  const [year, month, day, hour, minute, second, ms] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  // Date.UTC 会把 2 月 30 日之类的值进位，还原后与原文不同即不是合法时间
  return utcStamp(date) === text ? date : null;
}
