import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createOwner, overwriteOwner, readOwner, removeOwner } from "./owner";

let rootDir: string;
let file: string;
beforeEach(async () => {
  rootDir = await mkdtemp(path.join(os.tmpdir(), "polydesk-owner-"));
  file = path.join(rootDir, ".polydesk-owner.json");
});
afterEach(() => rm(rootDir, { recursive: true, force: true }));

it("owner readOwner 返回 own", async () => {
  expect(await createOwner(rootDir, "registry-a")).toBe("created");
  expect(await readFile(file, "utf8")).toBe('{ "registryId": "registry-a" }\n');
  expect(await readOwner(rootDir, "registry-a")).toEqual({ kind: "own" });
});

it("owner readOwner 返回 other 并带对方的 registryId", async () => {
  await createOwner(rootDir, "registry-b");
  expect(await readOwner(rootDir, "registry-a")).toEqual({ kind: "other", registryId: "registry-b" });
});

it("owner readOwner 文件不存在时返回 missing", async () => {
  expect(await readOwner(rootDir, "registry-a")).toEqual({ kind: "missing" });
});

it("owner readOwner 内容不是合法 JSON 或 registryId 为空时返回 unreadable", async () => {
  for (const [content, message] of [
    ["{", "不是合法 JSON"],
    ["", "不是合法 JSON"],
    ["null", "没有有效的归属标识"],
    ["{}", "没有有效的归属标识"],
    ['{ "registryId": "" }', "没有有效的归属标识"],
    ['{ "registryId": 1 }', "没有有效的归属标识"],
  ]) {
    await writeFile(file, content);
    expect(await readOwner(rootDir, "registry-a")).toEqual({ kind: "unreadable", message: expect.stringContaining(message) });
  }
});

it("owner readOwner 无法读取时返回 unreadable，不当作 missing", async () => {
  await mkdir(file);
  expect(await readOwner(rootDir, "registry-a")).toEqual({ kind: "unreadable", message: `无法读取 ${file}：EISDIR` });
});

it("owner createOwner 第二次返回 exists 且文件内容逐字节不变", async () => {
  await createOwner(rootDir, "registry-a");
  const before = await readFile(file);
  expect(await createOwner(rootDir, "registry-b")).toBe("exists");
  expect((await readFile(file)).equals(before)).toBe(true);
});

it("owner createOwner 总目录不存在时抛错", async () => {
  await expect(createOwner(path.join(rootDir, "gone"), "registry-a")).rejects.toThrow("ENOENT");
});

it("owner overwriteOwner 覆盖不可读的标记，不留下临时文件", async () => {
  await writeFile(file, "{");
  await overwriteOwner(rootDir, "registry-a");
  expect(await readOwner(rootDir, "registry-a")).toEqual({ kind: "own" });
  expect(await readdir(rootDir)).toEqual([".polydesk-owner.json"]);
});

it("owner overwriteOwner 失败时抛错，不留下临时文件", async () => {
  await mkdir(file);
  await expect(overwriteOwner(rootDir, "registry-a")).rejects.toThrow("rename");
  expect(await readdir(rootDir)).toEqual([".polydesk-owner.json"]);
});

it("owner removeOwner 删除标记，不存在时不报错，其他错误抛出", async () => {
  await createOwner(rootDir, "registry-a");
  await removeOwner(rootDir);
  expect(await readdir(rootDir)).toEqual([]);
  await removeOwner(rootDir);
  await mkdir(file);
  await expect(removeOwner(rootDir)).rejects.toThrow("unlink");
});
