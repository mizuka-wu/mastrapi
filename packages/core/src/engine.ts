import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { openDb } from "./db.ts";
import { WikiIndex } from "./wiki.ts";
import { sanitizeReport } from "./triage.ts";

export type Stage = "open" | "queued" | "working" | "waiting_exec" | "waiting_human" | "ready" | "failed" | "ended";

export interface SubmitInput {
  text: string;
  user?: string;
  channel?: string;
  alias?: string;
  envTier?: string;
  /** 绑定的托管仓库名(repofs `repo add` 注册过);worker 直接在 mastrapi/<ticket> worktree 里干活。 */
  repo?: string;
  /** M11 拉取面:external=不外派本机 worker,等外部执行体 poll/claim。 */
  execHint?: "external";
  /** 任务声明能力(§32 封闭词表);缺省=最小集 fail-closed。 */
  caps?: string[];
  /** 票种:triage=排障链(证据链报告契约+宿主裁决可用)。 */
  kind?: "triage";
  /** 票级硬顶(M12):网关预检执法,超限 429——不能只靠模型自觉收口。 */
  maxCalls?: number;
  maxTokens?: number;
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
  /** M11 两本账:实测=settled(默认),外部执行体自报=reported_external。 */
  basis?: "settled" | "reported_external";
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
  exec_hint: string | null;
  caps: string | null;
  exec_attempts: number;
  kind: string | null;
  budget_calls: number | null;
  budget_tokens: number | null;
  report_json: string | null;
  human: string | null;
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
    const external = input.execHint === "external";
    const triggerId = uid("trg");
    const ticketId = uid("tkt");
    const assignmentId = external ? "" : uid("asg");
    const title = input.text.slice(0, 72).replace(/\s+/g, " ");
    this.db.exec("BEGIN");
    try {
      this.db.prepare("INSERT INTO trigger_msg(id,ts,source,channel,sender,text) VALUES(?,?,?,?,?,?)")
        .run(triggerId, now(), channel, channel, user, input.text);
      this.db.prepare(`INSERT INTO ticket(id,created_ts,updated_ts,stage,title,brief,user,channel,origin_trigger,model_alias,env_tier,repo,exec_hint,caps,kind,budget_calls,budget_tokens)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(ticketId, now(), now(), "open", title, input.text, user, channel, triggerId, alias, input.envTier ?? "l0",
          input.repo ?? null, external ? "external" : null, input.caps?.length ? JSON.stringify(input.caps) : null,
          input.kind ?? null, input.maxCalls ?? null, input.maxTokens ?? null);
      this.db.prepare("INSERT INTO stage_history(ticket_id,stage,ts,note) VALUES(?,?,?,?)").run(ticketId, "open", now(), null);
      if (!external) {
        this.db.prepare("INSERT INTO assignment(id,ticket_id,created_ts,status) VALUES(?,?,?,?)").run(assignmentId, ticketId, now(), "pending");
        this.db.prepare("INSERT INTO effects(kind,payload,status,next_ts) VALUES(?,?,?,?)")
          .run("launch_worker", JSON.stringify({ assignmentId, ticketId }), "pending", now());
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.setStage(ticketId, "queued");
    if (external) {
      const need = input.caps?.length ? input.caps : Engine.MIN_CAPS;
      const registry = this.executors();
      if (registry.length && !registry.some((e) => e.enabled !== false && need.every((c) => e.caps.includes(c)))) {
        // 名册存在却无人能盖住声明能力:转 waiting_exec 明示"没有可派对象",不静默排队。
        this.setStage(ticketId, "waiting_exec", `no executor covers ${need.join(",")}`);
        this.emit("exec.unavailable", `ticket:${ticketId}`, { need, registry: registry.map((e) => e.id) });
      }
    }
    this.emit("trigger.received", `trigger:${triggerId}`, { user, channel, ticketId });
    this.emit("ticket.created", `ticket:${ticketId}`, { alias, user, channel, exec: external ? "external" : "local" });
    return { ticketId, triggerId, assignmentId };
  }

  recordLedger(rec: LedgerRecord): void {
    this.db.prepare(`INSERT INTO usage_ledger(gw_request_id,ts,user,channel,purpose,ticket,assignment,provider,model_id,model_class,
      tokens_in,tokens_out,cache_read,reasoning,transport,status,latency_ms,http_status,cost,basis)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(rec.gw_request_id, rec.ts, rec.user, rec.channel, rec.purpose, rec.ticket, rec.assignment, rec.provider,
        rec.model_id, rec.model_class, rec.tokens_in, rec.tokens_out, rec.cache_read, rec.reasoning,
        rec.transport, rec.status, rec.latency_ms, rec.http_status, rec.cost, rec.basis ?? "settled");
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
      if (this.getTicket(a.ticket_id)?.kind === "triage" && data.result) {
        // 排障票:报告必须过证据链铁律。解析不了=不结构化,留痕不入库。
        try {
          this.reportJsonSet(a.ticket_id, JSON.parse(data.result));
        } catch {
          this.emit("triage.report_unstructured", `ticket:${a.ticket_id}`, {});
        }
      }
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
    this.recoverExecLeases();
    this.recoverHumanTimeouts();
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

  // ------- 拉取面(M11:外部执行体 poll/claim/heartbeat/report,§32) -------

  /** 未声明能力的任务按最小集(fail-closed,§32.2)。 */
  static readonly MIN_CAPS = ["model.local"];
  static readonly LEASE_TTL_MS = 900_000;
  static readonly MAX_ATTEMPTS = 3;

  /**
   * ExecRegistry 名册(`<stateDir>/executors.json`,热读):
   * `[{ id, caps, enabled?, max_parallel?, owner?, kind? }]`——名册是名册不是调度器。
   * 文件缺失/坏=空名册=闸门关闭(维持 queued,由 poll/claim 当场校验兜底)。
   */
  executors(): { id: string; caps: string[]; enabled?: boolean; max_parallel?: number }[] {
    try {
      const raw = JSON.parse(readFileSync(join(this.stateDir, "executors.json"), "utf8")) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
        .filter((e) => typeof e.id === "string" && Array.isArray(e.caps))
        .map((e) => ({
          id: String(e.id),
          caps: (e.caps as unknown[]).map(String),
          enabled: e.enabled !== false,
          max_parallel: typeof e.max_parallel === "number" ? e.max_parallel : undefined,
        }));
    } catch {
      return [];
    }
  }

  private canCover(need: string[]): boolean {
    return this.executors().some((e) => e.enabled !== false && need.every((c) => e.caps.includes(c)));
  }

  private touchHealth(executor: string): void {
    this.db.prepare("INSERT INTO exec_health(executor,last_seen) VALUES(?,?) ON CONFLICT(executor) DO UPDATE SET last_seen=excluded.last_seen")
      .run(executor, now());
  }

  private declaredCaps(ticket: TicketRow): string[] {
    if (!ticket.caps) return Engine.MIN_CAPS;
    try {
      const arr = JSON.parse(ticket.caps) as unknown;
      return Array.isArray(arr) && arr.length ? arr.map(String) : Engine.MIN_CAPS;
    } catch {
      return Engine.MIN_CAPS;
    }
  }

  /** 可领任务=external 且 queued/waiting_exec 且无有效租约,且执行体能力 ⊇ 任务声明(双 fail-closed)。 */
  execPoll(executorCaps: string[], limit = 5, executor?: string): { ticket_id: string; title: string; brief: string; caps: string[]; attempt: number }[] {
    if (!executorCaps.length) return [];
    if (executor) this.touchHealth(executor);
    const rows = typedAll<TicketRow>(this.db.prepare(`
      SELECT t.* FROM ticket t
      WHERE t.exec_hint='external' AND t.stage IN ('queued','waiting_exec')
        AND NOT EXISTS (SELECT 1 FROM exec_leases l WHERE l.ticket_id=t.id AND l.status='active' AND l.expires_ts>?)
      ORDER BY t.created_ts LIMIT 50`), now());
    const out: { ticket_id: string; title: string; brief: string; caps: string[]; attempt: number }[] = [];
    for (const t of rows) {
      const need = this.declaredCaps(t);
      if (need.every((c) => executorCaps.includes(c))) {
        if (t.stage === "waiting_exec") {
          this.setStage(t.id, "queued", "capable executor appeared");
          this.emit("exec.resumed", `ticket:${t.id}`, { executor: executor ?? "anon" });
        }
        out.push({ ticket_id: t.id, title: t.title, brief: t.brief, caps: need, attempt: t.exec_attempts });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  /** 单行 CAS:并发双 claim 恰好一成功,其余 409(taken)。 */
  execClaim(executor: string, ticketId: string, executorCaps: string[], ttlMs = Engine.LEASE_TTL_MS):
    { ok: true; leaseId: string; expiresAt: string } | { ok: false; conflict: "no_ticket" | "stage" | "taken" | "caps" | "disabled" | "busy" } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const t = this.getTicket(ticketId);
      if (!t || t.exec_hint !== "external") {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "no_ticket" };
      }
      const held = typed<{ id: string }>(
        this.db.prepare("SELECT id FROM exec_leases WHERE ticket_id=? AND status='active' AND expires_ts>?"), ticketId, now());
      if (held) {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "taken" };
      }
      if (t.stage !== "queued" && t.stage !== "waiting_exec") {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "stage" };
      }
      const need = this.declaredCaps(t);
      if (!executorCaps.length || !need.every((c) => executorCaps.includes(c))) {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "caps" };
      }
      const def = this.executors().find((e) => e.id === executor);
      if (def && def.enabled === false) {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: "disabled" };
      }
      if (def?.max_parallel !== undefined) {
        const active = typed<{ n: number }>(
          this.db.prepare("SELECT COUNT(*) AS n FROM exec_leases WHERE executor=? AND status='active' AND expires_ts>?"), executor, now());
        if ((active?.n ?? 0) >= def.max_parallel) {
          this.db.exec("ROLLBACK");
          return { ok: false, conflict: "busy" };
        }
      }
      this.touchHealth(executor);
      const leaseId = uid("lse");
      const assignmentId = uid("asg");
      const expiresAt = new Date(Date.now() + ttlMs).toISOString();
      this.db.prepare("INSERT INTO assignment(id,ticket_id,created_ts,started_ts,status,cwd) VALUES(?,?,?,?,?,?)")
        .run(assignmentId, ticketId, now(), now(), "running", `external:${executor}`);
      this.db.prepare("INSERT INTO exec_leases(id,ticket_id,executor,created_ts,expires_ts,assignment_id,status) VALUES(?,?,?,?,?,?,?)")
        .run(leaseId, ticketId, executor, now(), expiresAt, assignmentId, "active");
      this.db.exec("COMMIT");
      this.setStage(ticketId, "working", `claimed by ${executor}`);
      this.emit("exec.claimed", `ticket:${ticketId}`, { executor, lease: leaseId });
      return { ok: true, leaseId, expiresAt };
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch { /* outer caller surfaces */ }
      throw e;
    }
  }

  execHeartbeat(leaseId: string, ttlMs = Engine.LEASE_TTL_MS): { ok: true; expiresAt: string } | { ok: false; gone: true } {
    const l = typed<{ id: string; ticket_id: string; executor: string; assignment_id: string | null; status: string; expires_ts: string }>(
      this.db.prepare("SELECT * FROM exec_leases WHERE id=?"), leaseId);
    if (!l || l.status !== "active") return { ok: false, gone: true };
    if (l.expires_ts <= now()) {
      this.reclaimLease(l); // 心跳撞见过期=同一回收路径(attempt++/回 queued),不得只标状态
      return { ok: false, gone: true };
    }
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    this.db.prepare("UPDATE exec_leases SET expires_ts=? WHERE id=?").run(expiresAt, leaseId);
    return { ok: true, expiresAt };
  }

  /** 迟到回写(租约过期/已消费/未知)一律拒绝并留痕——已重新派发的票不得被旧结果覆盖。 */
  execReport(leaseId: string, ok: boolean, data: { result?: string; error?: string; usage?: { tokens_in?: number; tokens_out?: number; cost?: number } }):
    { ok: true } | { ok: false; rejected: "late" } {
    const l = typed<{ id: string; ticket_id: string; executor: string; assignment_id: string | null; status: string; expires_ts: string; created_ts: string }>(
      this.db.prepare("SELECT * FROM exec_leases WHERE id=?"), leaseId);
    if (!l || l.status !== "active" || l.expires_ts <= now()) {
      this.emit("exec.late_report", `ticket:${l?.ticket_id ?? "unknown"}`, { lease: leaseId, reason: l ? l.status : "unknown_lease" });
      return { ok: false, rejected: "late" };
    }
    this.db.prepare("UPDATE exec_leases SET status='consumed' WHERE id=?").run(leaseId);
    if (l.assignment_id) {
      this.finishAssignment(l.assignment_id, ok, {
        result: data.result,
        error: data.error,
        tokensIn: data.usage?.tokens_in ?? 0,
        tokensOut: data.usage?.tokens_out ?? 0,
        cost: data.usage?.cost ?? 0,
      });
    }
    const t = this.getTicket(l.ticket_id);
    if (data.usage) {
      this.recordLedger({
        gw_request_id: leaseId, ts: now(), user: t?.user ?? null, channel: "exec", purpose: "exec.external",
        ticket: l.ticket_id, assignment: l.assignment_id, provider: l.executor, model_id: null, model_class: null,
        tokens_in: data.usage.tokens_in ?? 0, tokens_out: data.usage.tokens_out ?? 0, cache_read: 0, reasoning: 0,
        transport: "external", status: ok ? "ok" : "error",
        latency_ms: Math.max(0, Date.now() - Date.parse(l.created_ts)), http_status: null, cost: data.usage.cost ?? 0,
        basis: "reported_external",
      });
    }
    this.emit("exec.reported", `ticket:${l.ticket_id}`, { executor: l.executor, ok, basis: data.usage ? "reported_external" : "none" });
    return { ok: true };
  }

  /** watchdog:过期租约回收(assignment 记失败、attempt++、回 queued);attempt 到顶弃单。tick 内周期跑。 */
  recoverExecLeases(): number {
    const due = typedAll<{ id: string; ticket_id: string; executor: string; assignment_id: string | null }>(
      this.db.prepare("SELECT id, ticket_id, executor, assignment_id FROM exec_leases WHERE status='active' AND expires_ts<=?"), now());
    for (const l of due) this.reclaimLease(l);
    return due.length;
  }

  private reclaimLease(l: { id: string; ticket_id: string; executor: string; assignment_id: string | null }): void {
    this.db.prepare("UPDATE exec_leases SET status='expired' WHERE id=?").run(l.id);
    if (l.assignment_id) {
      this.db.prepare("UPDATE assignment SET status='failed', ended_ts=?, error='lease expired' WHERE id=? AND status='running'")
        .run(now(), l.assignment_id);
    }
    const t = this.getTicket(l.ticket_id);
    const attempts = (t?.exec_attempts ?? 0) + 1;
    this.db.prepare("UPDATE ticket SET exec_attempts=?, updated_ts=? WHERE id=?").run(attempts, now(), l.ticket_id);
    if (attempts >= Engine.MAX_ATTEMPTS) {
      this.setStage(l.ticket_id, "failed", "external executor abandoned");
      this.emit("exec.abandoned", `ticket:${l.ticket_id}`, { attempts, executor: l.executor });
    } else {
      this.setStage(l.ticket_id, "queued", `lease reclaimed (attempt ${attempts})`);
      this.emit("exec.lease_reclaimed", `ticket:${l.ticket_id}`, { lease: l.id, attempt: attempts });
    }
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

  // ------- 排障链(M12:report_json 铁律 / 票级硬顶 / 人回合,§36) -------

  /** 结构化报告落库:无证据 claim 由 sanitizeReport 降级进 pending(宿主铁律)。 */
  reportJsonSet(ticketId: string, raw: unknown): { ok: boolean; demoted: number; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, demoted: 0, error: "no ticket" };
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, demoted: 0, error: "report must be an object" };
    const { clean, demoted } = sanitizeReport(raw as Record<string, unknown>);
    this.db.prepare("UPDATE ticket SET report_json=?, updated_ts=? WHERE id=?").run(JSON.stringify(clean), now(), ticketId);
    if (demoted > 0) this.emit("triage.demoted", `ticket:${ticketId}`, { demoted });
    return { ok: true, demoted };
  }

  /** 票级硬顶=达顶即拒下一笔(M9 同款语义):超限返回拒因,未超 null。票面账(settled+外报)全计入。 */
  ticketOverBudget(ticketId: string): string | null {
    const t = this.getTicket(ticketId);
    if (!t || (t.budget_calls === null && t.budget_tokens === null)) return null;
    const { calls, tokens } = this.ticketUsage(ticketId);
    if (t.budget_calls !== null && calls >= t.budget_calls) return `票级调用上限耗尽:${calls} ≥ ${t.budget_calls}`;
    if (t.budget_tokens !== null && tokens >= t.budget_tokens) return `票级 token 上限耗尽:${tokens} ≥ ${t.budget_tokens}`;
    return null;
  }

  /** 本票台账权威计数(宿主裁决用:calls/tokens 不信任模型自报)。 */
  ticketUsage(ticketId: string): { calls: number; tokens: number } {
    const agg = typed<{ calls: number; tokens: number }>(
      this.db.prepare("SELECT COUNT(*) AS calls, COALESCE(SUM(COALESCE(tokens_in,0)+COALESCE(tokens_out,0)),0) AS tokens FROM usage_ledger WHERE ticket=?"), ticketId);
    return { calls: agg?.calls ?? 0, tokens: agg?.tokens ?? 0 };
  }

  /** 人回合(§32.5):反问必须给候选(开放式追问装载即拒),默认=首个候选,超时 assumed。 */
  askHuman(ticketId: string, q: { question: string; options: string[]; defaultOption?: string; deadlineHours?: number }): { ok: boolean; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, error: "no ticket" };
    const options = q.options.slice(0, 6).map(String);
    if (options.length === 0) return { ok: false, error: "必须给候选选项(不做开放式追问)" };
    const stack = this.humanStack(t);
    stack.push({
      question: q.question.slice(0, 500), options,
      default: options.includes(q.defaultOption ?? "") ? q.defaultOption! : options[0]!,
      asked_ts: now(), deadline_ts: new Date(Date.now() + (q.deadlineHours ?? 72) * 3_600_000).toISOString(), answer: null,
    });
    this.db.prepare("UPDATE ticket SET human=?, updated_ts=? WHERE id=?").run(JSON.stringify(stack), now(), ticketId);
    this.setStage(ticketId, "waiting_human", q.question.slice(0, 80));
    this.emit("human.requested", `ticket:${ticketId}`, { options: options.length, seq: stack.length });
    return { ok: true };
  }

  replyHuman(ticketId: string, choice: string): { ok: boolean; error?: string } {
    const t = this.getTicket(ticketId);
    if (!t) return { ok: false, error: "no ticket" };
    const stack = this.humanStack(t);
    let open = -1;
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i].answer === null) { open = i; break; }
    if (open < 0) return { ok: false, error: "无待答人回合" };
    const item = stack[open]!;
    if (!item.options.includes(choice)) return { ok: false, error: "choice 必须是给出的候选之一" };
    item.answer = choice;
    item.answer_ts = now();
    this.db.prepare("UPDATE ticket SET human=?, updated_ts=? WHERE id=?").run(JSON.stringify(stack), now(), ticketId);
    this.setStage(ticketId, "working", `human: ${choice}`);
    this.emit("human.answered", `ticket:${ticketId}`, { choice, seq: open + 1 });
    return { ok: true };
  }

  private humanStack(t: TicketRow): { question: string; options: string[]; default: string; asked_ts: string; deadline_ts: string; answer: string | null; answer_ts?: string; assumed?: boolean }[] {
    if (!t.human) return [];
    try {
      const a: unknown = JSON.parse(t.human);
      return Array.isArray(a) ? a as ReturnType<Engine["humanStack"]> : [];
    } catch {
      return [];
    }
  }

  /** 超时人回合:按默认选项继续并标 assumed,不死等(§36 反问超限同款语义)。tick 周期调用。 */
  recoverHumanTimeouts(): number {
    const due = typedAll<TicketRow>(this.db.prepare("SELECT * FROM ticket WHERE stage='waiting_human'"));
    let n = 0;
    for (const t of due) {
      const stack = this.humanStack(t);
      let open = -1;
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i].answer === null) { open = i; break; }
      if (open < 0 || stack[open]!.deadline_ts > now()) continue;
      const item = stack[open]!;
      item.answer = item.default;
      item.assumed = true;
      item.answer_ts = now();
      this.db.prepare("UPDATE ticket SET human=?, updated_ts=? WHERE id=?").run(JSON.stringify(stack), now(), t.id);
      this.setStage(t.id, "working", "human timeout → 默认选项(assumed)");
      this.emit("human.timeout", `ticket:${t.id}`, { choice: item.answer, seq: open + 1 });
      n++;
    }
    return n;
  }

  // ------- read views -------
  listTickets(stage?: string): TicketRow[] {
    return stage
      ? typedAll<TicketRow>(this.db.prepare("SELECT * FROM ticket WHERE stage=? ORDER BY created_ts DESC LIMIT 100"), stage)
      : typedAll<TicketRow>(this.db.prepare("SELECT * FROM ticket ORDER BY created_ts DESC LIMIT 100"));
  }

  ticketShow(ticketId: string): { ticket: TicketRow | undefined; assignments: AssignmentRow[]; timeline: { stage: Stage; ts: string; note: string | null }[]; usage: { calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }; by_basis: { basis: string; calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }[] } {
    const ticket = this.getTicket(ticketId);
    const assignments = typedAll<AssignmentRow>(
      this.db.prepare("SELECT * FROM assignment WHERE ticket_id=? ORDER BY created_ts"), ticketId);
    const timeline = typedAll<{ stage: Stage; ts: string; note: string | null }>(
      this.db.prepare("SELECT stage,ts,note FROM stage_history WHERE ticket_id=? ORDER BY ts,id"), ticketId);
    const usage = typed<{ calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }>(
      this.db.prepare(`SELECT COUNT(*) AS calls, COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out,
        COALESCE(SUM(cache_read),0) AS cache_read, COALESCE(SUM(cost),0) AS cost FROM usage_ledger WHERE ticket=?`),
      ticketId) ?? { calls: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cost: 0 };
    // 两本账分列(§32.4):汇总不得跨 basis 混算,unreported 呈现为缺列。
    const byBasis = typedAll<{ basis: string; calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }>(
      this.db.prepare(`SELECT COALESCE(basis,'settled') AS basis, COUNT(*) AS calls,
        COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out,
        COALESCE(SUM(cache_read),0) AS cache_read, COALESCE(SUM(cost),0) AS cost
        FROM usage_ledger WHERE ticket=? GROUP BY 1 ORDER BY 1`), ticketId);
    return { ticket, assignments, timeline, usage, by_basis: byBasis };
  }

  usageSummary(user?: string): { user: string; channel: string; purpose: string; model_class: string | null; transport: string; basis: string; calls: number; tokens_in: number; tokens_out: number; cost: number }[] {
    return typedAll(this.db.prepare(`SELECT COALESCE(user,'(none)') AS user, COALESCE(channel,'(none)') AS channel,
      COALESCE(purpose,'(none)') AS purpose, model_class, transport, COALESCE(basis,'settled') AS basis, COUNT(*) AS calls,
      COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out,
      COALESCE(SUM(cost),0) AS cost
      FROM usage_ledger ${user ? "WHERE user=?" : ""} GROUP BY 1,2,3,4,5,6 ORDER BY cost DESC`), ...(user ? [user] : []));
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
