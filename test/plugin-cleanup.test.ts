import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, expect, it, vi } from "vitest";
import contribute from "../index.server";

const stop = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../server/code-index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../server/code-index")>()),
  createCodeIndex: () => ({ request: vi.fn(), cancel: vi.fn(), failedJob: vi.fn(), stop }),
}));

let home: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (home !== undefined) await rm(home, { recursive: true, force: true });
});

it("插件停用时等代码索引停止之后才算清理完成", async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "polydesk-cleanup-"));
  vi.stubEnv("PASEO_HOME", home);
  const cleanup = contribute({ handle: vi.fn() } as unknown as PluginServerContext);
  expect(stop).not.toHaveBeenCalled();
  let release = (): void => undefined;
  stop.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(undefined); }));
  let isDone = false;
  const cleaning = Promise.resolve(cleanup()).then(() => { isDone = true; });
  expect(stop).toHaveBeenCalledTimes(1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(isDone).toBe(false);
  release();
  await cleaning;
});
