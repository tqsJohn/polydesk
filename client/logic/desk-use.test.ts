import { describe, expect, it } from "vitest";
import type { RepoGitStatus } from "../../shared/rpc";
import { behindLabel, deskChanges, deskUse, toDeskGit } from "./desk-use";

const REPOS = [
  { name: "backend", defaultRef: "refs/remotes/origin/main" },
  { name: "frontend", defaultRef: "refs/remotes/origin/release/v2" },
  { name: "tools", defaultRef: "refs/heads/dev" },
];
const status = (repo: string, fields: Partial<RepoGitStatus> = {}): RepoGitStatus =>
  ({ repo, check: "ok", dirtyFiles: 0, behind: 0, detachedCommits: 0, unpushedCommits: 0, operations: [], ...fields });
const failed = (repo: string): RepoGitStatus => ({ repo, check: "failed", checkMessage: "超时" });

describe("deskUse", () => {
  const use = (git: RepoGitStatus[] | undefined) => deskUse({}, git, REPOS);

  it("各仓都没有本机改动时才是空闲", () => {
    expect(use([status("backend"), status("frontend")])).toBe("idle");
    expect(use([])).toBe("idle");
  });

  it.each<[string, Partial<RepoGitStatus>]>([
    ["有未提交的文件", { dirtyFiles: 1 }],
    ["有未推送的提交", { unpushedCommits: 1 }],
    ["有进行中操作", { operations: ["rebase"] }],
    ["在基准分支以外的分支上，即使未改动", { branch: "feat/a", upstream: "tracking" }],
  ])("%s 时为使用中", (_title, fields) => {
    expect(use([status("frontend"), status("backend", fields)])).toBe("used");
  });

  it("停在各仓自己的主干分支上仍算空闲", () => {
    expect(use([status("backend", { branch: "main" }), status("frontend", { branch: "release/v2" }), status("tools", { branch: "dev" })])).toBe("idle");
    expect(use([status("frontend", { branch: "main" })])).toBe("used");
  });

  it("没有读到时不知道，检查失败时不当作空闲", () => {
    expect(use(undefined)).toBe("unknown");
    expect(use([status("backend"), failed("frontend")])).toBe("failed");
    expect(use([status("backend", { dirtyFiles: 1 }), failed("frontend")])).toBe("failed");
  });
});

it("正在查看别人分支的始终是使用中，不算空闲", () => {
  const clean = [status("backend"), status("frontend"), status("tools")];
  for (const git of [undefined, clean, [failed("backend")]]) expect(deskUse({ viewing: "feat/a" }, git, REPOS)).toBe("used");
});

describe("toDeskGit", () => {
  const clean = [status("backend")];

  it("toDeskGit 按系统与书桌取用", () => {
    expect(toDeskGit({ pools: [{ poolId: "a", desks: [{ name: "work1", repos: clean }] }, { poolId: "b", desks: [] }] })).toEqual({ a: { work1: clean }, b: {} });
  });
});

describe("deskChanges", () => {
  it("合计各仓的数量，并写明在哪个仓", () => {
    const git = [status("backend", { dirtyFiles: 2, unpushedCommits: 1, branch: "feat/a" }), status("frontend", { unpushedCommits: 3, branch: "feat/a" }), status("tools", { branch: "dev" })];
    expect(deskChanges(git, REPOS)).toEqual({
      uncommitted: { count: 2, where: "backend" }, unpushed: { count: 4, where: "backend 等 2 个" },
      branches: ["feat/a"], touchedRepos: ["backend", "frontend"], operations: [], behindBase: null, failures: [],
    });
  });

  it("没有改动时为 null；写明进行中操作与检查失败的原因", () => {
    const git = [failed("backend"), status("frontend", { operations: ["rebase", "bisect"] })];
    expect(deskChanges(git, REPOS)).toEqual({
      uncommitted: null, unpushed: null, branches: [], touchedRepos: ["frontend"],
      operations: ["frontend 正在进行 rebase、bisect"], behindBase: null, failures: ["backend 检查失败：超时"],
    });
  });

  it("落后基准分支取各仓中最多的，只看读到的；不影响是否空闲", () => {
    const git = [status("backend", { behindBase: 194 }), status("frontend", { behindBase: 409 }), status("tools"), failed("other")];
    expect(deskChanges(git, REPOS)).toMatchObject({ behindBase: 409, touchedRepos: [] });
    expect(deskChanges([status("backend", { behindBase: 0 }), status("tools")], REPOS).behindBase).toBeNull();
    expect(deskUse({}, [status("backend", { behindBase: 409 })], REPOS)).toBe("idle");
  });

  it("各仓的基准分支同名时写出名称", () => {
    const repos = (...refs: string[]) => refs.map((defaultRef, index) => ({ name: `r${index}`, defaultRef }));
    expect(behindLabel(repos("refs/remotes/origin/dev", "refs/heads/dev"))).toBe("落后 dev");
    expect(behindLabel(repos("refs/remotes/origin/dev", "refs/remotes/origin/main"))).toBe("落后基准分支");
    expect(behindLabel([])).toBe("落后基准分支");
  });
});
