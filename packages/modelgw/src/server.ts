import http from "node:http";
import { randomUUID } from "node:crypto";
import type { LedgerRecord } from "@mastrapi/core";
import type { AliasConfig, GwConfig } from "./config.ts";

export interface GwDeps {
  config: GwConfig;
  reload: () => GwConfig;
  recordLedger: (rec: LedgerRecord) => void;
  /** Extra routes (daemon admin API). Return true when the request was handled. */
  admin?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean | Promise<boolean>;
}

export interface Attribution {
  user?: string;
  channel?: string;
  purpose?: string;
  ticket?: string;
  assignment?: string;
}

interface OpenAiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

function parseAttribution(header: string | undefined): Attribution {
  if (!header) return {};
  try {
    const raw: unknown = JSON.parse(header);
    if (!raw || typeof raw !== "object") return {};
    const o = raw as Record<string, unknown>;
    const out: Attribution = {};
    for (const k of ["user", "channel", "purpose", "ticket", "assignment"] as const) {
      if (typeof o[k] === "string") out[k] = o[k] as string;
    }
    return out;
  } catch {
    return {};
  }
}

function costOf(alias: AliasConfig, usage: OpenAiUsage | null): number {
  if (alias.transport === "local" || !usage) return 0;
  const inTok = usage.prompt_tokens ?? 0;
  const outTok = usage.completion_tokens ?? 0;
  return (inTok * (alias.cost_per_1k_in ?? 0) + outTok * (alias.cost_per_1k_out ?? 0)) / 1000;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => resolve(Buffer.concat(chunks)));
  req.on("error", reject);
  return promise;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(text);
}

function usageFrom(obj: unknown): OpenAiUsage | null {
  if (!obj || typeof obj !== "object") return null;
  const u = (obj as Record<string, unknown>).usage;
  return u && typeof u === "object" ? (u as OpenAiUsage) : null;
}

function baseLedger(alias: AliasConfig, attr: Attribution, gwId: string, started: number): LedgerRecord {
  return {
    gw_request_id: gwId,
    ts: new Date().toISOString(),
    user: attr.user ?? null,
    channel: attr.channel ?? null,
    purpose: attr.purpose ?? "unattributed",
    ticket: attr.ticket ?? null,
    assignment: attr.assignment ?? null,
    provider: alias.transport,
    model_id: alias.model,
    model_class: alias.class,
    tokens_in: null,
    tokens_out: null,
    cache_read: null,
    reasoning: null,
    transport: alias.transport,
    status: "ok",
    latency_ms: Math.round(performance.now() - started),
    http_status: null,
    cost: 0,
  };
}

