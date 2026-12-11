import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { openDb } from "./db.ts";
import { WikiIndex } from "./wiki.ts";

export type Stage = "open" | "queued" | "working" | "ready" | "failed" | "ended";

export interface SubmitInput {
  text: string;
  user?: string;
  channel?: string;
  alias?: string;
  envTier?: string;
  /** 绑定的托管仓库名(repofs `repo add` 注册过);worker 直接在 mastrapi/<ticket> worktree 里干活。 */
  repo?: string;
}

export interface LedgerRecord {
  gw_request_id: string;
  ts: string;
  user: string | null;
  channel: string | null;
  purpose: string | null;
  ticket: string | null;
  assignment: string | null;
  provider: string | null;
  model_id: string | null;
  model_class: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cache_read: number | null;
  reasoning: number | null;
  transport: string;
  status: string;
  latency_ms: number;
  http_status: number | null;
  cost: number;
}

export interface TicketRow {
  id: string;
  created_ts: string;
  updated_ts: string;
  stage: Stage;
  title: string;
  brief: string;
  user: string;
  channel: string;
  origin_trigger: string | null;
  model_alias: string;
  env_tier: string;
  repo: string | null;
  report: string | null;
  report_ts: string | null;
}

export interface AssignmentRow {
  id: string;
  ticket_id: string;
  created_ts: string;
  started_ts: string | null;
  ended_ts: string | null;
  status: string;
  cwd: string | null;
  session_dir: string | null;
  pid: number | null;
  result: string | null;
  error: string | null;
  tokens_in: number;
  tokens_out: number;
  cost: number;
}

export interface TriggerQueueRow {
  id: string;
  ts: string;
  source: string;
  kind: string;
  key: string | null;
  text: string;
  status: "pending" | "ignored" | "routed" | "failed";
  verdict: string | null;
  verdict_by: string | null;
  ticket_id: string | null;
  next_ts: string | null;
}

export class BusyError extends Error {}

interface EffectRow {
  id: number;
  kind: string;
  payload: string;
  attempts: number;
}

type Handler = (payload: Record<string, unknown>) => Promise<void> | void;

const now = () => new Date().toISOString();
const uid = (p: string) => `${p}_${randomUUID().slice(0, 8)}`;

/** sqlite rows come back as loose records; single narrowing point for typed reads. */
function typed<T>(stmt: StatementSync, ...params: (string | number | null)[]): T | undefined {
  return stmt.get(...params) as T | undefined;
}
function typedAll<T>(stmt: StatementSync, ...params: (string | number | null)[]): T[] {
  return stmt.all(...params) as T[];
}

