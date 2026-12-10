import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export interface WikiHit {
  repo: string;
  path: string;
  title: string;
  snippet: string;
  score: number;
}

export interface WikiPageRef {
  path: string;
  title: string;
  size: number;
  mtime: string;
}

export interface WikiPage {
  repo: string;
  path: string;
  title: string;
  content: string;
  mtime: string;
}

interface MetaRow {
  repo: string;
  path: string;
  title: string;
  size: number;
  mtime: number;
}

/** Files above this size are skipped (wiki pages are prose; a runaway file must not stall queries). */
const MAX_BYTES = 2 * 1024 * 1024;
/** Trigram tokenizer needs >=3 chars per token; shorter queries take the LIKE path. */
const TRIGRAM_MIN = 3;

function firstTitle(text: string, fallback: string): string {
  for (const line of text.split("\n", 20)) {
    const m = /^#\s+(.+)$/.exec(line);
    if (m) return m[1].trim();
  }
  return fallback;
}

function countOcc(hay: string, needle: string): number {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0 && n < 30) {
    n++;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

/**
 * Search index over deepwiki output (.md files under <stateDir>/wiki/<repo>/).
 * FTS5 trigram tokenizer → 中文子串可查;1-2 字短词走 LIKE 退路(语料小,代价可忽略)。
 * 增量:每次查询前 stat 扫描,只有 mtime/size 变化的文件才重读重索引——无需 cron,插件写完即搜得到。
 */
export class WikiIndex {
  private readonly db: DatabaseSync;
  private readonly dir: string;

  constructor(db: DatabaseSync, wikiDir: string) {
    this.db = db;
    this.dir = wikiDir;
    db.exec(`
      CREATE TABLE IF NOT EXISTS wiki_meta(repo TEXT, path TEXT, title TEXT, size INTEGER, mtime REAL, PRIMARY KEY(repo,path));
      CREATE VIRTUAL TABLE IF NOT EXISTS wiki_doc USING fts5(repo UNINDEXED, path UNINDEXED, title, body, tokenize='trigram');
    `);
  }

  /** Bring the index in sync with the files on disk. Cheap when nothing changed. */
  sync(): void {
    const seen = new Set<string>();
    if (existsSync(this.dir)) {
      for (const repo of readdirSync(this.dir, { withFileTypes: true })) {
        if (!repo.isDirectory()) continue;
        const repoDir = join(this.dir, repo.name);
        for (const rel of this.listMd(repoDir)) {
          const file = join(repoDir, rel);
          let st;
          try {
            st = statSync(file);
          } catch {
            continue;
          }
          if (!st.isFile() || st.size > MAX_BYTES) continue;
          const key = `${repo.name}\u0000${rel}`;
          seen.add(key);
          const old = this.db
            .prepare("SELECT mtime,size FROM wiki_meta WHERE repo=? AND path=?")
            .get(repo.name, rel) as { mtime: number; size: number } | undefined;
          if (old && old.mtime === st.mtimeMs && old.size === st.size) continue;
          let body: string;
          try {
            body = readFileSync(file, "utf8");
          } catch {
            continue;
          }
          const title = firstTitle(body, rel.replace(/\.md$/, ""));
          this.db.prepare("DELETE FROM wiki_doc WHERE repo=? AND path=?").run(repo.name, rel);
          this.db.prepare("INSERT INTO wiki_doc(repo,path,title,body) VALUES(?,?,?,?)").run(repo.name, rel, title, body);
          this.db
            .prepare("INSERT OR REPLACE INTO wiki_meta(repo,path,title,size,mtime) VALUES(?,?,?,?,?)")
            .run(repo.name, rel, title, st.size, st.mtimeMs);
        }
      }
    }
    const stale = this.db.prepare("SELECT repo,path FROM wiki_meta").all() as unknown as MetaRow[];
    for (const r of stale) {
      if (!seen.has(`${r.repo}\u0000${r.path}`)) {
        this.db.prepare("DELETE FROM wiki_doc WHERE repo=? AND path=?").run(r.repo, r.path);
        this.db.prepare("DELETE FROM wiki_meta WHERE repo=? AND path=?").run(r.repo, r.path);
      }
    }
  }

  search(query: string, opts: { repo?: string; limit?: number } = {}): WikiHit[] {
    this.sync();
    const rawLimit = Number(opts.limit ?? 20);
    const limit = Math.max(1, Math.min(50, Number.isFinite(rawLimit) ? rawLimit : 20));
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];

    if (tokens.every((t) => t.length >= TRIGRAM_MIN)) {
      const match = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND ");
      const sql = opts.repo
        ? `SELECT repo,path,title,snippet(wiki_doc,3,'[',']','…',24) AS sn,bm25(wiki_doc,0,0,4,1) AS sc
             FROM wiki_doc WHERE wiki_doc MATCH ? AND repo=? ORDER BY sc LIMIT ?`
        : `SELECT repo,path,title,snippet(wiki_doc,3,'[',']','…',24) AS sn,bm25(wiki_doc,0,0,4,1) AS sc
             FROM wiki_doc WHERE wiki_doc MATCH ? ORDER BY sc LIMIT ?`;
      const params: (string | number)[] = opts.repo ? [match, opts.repo, limit] : [match, limit];
      const rows = this.db.prepare(sql).all(...params) as { repo: string; path: string; title: string; sn: string; sc: number }[];
      return rows.map((r) => ({ repo: r.repo, path: r.path, title: r.title, snippet: r.sn, score: -r.sc }));
    }

    // LIKE 退路:短词全表打分(语料=百级文件,微秒级)。title 命中权重×3,body 命中封顶 20。
    const cand = (opts.repo
      ? this.db.prepare("SELECT repo,path,title,body FROM wiki_doc WHERE repo=?").all(opts.repo)
      : this.db.prepare("SELECT repo,path,title,body FROM wiki_doc").all()) as unknown as {
      repo: string;
      path: string;
      title: string;
      body: string;
    }[];
    const hits: WikiHit[] = [];
    for (const r of cand) {
      const tl = r.title.toLowerCase();
      const bl = r.body.toLowerCase();
      let score = 0;
      let firstIdx = -1;
      let firstTok = tokens[0];
      let ok = true;
      for (const t of tokens) {
        if (tl.indexOf(t) < 0 && bl.indexOf(t) < 0) {
          ok = false;
          break;
        }
        score += countOcc(tl, t) * 3 + Math.min(countOcc(bl, t), 20);
        if (firstIdx < 0) {
          firstIdx = bl.indexOf(t);
          if (firstIdx >= 0) firstTok = t;
        }
      }
      if (!ok) continue;
      let snippet: string;
      if (firstIdx >= 0) {
        const from = Math.max(0, firstIdx - 40);
        snippet = (from > 0 ? "…" : "") + r.body.slice(from, firstIdx + 80).replace(/\s+/g, " ") + "…";
        snippet = snippet.replace(new RegExp(firstTok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), (m) => `[${m}]`);
      } else {
        snippet = `[${tokens[0]}] ` + r.body.slice(0, 70).replace(/\s+/g, " ") + "…";
      }
      hits.push({ repo: r.repo, path: r.path, title: r.title, snippet, score });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  tree(): { repo: string; pages: WikiPageRef[] }[] {
    this.sync();
    const rows = this.db
      .prepare("SELECT repo,path,title,size,mtime FROM wiki_meta ORDER BY repo,path")
      .all() as unknown as MetaRow[];
    const out: { repo: string; pages: WikiPageRef[] }[] = [];
    for (const r of rows) {
      const last = out[out.length - 1];
      const page: WikiPageRef = {
        path: r.path,
        title: r.title,
        size: r.size,
        mtime: new Date(r.mtime).toISOString(),
      };
      if (last && last.repo === r.repo) last.pages.push(page);
      else out.push({ repo: r.repo, pages: [page] });
    }
    return out;
  }

  /** Read one page; null on traversal attempts or missing files. */
  page(repo: string, path: string): WikiPage | null {
    if (!repo || repo.includes("/") || repo.includes("..") || !path || path.includes("\u0000")) return null;
    const repoRoot = resolve(this.dir, repo);
    const abs = resolve(repoRoot, path);
    if (abs !== repoRoot && !abs.startsWith(repoRoot + sep)) return null;
    let st;
    try {
      st = statSync(abs);
    } catch {
      return null;
    }
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const content = readFileSync(abs, "utf8");
    return {
      repo,
      path,
      title: firstTitle(content, path.replace(/\.md$/, "")),
      content,
      mtime: new Date(st.mtimeMs).toISOString(),
    };
  }

  private listMd(repoDir: string): string[] {
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".")) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile() && e.name.endsWith(".md")) out.push(relative(repoDir, p).split(sep).join("/"));
      }
    };
    walk(repoDir);
    return out;
  }
}
