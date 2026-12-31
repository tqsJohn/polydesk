import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { comparePath, realpathLoose, toRepoRelative } from "./paths";

let root: string;
const at = (...parts: string[]): string => path.join(root, ...parts);

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-paths-")));
  await mkdir(at("real", "desk-1", "frontend"), { recursive: true });
  await symlink(at("real"), at("link"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("realpathLoose", () => {
  it("经 symlink 的路径解析为真实路径", async () => {
    expect(await realpathLoose(at("link", "desk-1"))).toEqual({ ok: true, value: at("real", "desk-1") });
  });

  it("已删除目录按最近的仍存在的上级目录解析", async () => {
    expect(await realpathLoose(at("link", "gone", "a", "b"))).toEqual({ ok: true, value: at("real", "gone", "a", "b") });
  });

  it("上级是普通文件时按不存在处理", async () => {
    await writeFile(at("real", "file"), "");
    expect(await realpathLoose(at("link", "file", "a"))).toEqual({ ok: true, value: at("real", "file", "a") });
  });

  it("悬空 symlink 返回 ok: false，在路径中间时也一样", async () => {
    await symlink(at("nowhere"), at("dangling"));
    const expected = { ok: false, message: `悬空的 symlink：${at("dangling")}` };
    expect(await realpathLoose(at("dangling"))).toEqual(expected);
    expect(await realpathLoose(at("dangling", "a", "b"))).toEqual(expected);
  });

  it("循环的 symlink 返回 ok: false 与错误码", async () => {
    await symlink(at("loop-b"), at("loop-a"));
    await symlink(at("loop-a"), at("loop-b"));
    expect(await realpathLoose(at("loop-a", "x"))).toEqual({ ok: false, message: `无法解析路径 ${at("loop-a", "x")}：ELOOP` });
  });

  it.skipIf(process.getuid?.() === 0)("没有权限时返回 ok: false 与错误码", async () => {
    await mkdir(at("closed", "inner"), { recursive: true });
    await chmod(at("closed"), 0o000);
    try {
      expect(await realpathLoose(at("closed", "inner"))).toEqual({ ok: false, message: `无法解析路径 ${at("closed", "inner")}：EACCES` });
    } finally {
      await chmod(at("closed"), 0o700);
    }
  });
});

describe("comparePath", () => {
  const relation = async (left: string, right: string) => {
    const result = await comparePath(left, right);
    return result.ok ? result.value : result.message;
  };

  it("相等与位于其内，两侧都可以经 symlink 或带结尾分隔符", async () => {
    expect(await relation(at("real", "desk-1"), at("link", "desk-1"))).toBe("equal");
    expect(await relation(at("link", "desk-1"), at("real", "desk-1") + path.sep)).toBe("equal");
    expect(await relation(at("link", "desk-1"), at("real", "desk-1", "frontend"))).toBe("inside");
    expect(await relation(at("real", "desk-1"), at("link", "desk-1", "frontend"))).toBe("inside");
  });

  it("前缀相近的名称不匹配：desk-1 与 desk-10 为 outside，上级目录也是 outside", async () => {
    await mkdir(at("real", "desk-10"));
    expect(await relation(at("real", "desk-1"), at("real", "desk-10"))).toBe("outside");
    expect(await relation(at("real", "desk-1"), at("link", "desk-10", "frontend"))).toBe("outside");
    expect(await relation(at("real", "desk-1"), at("real"))).toBe("outside");
  });

  it("原路径匹配即算：目录内的 symlink 指向外面时仍是 inside", async () => {
    await symlink(os.tmpdir(), at("real", "desk-1", "outer"));
    expect(await relation(at("real", "desk-1"), at("real", "desk-1", "outer"))).toBe("inside");
  });

  it("两侧目录都已删除时仍能比较", async () => {
    expect(await relation(at("link", "desk-9"), at("real", "desk-9"))).toBe("equal");
    expect(await relation(at("real", "desk-9"), at("link", "desk-9", "backend"))).toBe("inside");
  });

  it("任一侧解析失败时返回 ok: false，不当作 outside", async () => {
    await symlink(at("nowhere"), at("dangling"));
    expect((await comparePath(at("real", "desk-1"), at("dangling"))).ok).toBe(false);
    expect((await comparePath(at("dangling"), at("real", "desk-1"))).ok).toBe(false);
  });

  it("根目录包含其下的全部路径", async () => {
    expect(await relation(path.parse(root).root, at("real"))).toBe("inside");
  });
});

describe("toRepoRelative", () => {
  it("返回正斜杠的相对路径", () => {
    expect(toRepoRelative(path.join(path.sep, "pool", "work1"), path.join(path.sep, "pool", "work1", "frontend", ".env.local"))).toBe(
      "frontend/.env.local",
    );
  });
});
