// <rootDir>/.polydesk-owner.json：写明总目录归哪个 registry 管理，每次写操作之前核对。
import { readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { OwnerState } from "./types";

const ownerPath = (rootDir: string): string => path.join(rootDir, ".polydesk-owner.json");
const ownerText = (registryId: string): string => `{ "registryId": ${JSON.stringify(registryId)} }\n`;
const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? String(error);

export async function readOwner(rootDir: string, registryId: string): Promise<OwnerState> {
  const file = ownerPath(rootDir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable", message: `无法读取 ${file}：${errorCode(error)}` };
  }
  let owner: unknown;
  try {
    owner = (JSON.parse(text) as { registryId?: unknown } | null)?.registryId;
  } catch (error) {
    return { kind: "unreadable", message: `${file} 的内容不是合法 JSON：${(error as Error).message}` };
  }
  if (typeof owner !== "string" || owner === "") return { kind: "unreadable", message: `${file} 中没有有效的归属标识（registryId）` };
  return owner === registryId ? { kind: "own" } : { kind: "other", registryId: owner };
}

/** 独占创建，已存在时不改动。 */
export async function createOwner(rootDir: string, registryId: string): Promise<"created" | "exists"> {
  try {
    await writeFile(ownerPath(rootDir), ownerText(registryId), { flag: "wx" });
    return "created";
  } catch (error) {
    if (errorCode(error) === "EEXIST") return "exists";
    throw error;
  }
}

/** 只用于用户主动执行的手动接管。 */
export async function overwriteOwner(rootDir: string, registryId: string): Promise<void> {
  const file = ownerPath(rootDir);
  const temporary = `${file}.tmp`;
  try {
    await writeFile(temporary, ownerText(registryId));
    await rename(temporary, file);
  } catch (error) {
    // 临时文件在用户的总目录中，失败时不留下；清理失败不能盖过原来的错误
    await rm(temporary, { force: true }).catch((cleanup: unknown) => console.warn(`无法删除 ${temporary}：${errorCode(cleanup)}`));
    throw error;
  }
}

export async function removeOwner(rootDir: string): Promise<void> {
  try {
    await unlink(ownerPath(rootDir));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}
