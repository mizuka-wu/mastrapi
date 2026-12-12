import type { AssignmentRow, Engine, Stage, TicketRow } from "@mastrapi/core";
import { toEvent, type EventRow, type RawEventRow } from "./events.ts";

export interface StageStep {
  stage: Stage;
  ms: number | null;
}

export interface TicketUsage {
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
}

export interface TicketView {
  id: string;
  stage: Stage;
  title: string;
  user: string;
  channel: string;
  alias: string;
  env_tier: string;
  exec_hint: string | null;
  created_ts: string;
  updated_ts: string;
  report_preview: string;
  report_length: number;
  total_ms: number | null;
  steps: StageStep[];
  usage: TicketUsage;
}

export interface StageDurationRow {
  ticket_id: string;
  stage: Stage;
  ms: number | null;
}

export interface UsageGroup {
  user: string;
  channel: string;
  purpose: string;
  model_class: string | null;
  transport: string;
  basis: string;
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
}

export interface TimelineEntry {
  stage: Stage;
  ts: string;
  note: string | null;
}

/** Wire shape of one ticket's detail (`Engine.ticketShow`) as the panel renders it. */
export interface TicketDetail {
  ticket: TicketRow | null;
  assignments: AssignmentRow[];
  timeline: TimelineEntry[];
  usage: TicketUsage;
  by_basis: { basis: string; calls: number; tokens_in: number; tokens_out: number; cache_read: number; cost: number }[];
}

export interface PanelStats {
  tickets: number;
  active: number;
  done_today: number;
  failed: number;
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
  /** 其中外部执行体自报(reported_external),与 settled 分列不并账(§32.4)。 */
  cost_external: number;
}

export interface PanelState {
  generated_ts: string;
  stats: PanelStats;
  tickets: TicketView[];
  stageDurations: StageDurationRow[];
  usageSummary: UsageGroup[];
  recentEvents: EventRow[];
  triggers: TriggerView[];
  budgets: BudgetRow[];
  budgetTrend: BudgetTrendRow[];
  detail?: TicketDetail;
}

/** M9: per-user daily budget water level (from principals.json). */
export interface BudgetRow {
  user: string;
  used: number;
  hard: number | null;
  soft: number | null;
}

/** M10: one cell of the 7-day per-user cost trend. */
export interface BudgetTrendRow {
  user: string;
  day: string;
  cost: number;
  calls: number;
}

/** One row of the M8 trigger queue (event → two-stage filter → Router). */
export interface TriggerView {
  id: string;
  ts: string;
  source: string;
  kind: string;
  status: string;
  verdict_by: string | null;
  verdict: string | null;
  ticket_id: string | null;
}

const ACTIVE_STAGES: Stage[] = ["open", "queued", "working"];
const REPORT_PREVIEW = 240;

/** Local calendar day boundary (ms since epoch) for "today" counters. */
function startOfToday(): number {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function isSameDay(iso: string, sinceMs: number): boolean {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= sinceMs;
}

export function buildState(engine: Engine, ticketId?: string, budgets: BudgetRow[] = []): PanelState {
  const tickets: TicketRow[] = engine.listTickets();
  const listed = new Set(tickets.map((t) => t.id));

  const allDurations = engine.stageDurations();
  const stageDurations = allDurations.filter((r) => listed.has(r.ticket_id));
  const stepsByTicket = new Map<string, StageStep[]>();
  for (const r of allDurations) {
    if (!listed.has(r.ticket_id)) continue;
    const list = stepsByTicket.get(r.ticket_id);
    if (list) list.push({ stage: r.stage, ms: r.ms });
    else stepsByTicket.set(r.ticket_id, [{ stage: r.stage, ms: r.ms }]);
  }

  const usageByTicket = new Map<string, TicketUsage>();
  const usageRows = engine.db
    .prepare(
      `SELECT ticket, COUNT(*) AS calls, COALESCE(SUM(tokens_in),0) AS tokens_in,
        COALESCE(SUM(tokens_out),0) AS tokens_out, COALESCE(SUM(cost),0) AS cost
       FROM usage_ledger WHERE ticket IS NOT NULL GROUP BY ticket`,
    )
    .all() as unknown as (TicketUsage & { ticket: string })[];
  for (const r of usageRows) {
    usageByTicket.set(r.ticket, { calls: r.calls, tokens_in: r.tokens_in, tokens_out: r.tokens_out, cost: r.cost });
  }

  const views: TicketView[] = tickets.map((t) => {
    const steps = stepsByTicket.get(t.id) ?? [];
    let total = 0;
    let sawSpan = false;
    for (const s of steps) {
      if (s.ms !== null) {
        total += s.ms;
        sawSpan = true;
      }
    }
    const report = t.report ?? "";
    return {
      id: t.id,
      stage: t.stage,
      title: t.title,
      user: t.user,
      channel: t.channel,
      alias: t.model_alias,
      env_tier: t.env_tier,
      exec_hint: t.exec_hint,
      created_ts: t.created_ts,
      updated_ts: t.updated_ts,
      report_preview: report.length > REPORT_PREVIEW ? `${report.slice(0, REPORT_PREVIEW)}…` : report,
      report_length: report.length,
      total_ms: sawSpan ? total : null,
      steps,
      usage: usageByTicket.get(t.id) ?? { calls: 0, tokens_in: 0, tokens_out: 0, cost: 0 },
    };
  });

  const usageSummary = engine.usageSummary();
  const today = startOfToday();
  let calls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let cost = 0;
  let costExternal = 0;
  for (const g of usageSummary) {
    calls += g.calls;
    tokensIn += g.tokens_in;
    tokensOut += g.tokens_out;
    cost += g.cost;
    if (g.basis === "reported_external") costExternal += g.cost;
  }

  const recentRows = engine.db
    .prepare("SELECT id, ts, type, subject, data FROM domain_events ORDER BY id DESC LIMIT 50")
    .all() as unknown as RawEventRow[];

  let detail: TicketDetail | undefined;
  if (ticketId !== undefined && ticketId !== "") {
    const show = engine.ticketShow(ticketId);
    detail = { ...show, ticket: show.ticket ?? null };
  }

  // 近 7 日(含今日)逐日成本;本地日界,与水位同一时间语义
  const trend = engine.budgetTrend(new Date(today - 6 * 86_400_000).toISOString());

  return {
    generated_ts: new Date().toISOString(),
    stats: {
      tickets: views.length,
      active: views.filter((t) => ACTIVE_STAGES.includes(t.stage)).length,
      done_today: views.filter((t) => (t.stage === "ready" || t.stage === "ended") && isSameDay(t.updated_ts, today)).length,
      failed: views.filter((t) => t.stage === "failed" && isSameDay(t.updated_ts, today)).length,
      calls,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      cost,
      cost_external: costExternal,
    },
    tickets: views,
    stageDurations,
    usageSummary,
    recentEvents: recentRows.reverse().map(toEvent),
    triggers: engine
      .listTriggers(20)
      .map(({ id, ts, source, kind, status, verdict_by, verdict, ticket_id }) => ({ id, ts, source, kind, status, verdict_by, verdict, ticket_id })),
    budgets,
    budgetTrend: trend,
    ...(detail ? { detail } : {}),
  };
}
