import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { shellQuote } from "./shell";

it.each(["/srv/pool/work1", "/srv/my pool/work1", "/srv/it's/work1", "/srv/$HOME `id` \"x\"/中文", "a;b", ""])("粘贴到 sh 之后仍是一个参数：%j", (text) => {
  expect(execFileSync("sh", ["-c", `printf '%s\\n' ${shellQuote(text)}`], { encoding: "utf8" })).toBe(`${text}\n`);
});

it("没有特殊字符时不加引号", () => {
  expect(shellQuote("/srv/pool-1/work_1")).toBe("/srv/pool-1/work_1");
});