export class Engine {
  db: DatabaseSync;
  stateDir: string;
  workersDir: string;
  /** Search index over deepwiki output (<stateDir>/wiki); lazily re-syncs on every query. */
  wiki: WikiIndex;
  /** Presentation hook: called when a report lands (daemon console/SSE in M3). */
  onReport: ((ticket: TicketRow) => void) | undefined;
  private handlers = new Map<string, Handler>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    mkdirSync(stateDir, { recursive: true });
    this.workersDir = join(stateDir, "workers");
    mkdirSync(this.workersDir, { recursive: true });
    this.db = openDb(join(stateDir, "mastrapi.db"));
    this.wiki = new WikiIndex(this.db, join(stateDir, "wiki"));
    this.on("deliver_report", (p) => {
      const ticketId = String(p.ticketId);
      this.db.prepare("UPDATE ticket SET report_ts=?, updated_ts=? WHERE id=?").run(now(), now(), ticketId);
      this.emit("report.delivered", `ticket:${ticketId}`, p);
      const ticket = this.getTicket(ticketId);
      if (ticket) this.onReport?.(ticket);
    });
  }

  on(kind: string, h: Handler): void {
    this.handlers.set(kind, h);
  }

  emit(type: string, subject: string, data: unknown = {}): void {
    this.db.prepare("INSERT INTO domain_events(ts,type,subject,data) VALUES(?,?,?,?)")
      .run(now(), type, subject, JSON.stringify(data));
  }

  /**
   * 长跑磁盘治理:终态(ready/failed/ended)工单超过 days 天 → 删 workers/<id>/session
   * (会话 JSONL 已由 archive 插件入归档仓,报告在库,本地无需长留)。产物目录保留。
   * days<=0 关闭。返回清理的目录数。启动时跑一次即可。
   */
  gcWorkerSessions(days: number): number {
    if (!(days > 0)) return 0;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = this.db
      .prepare("SELECT id FROM ticket WHERE stage IN ('ready','failed','ended') AND updated_ts < ?")
      .all(cutoff) as unknown as { id: string }[];
    let n = 0;
    for (const r of rows) {
      const dir = join(this.workersDir, r.id, "session");
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
        n++;
      }
    }
    return n;
  }

  setStage(ticketId: string, stage: Stage, note?: string): void {
    this.db.prepare("UPDATE ticket SET stage=?, updated_ts=? WHERE id=?").run(stage, now(), ticketId);
    this.db.prepare("INSERT INTO stage_history(ticket_id,stage,ts,note) VALUES(?,?,?,?)").run(ticketId, stage, now(), note ?? null);
    this.emit("stage.changed", `ticket:${ticketId}`, { stage, note: note ?? null });
  }

  submit(input: SubmitInput): { ticketId: string; triggerId: string; assignmentId: string } {
    const user = input.user ?? "local";
    const channel = input.channel ?? "cli";
    const alias = input.alias ?? "worker";
    const triggerId = uid("trg");
    const ticketId = uid("tkt");
    const assignmentId = uid("asg");
    const title = input.text.slice(0, 72).replace(/\s+/g, " ");
    this.db.exec("BEGIN");
    try {
      this.db.prepare("INSERT INTO trigger_msg(id,ts,source,channel,sender,text) VALUES(?,?,?,?,?,?)")
        .run(triggerId, now(), channel, channel, user, input.text);
      this.db.prepare(`INSERT INTO ticket(id,created_ts,updated_ts,stage,title,brief,user,channel,origin_trigger,model_alias,env_tier,repo)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(ticketId, now(), now(), "open", title, input.text, user, channel, triggerId, alias, input.envTier ?? "l0", input.repo ?? null);
      this.db.prepare("INSERT INTO stage_history(ticket_id,stage,ts,note) VALUES(?,?,?,?)").run(ticketId, "open", now(), null);
      this.db.prepare("INSERT INTO assignment(id,ticket_id,created_ts,status) VALUES(?,?,?,?)").run(assignmentId, ticketId, now(), "pending");
      this.db.prepare("INSERT INTO effects(kind,payload,status,next_ts) VALUES(?,?,?,?)")
        .run("launch_worker", JSON.stringify({ assignmentId, ticketId }), "pending", now());
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.setStage(ticketId, "queued");
    this.emit("trigger.received", `trigger:${triggerId}`, { user, channel, ticketId });
    this.emit("ticket.created", `ticket:${ticketId}`, { alias, user, channel });
    return { ticketId, triggerId, assignmentId };
  }

  recordLedger(rec: LedgerRecord): void {
    this.db.prepare(`INSERT INTO usage_ledger(gw_request_id,ts,user,channel,purpose,ticket,assignment,provider,model_id,model_class,
      tokens_in,tokens_out,cache_read,reasoning,transport,status,latency_ms,http_status,cost)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(rec.gw_request_id, rec.ts, rec.user, rec.channel, rec.purpose, rec.ticket, rec.assignment, rec.provider,
        rec.model_id, rec.model_class, rec.tokens_in, rec.tokens_out, rec.cache_read, rec.reasoning,
        rec.transport, rec.status, rec.latency_ms, rec.http_status, rec.cost);
  }

  getAssignment(id: string): AssignmentRow | undefined {
    return typed<AssignmentRow>(this.db.prepare("SELECT * FROM assignment WHERE id=?"), id);
  }

  getTicket(id: string): TicketRow | undefined {
    return typed<TicketRow>(this.db.prepare("SELECT * FROM ticket WHERE id=?"), id);
  }

  markAssignmentStarted(assignmentId: string, cwd: string, sessionDir: string, pid: number | null): void {
    this.db.prepare("UPDATE assignment SET status='running', started_ts=?, cwd=?, session_dir=?, pid=? WHERE id=?")
      .run(now(), cwd, sessionDir, pid, assignmentId);
    const a = this.getAssignment(assignmentId);
    if (a) this.setStage(a.ticket_id, "working");
  }

  finishAssignment(assignmentId: string, ok: boolean, data: {
    result?: string; error?: string; tokensIn?: number; tokensOut?: number; cost?: number;
  }): void {
    this.db.prepare("UPDATE assignment SET status=?, ended_ts=?, result=?, error=?, tokens_in=?, tokens_out=?, cost=? WHERE id=?")
      .run(ok ? "done" : "failed", now(), data.result ?? null, data.error ?? null,
        data.tokensIn ?? 0, data.tokensOut ?? 0, data.cost ?? 0, assignmentId);
    const a = this.getAssignment(assignmentId);
    if (!a) return;
    if (ok) {
      this.db.prepare("UPDATE ticket SET report=?, updated_ts=? WHERE id=?").run(data.result ?? "", now(), a.ticket_id);
      this.setStage(a.ticket_id, "ready");
      this.db.prepare("INSERT INTO effects(kind,payload,status,next_ts) VALUES(?,?,?,?)")
        .run("deliver_report", JSON.stringify({ ticketId: a.ticket_id, assignmentId }), "pending", now());
    } else {
      this.setStage(a.ticket_id, "failed", data.error ?? "assignment failed");
    }
  }

  startLoop(ms = 400): void {
    this.timer ??= setInterval(() => this.tick(), ms);
  }

  stopLoop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Crash recovery: effects stuck in running and assignments never finished
   * are re-queued so their side effects replay exactly once more.
   */
  recoverOnBoot(): number {
    const revived = this.db.prepare("UPDATE effects SET status='pending', next_ts=? WHERE status='running'").run(now());
    const stale = typedAll<{ id: string; ticket_id: string }>(
      this.db.prepare("SELECT id, ticket_id FROM assignment WHERE status IN ('running','pending')"),
    );
    for (const a of stale) {
      this.db.prepare("UPDATE assignment SET status='pending', error=COALESCE(error,'')||? WHERE id=?")
        .run(" [recovered after restart]", a.id);
      const due = typed<{ id: number }>(
        this.db.prepare("SELECT id FROM effects WHERE kind='launch_worker' AND status IN ('pending','running') AND payload LIKE ?"),
        `%"${a.id}"%`,
      );
      if (!due) {
        this.db.prepare("INSERT INTO effects(kind,payload,status,next_ts) VALUES(?,?,?,?)")
          .run("launch_worker", JSON.stringify({ assignmentId: a.id, ticketId: a.ticket_id }), "pending", now());
      }
      this.emit("assignment.recovered", `assignment:${a.id}`, {});
    }
    return stale.length;
  }

  tick(): void {
    const due = typedAll<EffectRow>(
      this.db.prepare("SELECT id,kind,payload,attempts FROM effects WHERE status='pending' AND next_ts<=? ORDER BY id LIMIT 8"),
      now(),
    );
    for (const row of due) {
      const claimed = this.db.prepare("UPDATE effects SET status='running', attempts=attempts+1 WHERE id=? AND status='pending'").run(row.id);
      if (Number(claimed.changes) === 0) continue;
      const handler = this.handlers.get(row.kind);
      if (!handler) {
        this.db.prepare("UPDATE effects SET status='failed', last_error=? WHERE id=?").run(`no handler for ${row.kind}`, row.id);
        continue;
      }
      Promise.resolve()
        .then(() => handler(JSON.parse(row.payload) as Record<string, unknown>))
        .then(() => this.db.prepare("UPDATE effects SET status='done', last_error=NULL WHERE id=?").run(row.id))
        .catch((err: unknown) => {
          const busy = err instanceof BusyError;
          const backoffMs = busy ? 2000 : Math.min(2 ** Math.min(row.attempts + 1, 5) * 1000, 60_000);
          this.db.prepare("UPDATE effects SET status='pending', next_ts=?, last_error=? WHERE id=?")
            .run(new Date(Date.now() + backoffMs).toISOString(), String((err as Error)?.message ?? err), row.id);
        });
    }
  }

  // ------- 预算(M9) -------

  /** 本地日切口的累计成本(元)。ts 存 UTC ISO,lexicographic 比较成立。 */
  dayCost(user: string): number {
    const start = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
    const row = typed<{ c: number }>(this.db.prepare("SELECT COALESCE(SUM(cost),0) AS c FROM usage_ledger WHERE user=? AND ts>=?"), user, start);
    return row?.c ?? 0;
  }

  /**
   * 软预算报警,每人每天至多一条(domain_events 即去重状态,零新表)。
   * 返回是否刚发出(调用方据此打日志)。
   */
  maybeSoftBudget(user: string, softCny: number): boolean {
    if (!(softCny > 0) || this.dayCost(user) < softCny) return false;
    const start = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
    const seen = typed<{ n: number }>(
      this.db.prepare("SELECT COUNT(*) AS n FROM domain_events WHERE type='budget.soft' AND subject=? AND ts>=?"),
      `user:${user}`, start,
    );
    if ((seen?.n ?? 0) > 0) return false;
    this.emit("budget.soft", `user:${user}`, { used: Number(this.dayCost(user).toFixed(4)), soft: softCny });
    return true;
  }

  // ------- trigger queue(M8:主动事件驱动 + 两级过滤) -------

  /**
   * 外部事件入队等 Router 注意。key 去重:同 key 尚在 pending、或自 `sameSince`
   * 以来已处理过(=watchdog 的"同一进展点只报警一次")即吞掉。
   */
  addTrigger(input: { source: string; kind: string; text: string; key?: string; sameSince?: string }): { triggerId: string; deduped: boolean } {
    if (input.key) {
      const dup = typed<{ id: string }>(
        this.db.prepare("SELECT id FROM trigger_queue WHERE key=? AND (status='pending' OR ts>=?)"),
        input.key,
        input.sameSince ?? new Date(Date.now() - 300_000).toISOString(),
      );
      if (dup) return { triggerId: dup.id, deduped: true };
    }
    const triggerId = uid("evt");
    this.db.prepare("INSERT INTO trigger_queue(id,ts,source,kind,key,text,status) VALUES(?,?,?,?,?,?,?)")
      .run(triggerId, now(), input.source, input.kind, input.key ?? null, input.text, "pending");
    this.emit("trigger.enqueued", `evt:${triggerId}`, { source: input.source, kind: input.kind });
    return { triggerId, deduped: false };
  }

  triageTrigger(id: string, status: "ignored" | "routed" | "failed", verdict: string, verdictBy: string, ticketId?: string): void {
    this.db.prepare("UPDATE trigger_queue SET status=?, verdict=?, verdict_by=?, ticket_id=? WHERE id=?")
      .run(status, verdict.slice(0, 400), verdictBy, ticketId ?? null, id);
    this.emit("trigger.triaged", `evt:${id}`, { status, verdict_by: verdictBy, ticket: ticketId ?? null });
  }

  /** 瞬时失败(如 gw 抖动)退回 pending 带退避,事件不丢。 */
  retryTrigger(id: string, afterMs: number): void {
    this.db.prepare("UPDATE trigger_queue SET next_ts=? WHERE id=?").run(new Date(Date.now() + afterMs).toISOString(), id);
  }

  pendingTriggers(limit = 8): TriggerQueueRow[] {
    return typedAll<TriggerQueueRow>(
      this.db.prepare("SELECT * FROM trigger_queue WHERE status='pending' AND (next_ts IS NULL OR next_ts<=?) ORDER BY id LIMIT ?"),
      now(), limit,
    );
  }

  listTriggers(limit = 30): TriggerQueueRow[] {
    return typedAll<TriggerQueueRow>(this.db.prepare("SELECT * FROM trigger_queue ORDER BY ts DESC, id DESC LIMIT ?"), limit);
  }

  /**
   * Watchdog 信号:running 中的 assignment,以 session JSONL 最新 mtime 为进展证据
   * (agent 每轮写会话文件;长时间停更 = 卡死/挂等的可疑信号)。started_ts 兜底。
   */
  stalledAssignments(stallMs: number): { id: string; ticket_id: string; title: string; started_ts: string; progress_ts: string; stall_ms: number }[] {
    if (!(stallMs > 0)) return [];
    const rows = typedAll<{ id: string; started_ts: string | null; session_dir: string | null; ticket_id: string; title: string }>(
      this.db.prepare("SELECT a.id,a.started_ts,a.session_dir,a.ticket_id,t.title FROM assignment a JOIN ticket t ON t.id=a.ticket_id WHERE a.status='running'"),
    );
    const out: { id: string; ticket_id: string; title: string; started_ts: string; progress_ts: string; stall_ms: number }[] = [];
    for (const a of rows) {
      let prog = Date.parse(a.started_ts ?? now());
      if (a.session_dir && existsSync(a.session_dir)) {
        for (const f of readdirSync(a.session_dir)) {
          try {
            const m = statSync(join(a.session_dir, f)).mtimeMs;
            if (m > prog) prog = m;
          } catch {
            /* raced delete: ignore */
          }
        }
      }
      const stall = Date.now() - prog;
      if (stall >= stallMs) out.push({ id: a.id, ticket_id: a.ticket_id, title: a.title, started_ts: a.started_ts ?? "", progress_ts: new Date(prog).toISOString(), stall_ms: stall });
    }
    return out;
  }

  // ------- read views -------
  listTickets(stage?: string): TicketRow[] {
    return stage
      ? typedAll<TicketRow>(this.db.prepare("SELECT * FROM ticket WHERE stage=? ORDER BY created_ts DESC LIMIT 100"), stage)
      : typedAll<TicketRow>(this.db.prepare("SELECT * FROM ticket ORDER BY created_ts DESC LIMIT 100"));
  }

  ticketShow(ticketId: string): { ticket: TicketRow | undefined; assignments: AssignmentRow[]; timeline: { stage: Stage; ts: string; note: string | null }[]; usage: { calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number } } {
    const ticket = this.getTicket(ticketId);
    const assignments = typedAll<AssignmentRow>(
      this.db.prepare("SELECT * FROM assignment WHERE ticket_id=? ORDER BY created_ts"), ticketId);
    const timeline = typedAll<{ stage: Stage; ts: string; note: string | null }>(
      this.db.prepare("SELECT stage,ts,note FROM stage_history WHERE ticket_id=? ORDER BY ts,id"), ticketId);
    const usage = typed<{ calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }>(
      this.db.prepare(`SELECT COUNT(*) AS calls, COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out,
        COALESCE(SUM(cache_read),0) AS cache_read, COALESCE(SUM(cost),0) AS cost FROM usage_ledger WHERE ticket=?`),
      ticketId) ?? { calls: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cost: 0 };
    return { ticket, assignments, timeline, usage };
  }

  usageSummary(): { user: string; channel: string; purpose: string; model_class: string | null; transport: string; calls: number; tokens_in: number; tokens_out: number; cost: number }[] {
    return typedAll(this.db.prepare(`SELECT COALESCE(user,'(none)') AS user, COALESCE(channel,'(none)') AS channel,
      COALESCE(purpose,'(none)') AS purpose, model_class, transport, COUNT(*) AS calls,
      COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out,
      COALESCE(SUM(cost),0) AS cost
      FROM usage_ledger GROUP BY 1,2,3,4,5 ORDER BY cost DESC`));
  }

  /** Stage-to-stage durations per ticket (ms) from stage_history. */
  stageDurations(): { ticket_id: string; stage: Stage; ms: number | null }[] {
    const rows = typedAll<{ ticket_id: string; stage: Stage; ts: string }>(
      this.db.prepare("SELECT ticket_id, stage, ts FROM stage_history ORDER BY ticket_id, ts, id"),
    );
    const out: { ticket_id: string; stage: Stage; ms: number | null }[] = [];
    const last = new Map<string, number>();
    for (const r of rows) {
      const t = Date.parse(r.ts);
      const prev = last.get(r.ticket_id);
      out.push({ ticket_id: r.ticket_id, stage: r.stage, ms: prev === undefined ? null : t - prev });
      last.set(r.ticket_id, t);
    }
    return out;
  }

  /** Per-user daily cost trend since an ISO instant (budget history chart). */
  budgetTrend(sinceIso: string): { user: string; day: string; cost: number; calls: number }[] {
    return typedAll<{ user: string; day: string; cost: number; calls: number }>(
      this.db.prepare(`SELECT COALESCE(user,'(none)') AS user, substr(ts,1,10) AS day,
        COALESCE(SUM(cost),0) AS cost, COUNT(*) AS calls
        FROM usage_ledger WHERE ts >= ? GROUP BY 1,2 ORDER BY day, cost DESC`),
      sinceIso);
  }

  /**
   * M10 审计包:一票的全记录原始行(票/派遣/时间线/账/域事件),可整体导出 JSON。
   * 事件按 subject 收口:ticket:<id>、其全部 assignment、来源 trigger。
   */
  auditBundle(ticketId: string): {
    exported_ts: string;
    ticket: TicketRow | undefined;
    assignments: AssignmentRow[];
    timeline: { stage: Stage; ts: string; note: string | null }[];
    ledger: Record<string, unknown>[];
    events: { ts: string; type: string; subject: string; data: string | null }[];
  } {
    const ticket = this.getTicket(ticketId);
    const assignments = typedAll<AssignmentRow>(
      this.db.prepare("SELECT * FROM assignment WHERE ticket_id=? ORDER BY created_ts"), ticketId);
    const timeline = typedAll<{ stage: Stage; ts: string; note: string | null }>(
      this.db.prepare("SELECT stage,ts,note FROM stage_history WHERE ticket_id=? ORDER BY ts,id"), ticketId);
    const ledger = typedAll<Record<string, unknown>>(
      this.db.prepare("SELECT * FROM usage_ledger WHERE ticket=? ORDER BY id"), ticketId);
    const subjects = [`ticket:${ticketId}`, ...assignments.map((a) => `assignment:${a.id}`)];
    if (ticket?.origin_trigger) subjects.push(`trigger:${ticket.origin_trigger}`);
    const events = typedAll<{ ts: string; type: string; subject: string; data: string | null }>(
      this.db.prepare(`SELECT ts,type,subject,data FROM domain_events WHERE subject IN (${subjects.map(() => "?").join(",")}) ORDER BY id`),
      ...subjects);
    return { exported_ts: now(), ticket, assignments, timeline, ledger, events };
  }
}
