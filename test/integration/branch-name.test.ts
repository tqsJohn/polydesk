// 分支名在界面与插件后端各检查一次。用真实的 git 对照：界面多拦了，用户就用不了本来合法的名称。
import { describe, expect, it } from "vitest";
import { branchNameError } from "../../client/logic/branch-name";
import { createGitRepo } from "../../server/git/repo";
import { createGitRunner } from "../../server/git/run";
import { createKeyedQueue } from "../../server/locks";
import { BAD_BRANCH_NAMES, GOOD_BRANCH_NAMES } from "../support/branch-names";

const repo = createGitRepo({ runner: createGitRunner(), repoLocks: createKeyedQueue() });

/** 规则涉及的每一种写法，两两拼接，放在开头、中间与结尾。 */
const PARTS = ["-", ".", "/", "@", "{", ".lock", "HEAD", " ", "~", "\\", "\t", "　"];
const PAIRS = PARTS.flatMap((left) => PARTS.flatMap((right) => [left + right, `a${left}${right}b`]));

describe("分支名的检查", () => {
  it("界面与后端的结论相同", async () => {
    const names = [...BAD_BRANCH_NAMES.map(([name]) => name), ...GOOD_BRANCH_NAMES, ...PARTS, ...PAIRS];
    const results = await Promise.all(names.map(async (name) => ({ name, accepted: (await repo.checkBranchName(name)).ok })));
    expect(results.filter(({ name, accepted }) => accepted !== (branchNameError(name) === null))).toEqual([]);
  });
});
