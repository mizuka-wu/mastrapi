import type { IncomingMessage, ServerResponse } from "node:http";
import type { Engine } from "@mastrapi/core";
import { openEventStream } from "./events.ts";
import { PANEL_HTML } from "./page.ts";
import { buildState } from "./state.ts";

export type PanelRouter = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

/**
 * Router for the task-flow panel under `/panel`: the single-page UI, its JSON
 * snapshot and the SSE event tail. Returns false for anything else so the host
 * server can keep handling its own routes.
 */
export function mountPanel(engine: Engine, opts: { budgets?: () => { user: string; used: number; hard: number | null; soft: number | null }[] } = {}): PanelRouter {
  return (req, res, url) => {
    const path = url.pathname;
    const isPanel = path === "/panel" || path === "/panel/" || path === "/panel/index.html";
    const isState = path === "/panel/state";
    const isEvents = path === "/panel/events";
    const isAudit = path === "/panel/audit";
    if (!isPanel && !isState && !isEvents && !isAudit) return false;
    if (req.method !== "GET" && req.method !== "HEAD") return false;

    if (isAudit) {
      // M10 审计包导出:一票全记录(原始行)。json=整包存档;jsonl=一行一记录流式喂 grep/jq
      const ticket = url.searchParams.get("ticket");
      if (!ticket) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "ticket=<id> required" }));
        return true;
      }
      const b = engine.auditBundle(ticket);
      if (!b.ticket) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no such ticket: ${ticket}` }));
        return true;
      }
      if (url.searchParams.get("format") === "jsonl") {
        const lines = [JSON.stringify({ kind: "export", exported_ts: b.exported_ts, ticket_id: ticket })];
        // 记录标记 kind 优先(M10 契约);票自身票种让位为 ticket_kind(M12 起 ticket.kind 有值)。
        lines.push(JSON.stringify({ ...b.ticket, kind: "ticket", ticket_kind: b.ticket.kind ?? null }));
        for (const a of b.assignments) lines.push(JSON.stringify({ ...a, kind: "assignment" }));
        for (const t of b.timeline) lines.push(JSON.stringify({ ...t, kind: "stage" }));
        for (const l of b.ledger) lines.push(JSON.stringify({ ...l, kind: "ledger" }));
        for (const e of b.events) lines.push(JSON.stringify({ ...e, kind: "event" }));
        res.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "content-disposition": `attachment; filename="audit-${ticket}.jsonl"`,
          "cache-control": "no-store",
        });
        res.end(req.method === "HEAD" ? undefined : lines.join("\n") + "\n");
        return true;
      }
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="audit-${ticket}.json"`,
        "cache-control": "no-store",
      });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify(b, null, 2));
      return true;
    }

    if (path === "/panel/state") {
      const ticket = url.searchParams.get("ticket") ?? undefined;
      let body: string;
      try {
        body = JSON.stringify(buildState(engine, ticket, opts.budgets?.() ?? []));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String((err as Error)?.message ?? err) }));
        return true;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
      return true;
    }

    if (path === "/panel/events") {
      if (req.headers.accept !== undefined && !req.headers.accept.includes("text/event-stream")) {
        res.writeHead(406, { "content-type": "text/plain; charset=utf-8" });
        res.end("expected Accept: text/event-stream");
        return true;
      }
      openEventStream(engine, req, res);
      return true;
    }

    res.writeHead(200, HTML_HEADERS);
    res.end(req.method === "HEAD" ? undefined : PANEL_HTML);
    return true;
  };
}

export type { EventRow, RawEventRow } from "./events.ts";
export type { PanelState, PanelStats, TicketView, TicketDetail, UsageGroup, StageDurationRow, TriggerView, BudgetRow, BudgetTrendRow } from "./state.ts";
