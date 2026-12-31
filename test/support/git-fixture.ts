import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** 三仓夹具：全部内容在一个临时目录内，HOME 与 Git 配置也隔离在其中。 */
export interface GitFixture {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  rootDir: string;
  mainDesk: string;
  mainRepo(name: string): string;
  bare(name: string): string;
  /** 直接执行 git，返回去掉末尾换行的 stdout；失败时抛出含 stderr 的错误。 */
  git(cwd: string, ...args: string[]): Promise<string>;
  /** 写入并提交一个文件，返回新提交的 sha。 */
  commit(cwd: string, file: string, content: string): Promise<string>;
  /** 在远端分支上新增一个提交（默认主干；分支不存在时从主干建立），返回它的 sha。 */
  commitRemote(name: string, branch?: string): Promise<string>;
  /**
   * 直接启动一个停在检出中途的 git worktree add，模拟 daemon 重启后仍在运行的旧进程。
   * 返回的函数让它失败退出（git 会删除 target 与登记），并恢复主仓的配置。cwd 默认为主仓。
   */
  startStuckAdd(name: string, target: string, cwd?: string): Promise<() => Promise<void>>;
  cleanup(): Promise<void>;
}

const DEFAULT_REPOS: Array<{ name: string; trunk?: string; remote?: boolean }> = [{ name: "frontend" }, { name: "backend", trunk: "master" }, { name: "middleware" }];
const GITIGNORE = "node_modules/\n.env.local\ndata/\n";
const GITCONFIG = `[protocol "file"]
\tallow = always
[init]
\tdefaultBranch = main
[advice]
\tdetachedHead = false
`;

function isolatedEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_AUTHOR_NAME: "polydesk-test",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "polydesk-test",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    LC_ALL: "C",
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

/** 在回调中使用，所以是同步的。 */
export const makeFifo = (file: string): void => void execFileSync("mkfifo", [file]);

export async function createGitFixture(
  options: { repos?: Array<{ name: string; trunk?: string; remote?: boolean }> } = {},
): Promise<GitFixture> {
  const repos = options.repos ?? DEFAULT_REPOS;
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "polydesk-git-")));
  const home = path.join(root, "home");
  const rootDir = path.join(root, "pool");
  const mainDesk = path.join(rootDir, "work1");
  const env = isolatedEnv(home);
  const mainRepo = (name: string): string => path.join(mainDesk, name);
  const bare = (name: string): string => path.join(root, "remotes", `${name}.git`);
  const pusher = (name: string): string => path.join(root, "pushers", name);
  const trunkOf = (name: string): string => {
    const repo = repos.find((item) => item.name === name);
    if (!repo) throw new Error(`夹具中没有仓 ${name}`);
    return repo.trunk ?? "main";
  };
  let remoteCommits = 0;

  function git(cwd: string, ...args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile("git", ["-C", cwd, ...args], { env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`git ${args.join(" ")} 失败（${error.code ?? error.signal}）：${stderr}`));
        else resolve(stdout.replace(/\n+$/, ""));
      });
    });
  }

  async function commit(cwd: string, file: string, content: string): Promise<string> {
    const target = path.join(cwd, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
    await git(cwd, "add", "--", file);
    await git(cwd, "commit", "--quiet", "-m", `add ${file}`);
    return git(cwd, "rev-parse", "HEAD");
  }

  async function initRepo(directory: string, name: string): Promise<void> {
    await mkdir(directory, { recursive: true });
    await git(directory, "init", "--quiet", "-b", trunkOf(name));
    await writeFile(path.join(directory, ".gitignore"), GITIGNORE);
    await git(directory, "add", "--", ".gitignore");
    await commit(directory, "README.md", `# ${name}\n`);
  }

  async function createWithRemote(name: string): Promise<void> {
    await mkdir(bare(name), { recursive: true });
    await git(bare(name), "init", "--quiet", "--bare", "-b", trunkOf(name));
    await initRepo(pusher(name), name);
    await git(pusher(name), "remote", "add", "origin", bare(name));
    await git(pusher(name), "push", "--quiet", "origin", trunkOf(name));
    await git(mainDesk, "clone", "--quiet", bare(name), mainRepo(name));
  }

  async function commitRemote(name: string, branch = trunkOf(name)): Promise<string> {
    const cwd = pusher(name);
    await git(cwd, "fetch", "--quiet", "--prune", "origin");
    const tracking = `refs/remotes/origin/${branch}`;
    const found = await git(cwd, "for-each-ref", "--format=%(refname)", tracking);
    const base = found === tracking ? tracking : `refs/remotes/origin/${trunkOf(name)}`;
    await git(cwd, "switch", "--quiet", "--no-track", "-C", branch, base);
    // 只新增文件，且内容各不相同，使每个 blob 都是新对象
    const serial = (remoteCommits += 1);
    const sha = await commit(cwd, `remote-${serial}.txt`, `remote commit ${serial}\n`);
    await git(cwd, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
    return sha;
  }

  async function startStuckAdd(name: string, target: string, cwd = mainRepo(name)): Promise<() => Promise<void>> {
    const [started, release] = [path.join(root, "stuck-started"), path.join(root, "stuck-release")];
    const attributes = path.join(mainRepo(name), ".git", "info", "attributes");
    await mkdir(path.dirname(attributes), { recursive: true });
    await writeFile(attributes, "* filter=stuck\n");
    await git(mainRepo(name), "config", "filter.stuck.required", "true");
    // 循环有上限：测试中途失败时也不会一直留在后台
    await git(mainRepo(name), "config", "filter.stuck.smudge", `touch '${started}'; n=0; until [ -e '${release}' ] || [ $n -ge 1500 ]; do sleep 0.02; n=$((n+1)); done; exit 1`);
    const finished = git(cwd, "worktree", "add", "--detach", target, `refs/remotes/origin/${trunkOf(name)}`).then(() => true, () => false);
    while (!existsSync(started)) {
      if ((await Promise.race([finished, sleep(20, "running")])) !== "running") throw new Error("git worktree add 没有停在检出中途");
    }
    return async () => {
      await writeFile(release, "");
      if (await finished) throw new Error("git worktree add 应当失败");
      await rm(attributes);
    };
  }

  await mkdir(home);
  await writeFile(path.join(home, ".gitconfig"), GITCONFIG);
  await mkdir(mainDesk, { recursive: true });
  await Promise.all(repos.map(({ name, remote = true }) => (remote ? createWithRemote(name) : initRepo(mainRepo(name), name))));
  return {
    root, home, env, rootDir, mainDesk, mainRepo, bare, git, commit, commitRemote, startStuckAdd,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
