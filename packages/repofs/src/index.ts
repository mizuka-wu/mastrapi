import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface RepoMeta {
  url: string;
  default_branch: string;
  added_ts: string;
}

export interface BranchInfo {
  branch: string;
  head: string;
  date: string;
  subject: string;
}

export interface StackResult {
  ok: boolean;
  stack: string;
  merged: string[];
  conflict?: string;
  pushed?: string;
}

/** git 调用统一带固定身份,不依赖宿主 global config。 */
function git(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-C", dir, "-c", "user.name=mastrapi", "-c", "user.email=mastrapi@mastrapi.local", ...args],
    { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function gitOk(dir: string, ...args: string[]): boolean {
  try {
    git(dir, ...args);
    return true;
  } catch {
    return false;
  }
}

export const ticketBranch = (ticketId: string): string => `mastrapi/${ticketId}`;

/**
 * git 原语层(R9):托管仓库 = <stateDir>/repos/<name> 全量 clone(兼作 but 工作区);
 * 每个 Assignment 一个 worktree + `mastrapi/<ticket>` 分支(物理并发);
 * 集成面两条路:git-only stack(CI/默认)或 but 桥接(land 直进主干,人逐条放行)。
 */
export class RepoFs {
  private readonly stateDir: string;
  private readonly reposDir: string;
  readonly worktreesDir: string;
  private readonly metaFile: string;
  private readonly butBin: string;

  constructor(stateDir: string, opts: { butPath?: string } = {}) {
    this.stateDir = stateDir;
    this.reposDir = join(stateDir, "repos");
    this.worktreesDir = join(stateDir, "worktrees");
    this.metaFile = join(stateDir, "repos.json");
    this.butBin = opts.butPath ?? process.env.MASTRAPI_BUT ?? "but";
  }

  // —— 注册表 ——
  list(): Record<string, RepoMeta> {
    if (!existsSync(this.metaFile)) return {};
    return JSON.parse(readFileSync(this.metaFile, "utf8")) as Record<string, RepoMeta>;
  }
  private saveMeta(m: Record<string, RepoMeta>): void {
    mkdirSync(this.stateDir, { recursive: true });
    writeFileSync(this.metaFile, JSON.stringify(m, null, 2) + "\n");
  }
  private meta(name: string): RepoMeta {
    const m = this.list()[name];
    if (!m) throw new Error(`仓库未注册: ${name}(mastrapi repo add <name> <url>)`);
    return m;
  }
  /** 集成/提交用的主干引用:优先 origin/<default>。 */
  private baseRef(dir: string, m: RepoMeta): string {
    return gitOk(dir, "rev-parse", "--verify", `refs/remotes/origin/${m.default_branch}`)
      ? `origin/${m.default_branch}`
      : m.default_branch;
  }

  add(name: string, url: string): RepoMeta {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`仓库名不合法: ${name}`);
    const all = this.list();
    if (all[name]) throw new Error(`仓库已注册: ${name}`);
    const dir = join(this.reposDir, name);
    mkdirSync(this.reposDir, { recursive: true });
    execFileSync("git", ["clone", url, dir], { timeout: 300_000, stdio: ["ignore", "pipe", "pipe"] });
    // 仓库级身份:but merge 的 merge commit 也吃这份(config 而非 -c,才能被外部工具继承)
    git(dir, "config", "user.name", "mastrapi");
    git(dir, "config", "user.email", "mastrapi@mastrapi.local");
    let def = "HEAD";
    try {
      def = git(dir, "symbolic-ref", "--short", "HEAD");
    } catch {
      /* 空仓库 */
    }
    const m: RepoMeta = { url, default_branch: def, added_ts: new Date().toISOString() };
    all[name] = m;
    this.saveMeta(all);
    return m;
  }

  sync(name: string): void {
    git(join(this.reposDir, name), "fetch", "origin", "--prune");
  }

  /** 每 Assignment 一个 worktree(物理并发隔离);同 ticket 重入(崩溃续跑)复用原 worktree。 */
  worktree(name: string, ticketId: string): string {
    const m = this.meta(name);
    const dir = join(this.reposDir, name);
    const branch = ticketBranch(ticketId);
    const path = join(this.worktreesDir, name, ticketId);
    mkdirSync(join(this.worktreesDir, name), { recursive: true });
    // 重入即复用(macOS tmpdir 有软链,porcelain 路径比对不可靠,直接探 worktree 本体)
    if (existsSync(path) && gitOk(path, "rev-parse", "--is-inside-work-tree")) return path;
    try {
      if (gitOk(dir, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`)) {
        git(dir, "worktree", "add", path, branch);
      } else {
        git(dir, "worktree", "add", "-b", branch, path, this.baseRef(dir, m));
      }
    } catch (e) {
      gitOk(dir, "worktree", "prune"); // 陈旧注册(目录被外部删过)清掉再认一次
      if (existsSync(path) && gitOk(path, "rev-parse", "--is-inside-work-tree")) return path;
      throw new Error(`worktree 创建失败(${path}): ${String((e as Error).message ?? e)}`);
    }
    return path;
  }

  /** worker 跑完后收口:脏改动全部提交到工单分支(pi 自己提交过的就跳过)。 */
  commitAll(name: string, ticketId: string, message: string): string | null {
    const path = join(this.worktreesDir, name, ticketId);
    const dirty = git(path, "status", "--porcelain");
    if (!dirty.trim()) return null;
    // worker 运行时目录永不入库:excludes 在 add 时就排除(info/exclude 对 linked worktree 跨版本不可靠)
    git(path, "add", "-A", "--", ".", ":(exclude)session", ":(exclude).agentdir");
    if (!git(path, "diff", "--cached", "--name-only").trim()) return null; // 脏的全是运行时目录
    git(path, "commit", "-m", message);
    return git(path, "rev-parse", "--short", "HEAD");
  }

  branches(name: string): BranchInfo[] {
    const dir = join(this.reposDir, name);
    const out = git(
      dir,
      "for-each-ref",
      "--format=%(refname:short)%00%(objectname:short)%00%(committerdate:iso)%00%(subject)",
      "refs/heads/mastrapi/",
    );
    return out
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [branch, head, date, subject] = l.split("\0");
        return { branch, head, date, subject };
      });
  }

  /**
   * git-only 集成:stack 分支按序 merge 各工单分支;冲突→abort 该条并如实报告(栈停在最后成功点)。
   * --push 才推 origin。CI/无 but 环境的默认路径。
   */
  integrate(name: string, tickets: string[], opts: { push?: boolean } = {}): StackResult {
    const m = this.meta(name);
    const dir = join(this.reposDir, name);
    const stack = `mastrapi/stack-${name}`;
    const merged: string[] = [];
    git(dir, "checkout", "-B", stack, this.baseRef(dir, m));
    for (const t of tickets) {
      const branch = ticketBranch(t);
      if (!gitOk(dir, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`)) {
        return { ok: false, stack, merged, conflict: `${t}(分支不存在)` };
      }
      try {
        git(dir, "merge", "--no-ff", "-m", `mastrapi: integrate ${branch}`, branch);
        merged.push(t);
      } catch {
        gitOk(dir, "merge", "--abort");
        return { ok: false, stack, merged, conflict: t };
      }
    }
    let pushed: string | undefined;
    if (opts.push) {
      git(dir, "push", "origin", `${stack}:${stack}`);
      pushed = `origin/${stack}`;
    }
    git(dir, "checkout", m.default_branch);
    return { ok: true, stack, merged, pushed };
  }

  hasBut(): boolean {
    return spawnSync(this.butBin, ["--version"], { encoding: "utf8" }).status === 0;
  }

  /**
   * GitButler 桥接:逐条 `but apply` + `but merge --yes` → 直接 land 到主干并推 origin。
   * 人逐条放行语义:失败即停,已成功的不回滚(but 已推远端)。
   */
  integrateBut(name: string, tickets: string[]): StackResult {
    const m = this.meta(name);
    const dir = join(this.reposDir, name);
    const stack = `origin/${m.default_branch}`; // but 语义里主干即目标
    const merged: string[] = [];
    for (const t of tickets) {
      const branch = ticketBranch(t);
      spawnSync(this.butBin, ["apply", branch], { cwd: dir, encoding: "utf8", timeout: 120_000 }); // 已 applied 会报错,merge 自行处理
      const r = spawnSync(this.butBin, ["merge", branch, "--yes"], { cwd: dir, encoding: "utf8", timeout: 120_000 });
      if (r.status !== 0) {
        return { ok: false, stack, merged, conflict: `${t}: ${(r.stderr || r.stdout || "").split("\n").filter(Boolean).slice(-1)[0] ?? "but merge 失败"}` };
      }
      merged.push(t);
    }
    return { ok: true, stack, merged, pushed: `origin/${m.default_branch}` };
  }
}
