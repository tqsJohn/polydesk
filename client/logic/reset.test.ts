import type { RpcOutput } from "@getpaseo/plugin";
import { describe, expect, it } from "vitest";
import type { resetDeskRpc } from "../../shared/rpc";
import { resetNotes, resetRows, toResetRequest, withStaleBaseConfirmed } from "./reset";

const DESK = "/pool/work2";
const [SHA_A, SHA_B, SHA_C] = ["a", "b", "c"].map((letter) => letter.repeat(40));

const precheck = (fields: Partial<RpcOutput<typeof resetDeskRpc>> = {}): RpcOutput<typeof resetDeskRpc> => ({
  ok: true,
  needsConfirm: ["unpushed", "detached_commits", "terminals", "services"],
  blockedRepos: [],
  heads: [
    { repo: "backend", headSha: SHA_A, unpushed: true, detachedCommits: 0, unpushedCommits: 1, upstream: "tracking" },
    { repo: "frontend", headSha: SHA_B, unpushed: false, detachedCommits: 2, unpushedCommits: 2 },
    { repo: "middleware", headSha: SHA_C, unpushed: false, detachedCommits: 0, unpushedCommits: 0 },
  ],
  terminals: [{ id: "term-1", name: "zsh", cwd: "/pool/work2/frontend" }],
  services: [
    { scriptName: "web", workspaceId: "ws-1", directory: "/pool/work2" },
    { scriptName: "web", workspaceId: "ws-2", directory: "/pool/work2/frontend" },
  ],
  ...fields,
});

describe("resetRows", () => {
  it("只列出有问题的仓、全部终端与服务，写明去向", () => {
    expect(resetRows(precheck(), DESK)).toEqual([
      { kind: "unpushed", items: ["backend：1 个未推送的提交"], fate: "留在本机分支" },
      { kind: "detached_commits", items: ["frontend：2 个无分支的提交"], fate: "存入可恢复的提交" },
      { kind: "terminals", items: ["终端 zsh（frontend）"], fate: "继续运行", detail: "请确认其中没有正在运行的程序" },
      { kind: "services", items: ["服务 web", "服务 web（frontend）"], fate: "继续运行" },
    ]);
  });

  it("只列出 needsConfirm 中的类别；没有待确认项时为空", () => {
    expect(resetRows(precheck({ needsConfirm: ["terminals"] }), DESK).map(({ kind }) => kind)).toEqual(["terminals"]);
    expect(resetRows(precheck({ needsConfirm: undefined }), DESK)).toEqual([]);
  });

  it("要确认「未推送」但提交都在远端的仓不列出，只在说明中写明", () => {
    const heads = [{ repo: "backend", headSha: SHA_A, unpushed: true, detachedCommits: 0, unpushedCommits: 0, upstream: "gone" as const }];
    const output = precheck({ needsConfirm: ["unpushed"], heads });
    expect(resetRows(output, DESK)).toEqual([]);
    expect(resetNotes(output)).toBe("已忽略的文件保留。backend 无上游分支，但没有未推送的提交。");
    expect(toResetRequest(DESK, output).confirmedHeads).toEqual([{ repo: "backend", headSha: SHA_A }]);
    expect(resetNotes(precheck())).toBe("已忽略的文件保留。");
  });
});

describe("请求", () => {
  it("toResetRequest 覆盖全部子仓，服务名去重，不带 confirmStaleBase", () => {
    expect(toResetRequest(DESK, precheck())).toStrictEqual({
      workspaceDir: DESK,
      confirmedHeads: [{ repo: "backend", headSha: SHA_A }, { repo: "frontend", headSha: SHA_B }, { repo: "middleware", headSha: SHA_C }],
      confirmedTerminalIds: ["term-1"],
      confirmedServiceNames: ["web"],
    });
  });

  it("R417 stale_base 重试沿用原确认清单，只多 confirmStaleBase", () => {
    const lastRequest = toResetRequest(DESK, precheck());
    const original = structuredClone(lastRequest);
    const { confirmStaleBase, ...rest } = withStaleBaseConfirmed(lastRequest);
    expect(confirmStaleBase).toBe(true);
    expect(rest).toStrictEqual(original);
    expect(lastRequest).toStrictEqual(original);
  });
});
