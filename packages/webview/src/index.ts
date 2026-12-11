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
    if (!isPanel && !isState && !isEvents) return false;
    if (req.method !== "GET" && req.method !== "HEAD") return false;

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
export type { PanelState, PanelStats, TicketView, TicketDetail, UsageGroup, StageDurationRow, TriggerView, BudgetRow } from "./state.ts";