async function handleChatCompletions(req: http.IncomingMessage, res: http.ServerResponse, deps: GwDeps, bodyBuf: Buffer): Promise<void> {
  const started = performance.now();
  const gwId = `gw_${randomUUID().slice(0, 12)}`;
  const attr = parseAttribution(req.headers["x-mastrap-attribution"] as string | undefined);

  let body: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(bodyBuf.toString("utf8"));
    if (!raw || typeof raw !== "object") throw new Error("body not an object");
    body = raw as Record<string, unknown>;
  } catch {
    json(res, 400, { error: { message: "invalid JSON body" } });
    return;
  }

  const aliasKey = typeof body.model === "string" && deps.config.aliases[body.model] ? body.model : deps.config.default_alias;
  const alias = deps.config.aliases[aliasKey];
  if (!alias) {
    json(res, 404, { error: { message: `no alias configured for model "${String(body.model)}"` } });
    return;
  }
  // metering choke point (DESIGN §3.1): unknown models fall to default alias, never passthrough.

  const forwarded = { ...body, model: alias.model };
  const streaming = body.stream === true;
  if (streaming) {
    (forwarded as Record<string, unknown>).stream_options = { include_usage: true };
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${alias.base.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${alias.key}` },
      body: JSON.stringify(forwarded),
      signal: AbortSignal.timeout(streaming ? 10 * 60_000 : 5 * 60_000),
    });
  } catch (err) {
    const rec = baseLedger(alias, attr, gwId, started);
    rec.status = "transport_error";
    deps.recordLedger(rec);
    json(res, 502, { error: { message: `upstream unreachable: ${String((err as Error).message ?? err)}` } });
    return;
  }

  if (!upstream.ok) {
    const text = await upstream.text();
    const rec = baseLedger(alias, attr, gwId, started);
    rec.status = "error_http";
    rec.http_status = upstream.status;
    deps.recordLedger(rec);
    res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
    res.end(text);
    return;
  }

  if (!streaming) {
    const text = await upstream.text();
    const rec = baseLedger(alias, attr, gwId, started);
    rec.http_status = upstream.status;
    const usage = usageFrom(JSON.parse(text) as unknown);
    if (usage) {
      rec.tokens_in = usage.prompt_tokens ?? null;
      rec.tokens_out = usage.completion_tokens ?? null;
      rec.cache_read = usage.prompt_tokens_details?.cached_tokens ?? null;
      rec.reasoning = usage.completion_tokens_details?.reasoning_tokens ?? null;
      rec.cost = costOf(alias, usage);
    } else {
      rec.status = "ok_no_usage";
    }
    deps.recordLedger(rec);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(text);
    return;
  }

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-gw-request-id": gwId });
  let usage: OpenAiUsage | null = null;
  let streamStatus: LedgerRecord["status"] = "ok";
  try {
    const reader = upstream.body?.getReader();
    const decoder = new TextDecoder();
    let tail = "";
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
      tail = (tail + decoder.decode(value, { stream: true })).slice(-8192);
      // usage object may nest *_details one level
      const usageMatch = tail.match(/"usage":\s*(\{(?:[^{}]|\{[^{}]*\})+\})/);
      if (usageMatch) {
        try {
          usage = JSON.parse(usageMatch[1]) as OpenAiUsage;
        } catch {
          /* keep scanning */
        }
      }
    }
  } catch {
    streamStatus = "stream_error";
  } finally {
    const rec = baseLedger(alias, attr, gwId, started);
    rec.status = streamStatus === "ok" && !usage ? "ok_no_usage" : streamStatus;
    rec.http_status = upstream.status;
    if (usage) {
      rec.tokens_in = usage.prompt_tokens ?? null;
      rec.tokens_out = usage.completion_tokens ?? null;
      rec.cache_read = usage.prompt_tokens_details?.cached_tokens ?? null;
      rec.reasoning = usage.completion_tokens_details?.reasoning_tokens ?? null;
      rec.cost = costOf(alias, usage);
    }
    deps.recordLedger(rec);
    res.end();
  }
}

export function createGwServer(deps: GwDeps): http.Server {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://gw.local");
    if (req.method === "GET" && url.pathname === "/admin/health") {
      json(res, 200, { ok: true, aliases: Object.keys(deps.config.aliases) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/admin/reload") {
      deps.config = deps.reload();
      json(res, 200, { ok: true, aliases: Object.keys(deps.config.aliases) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      json(res, 200, {
        object: "list",
        data: Object.entries(deps.config.aliases).map(([id, a]) => ({
          id, object: "model", owned_by: `mastrapi-${a.transport}`, mastrapi: a,
        })),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      void readBody(req)
        .then((buf) => handleChatCompletions(req, res, deps, buf))
        .catch((err) => json(res, 500, { error: { message: String((err as Error).message ?? err) } }));
      return;
    }
    void Promise.resolve(deps.admin?.(req, res, url)).then((handled) => {
      if (!handled) json(res, 404, { error: { message: `no route ${req.method} ${url.pathname}` } });
    }).catch((err: unknown) => json(res, 500, { error: { message: String((err as Error).message ?? err) } }));
  });
}
