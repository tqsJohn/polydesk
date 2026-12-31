import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localTimeText, parseUtcStamp, resolveDataDir, utcStamp } from "./data-dir";

describe("resolveDataDir", () => {
  // 只比较字符串，不访问文件系统；主目录换成假的，不会得到真实的数据目录
  const home = path.join(os.tmpdir(), "polydesk-fake-home");
  const dataDir = (base: string): string => path.join(base, "plugin-data", "paseo-polydesk");
  beforeEach(() => void vi.spyOn(os, "homedir").mockReturnValue(home));
  afterEach(() => vi.restoreAllMocks());

  it.each<[string, string | undefined, string]>([
    ["没有设置", undefined, path.join(home, ".paseo")],
    ["空串", "", path.join(home, ".paseo")],
    ["绝对路径", path.join(path.sep, "srv", "paseo"), path.join(path.sep, "srv", "paseo")],
    ["相对路径", "paseo-home", path.resolve("paseo-home")],
    ["~", "~", home],
    ["以 ~/ 开头", "~/data/paseo", path.join(home, "data", "paseo")],
    ["~ 后不是 /", "~other", path.resolve("~other")],
  ])("PASEO_HOME 为%s时返回对应的 plugin-data/paseo-polydesk", (_title, value, base) => {
    expect(resolveDataDir({ PASEO_HOME: value })).toBe(dataDir(base));
  });

  it("默认读取 process.env", () => {
    vi.stubEnv("PASEO_HOME", home);
    try {
      expect(resolveDataDir()).toBe(dataDir(home));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("utcStamp 与 parseUtcStamp", () => {
  it("时间戳为 YYYYMMDDTHHMMSSsssZ，可以还原", () => {
    const date = new Date("2026-12-24T09:05:07.030Z");
    expect(utcStamp(date)).toBe("20261224T090507030Z");
    expect(parseUtcStamp("20261224T090507030Z")).toEqual(date);
  });

  it.each(["", "20261224", "2026-12-24T09:05:07.030Z", "20261224T090507030", "20260230T000000000Z", "20261324T000000000Z", "20261224T250000000Z", "x20261224T090507030Z", "20261224T090507030Z\n"])(
    "不是合法时间戳时返回 null：%j",
    (text) => {
      expect(parseUtcStamp(text)).toBeNull();
    },
  );
});

describe("localTimeText", () => {
  it("按本机时区显示到分钟；不是合法时间时返回原文", () => {
    vi.stubEnv("TZ", "Asia/Shanghai");
    try {
      expect(localTimeText("2026-12-27T16:05:07.030Z")).toBe("2026-12-28 00:05");
      expect(["", "昨天"].map(localTimeText)).toEqual(["", "昨天"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
