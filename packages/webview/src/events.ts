import type { IncomingMessage, ServerResponse } from "node:http";
import type { Engine } from "@mastrapi/core";

/** One `domain_events` row, with `data` decoded from its JSON column. */
export interface EventRow {
  id: number;
  ts: string;
  type: string;
  subject: string | null;
  data: unknown;
}

/** Raw sqlite shape of a `domain_events` row (`data` still JSON text). */
export interface RawEventRow {
  id: number;
  ts: string;
  type: string;
  subject: string | null;
  data: string | null;
}

const EVENT_SELECT = "SELECT id, ts, type, subject, data FROM domain_events";
const BATCH_LIMIT = 200;
const POLL_MS = 1000;
const KEEPALIVE_MS = 15_000;

export function toEvent(row: RawEventRow): EventRow {
  let data: unknown = null;
  if (row.data !== null) {
    try {
      data = JSON.parse(row.data) as unknown;
    } catch {
      data = row.data;
    }
  }
  return { id: row.id, ts: row.ts, type: row.type, subject: row.subject, data };
}

function sseHeaders(): Record<string, string> {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  };
}

/**
 * Tail `domain_events` over SSE. Starts at the newest row, or just after
 * `Last-Event-ID` when the client resumes; pushes one `domain` event per row.
 */
export function openEventStream(engine: Engine, req: IncomingMessage, res: ServerResponse): void {
  const db = engine.db;
  const next = db.prepare(`${EVENT_SELECT} WHERE id > ? ORDER BY id ASC LIMIT ${BATCH_LIMIT}`);
  const header = req.headers["last-event-id"];
  const resumeFrom = Number.parseInt(Array.isArray(header) ? header[0] ?? "" : header ?? "", 10);
  const tail = db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM domain_events").get() as { id: number };
  let cursor = Number.isFinite(resumeFrom) && resumeFrom >= 0 ? resumeFrom : tail.id;

  res.writeHead(200, sseHeaders());
  res.socket?.setNoDelay(true);
  res.write("retry: 2000\n\n");

  let lastWrite = Date.now();
  let stopped = false;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    res.end();
  };

  const poll = (): void => {
    if (stopped || res.writableEnded) return;
    let rows: RawEventRow[];
    try {
      // sqlite rows are loose records; same narrowing convention as core/engine typed()
      rows = next.all(cursor) as unknown as RawEventRow[];
    } catch {
      stop();
      return;
    }
    for (const raw of rows) {
      cursor = raw.id;
      res.write(`id: ${raw.id}\nevent: domain\ndata: ${JSON.stringify(toEvent(raw))}\n\n`);
    }
    if (rows.length > 0) {
      lastWrite = Date.now();
    } else if (Date.now() - lastWrite >= KEEPALIVE_MS) {
      res.write(": keepalive\n\n");
      lastWrite = Date.now();
    }
  };

  const timer = setInterval(poll, POLL_MS);
  req.on("close", stop);
  res.on("close", stop);
  poll();
}
