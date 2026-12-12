import type http from "node:http";
import { randomUUID } from "node:crypto";
import { APICallError, generateText, streamText, type LanguageModel } from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { principalOf, type LedgerRecord } from "@mastrapi/core";
import type { AliasConfig, GwConfig } from "./config.ts";
import { mapFinishReason, toModelMessages, toOpenAiUsage, toToolChoice, toToolSet, type OpenAiUsageJson } from "./translate.ts";

export interface Attribution {
  user?: string;
  channel?: string;
  purpose?: string;
  ticket?: string;
  assignment?: string;
}

export interface ChatDeps {
  config: GwConfig;
  recordLedger: (rec: LedgerRecord) => void;
  /** M9 执法依赖:某人今日累计成本(元)。给了才可能触发 hard 预算拒单。 */
  dayCost?: (user: string) => number;
  /** M12 票级硬顶:传票 id,超限返回拒因(429),未超返回 null。 */
  ticketOverBudget?: (ticket: string) => string | null;
}

const modelCache = new Map<string, LanguageModel>();

function modelFor(key: string, alias: AliasConfig): LanguageModel {
  const ck = `${alias.provider ?? "openai-compatible"}|${alias.base}|${alias.key}|${alias.model}`;
  let model = modelCache.get(ck);
  if (!model) {
    model = alias.provider === "anthropic"
      ? createAnthropic({ apiKey: alias.key, ...(alias.base ? { baseURL: alias.base } : {}) })(alias.model)
      : createOpenAICompatible({ name: `gw-${key}`, baseURL: alias.base, apiKey: alias.key, includeUsage: true })(alias.model);
    modelCache.set(ck, model);
  }
  return model;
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

function baseLedger(alias: AliasConfig, attr: Attribution, gwId: string, started: number, modelId: string): LedgerRecord {
  return {
    gw_request_id: gwId,
    ts: new Date().toISOString(),
    user: attr.user ?? null,
    channel: attr.channel ?? null,
    purpose: attr.purpose ?? null,
    ticket: attr.ticket ?? null,
    assignment: attr.assignment ?? null,
    provider: alias.provider ?? "openai-compatible",
    model_id: modelId,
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

function costOf(alias: AliasConfig, usage: OpenAiUsageJson | null): number {
  if (!usage) return 0;
  return (alias.cost_per_1k_in ?? 0) * (usage.prompt_tokens / 1000)
    + (alias.cost_per_1k_out ?? 0) * (usage.completion_tokens / 1000);
}

function fillUsage(rec: LedgerRecord, usage: OpenAiUsageJson | null, alias: AliasConfig): void {
  if (!usage) {
    rec.status = "ok_no_usage";
    return;
  }
  rec.tokens_in = usage.prompt_tokens;
  rec.tokens_out = usage.completion_tokens;
  rec.cache_read = usage.prompt_tokens_details.cached_tokens;
  rec.reasoning = usage.completion_tokens_details.reasoning_tokens;
  rec.cost = costOf(alias, usage);
}

function sse(res: http.ServerResponse, obj: unknown): void {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

const numOpt = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

export function chatRoute(deps: ChatDeps) {
  return (req: http.IncomingMessage, res: http.ServerResponse, bodyBuf: Buffer): Promise<void> => {
    const started = performance.now();
    const gwId = `gw_${randomUUID().slice(0, 12)}`;
    return runChat(deps, bodyBuf, gwId, started, req, res);
  };
}

async function runChat(deps: ChatDeps, bodyBuf: Buffer, gwId: string, started: number, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let body: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(bodyBuf.toString("utf8"));
    if (!raw || typeof raw !== "object") throw new Error("body not an object");
    body = raw as Record<string, unknown>;
  } catch {
    return sendError(res, 400, "invalid JSON body");
  }
  const attr = parseAttribution(req.headers["x-mastrap-attribution"] as string | undefined);
  // M9:具名票=已验证归因(自报 header 作废);legacy 共享票维持自报,存量零变化。硬预算在派单前执法。
  const principal = principalOf(req);
  if (principal && !principal.legacy) attr.user = principal.user;
  if (principal?.hardCny !== undefined && deps.dayCost) {
    const used = deps.dayCost(principal.user);
    if (used >= principal.hardCny) return sendError(res, 429, `日预算耗尽:${principal.user} 已用 ${used.toFixed(4)} ≥ ${principal.hardCny} 元(本地零点重置)`);
  }
  // M12 票级硬顶:排障票的调用/token 上限在转发前执法(§36 停止条件③,宿主裁决非模型自觉)。
  if (attr.ticket && deps.ticketOverBudget) {
    const over = deps.ticketOverBudget(attr.ticket);
    if (over) return sendError(res, 429, over);
  }
  const aliasKey = typeof body.model === "string" && deps.config.aliases[body.model] ? body.model : deps.config.default_alias;
  const alias = deps.config.aliases[aliasKey];
  if (!alias) return sendError(res, 404, `no alias configured for model "${String(body.model)}"`);
  // metering choke point: unknown models fall to default alias, never passthrough

  const { messages, system } = toModelMessages(Array.isArray(body.messages) ? body.messages : []);
  const tools = toToolSet(body.tools);
  const toolChoice = toToolChoice(body.tool_choice, tools !== undefined);
  const streaming = body.stream === true;
  const includeUsage = (body.stream_options as Record<string, unknown> | undefined)?.include_usage === true;

  const closeCtrl = new AbortController();
  res.on("close", () => closeCtrl.abort());
  const abortSignal = AbortSignal.any([AbortSignal.timeout(streaming ? 600_000 : 300_000), closeCtrl.signal]);

  const callOptions = {
    model: modelFor(aliasKey, alias),
    messages,
    abortSignal,
    ...(system !== undefined ? { instructions: system } : {}),
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(numOpt(body.temperature) !== undefined ? { temperature: body.temperature as number } : {}),
    ...(numOpt(body.top_p) !== undefined ? { topP: body.top_p as number } : {}),
    ...(numOpt(body.max_tokens) !== undefined ? { maxOutputTokens: body.max_tokens as number } : {}),
    ...(Array.isArray(body.stop) || typeof body.stop === "string"
      ? { stopSequences: Array.isArray(body.stop) ? (body.stop as unknown[]).filter((s): s is string => typeof s === "string") : [body.stop as string] }
      : {}),
  };

  if (!streaming) {
    try {
      const r = await generateText(callOptions);
      const usage = toOpenAiUsage(await Promise.resolve(r.usage));
      const toolCalls = r.toolCalls;
      const rec = baseLedger(alias, attr, gwId, started, alias.model);
      rec.status = "ok";
      rec.http_status = 200;
      fillUsage(rec, usage, alias);
      deps.recordLedger(rec);
      res.writeHead(200, { "content-type": "application/json", "x-gw-request-id": gwId });
      res.end(JSON.stringify({
        id: gwId,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: alias.model,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: r.text || (toolCalls.length > 0 ? null : ""),
            ...(toolCalls.length > 0
              ? { tool_calls: toolCalls.map((c) => ({ id: c.toolCallId, type: "function", function: { name: c.toolName, arguments: JSON.stringify(c.input ?? {}) } })) }
              : {}),
          },
          finish_reason: mapFinishReason(await Promise.resolve(r.finishReason)),
        }],
        usage,
      }));
    } catch (err) {
      const rec = baseLedger(alias, attr, gwId, started, alias.model);
      let status = 502;
      if (err instanceof APICallError && typeof err.statusCode === "number") {
        status = err.statusCode;
        rec.status = "error_http";
        rec.http_status = err.statusCode;
      } else {
        rec.status = "transport_error";
      }
      deps.recordLedger(rec);
      sendError(res, status, String((err as Error)?.message ?? err));
    }
    return;
  }

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-gw-request-id": gwId });
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta: Record<string, unknown>, finish?: string): unknown => ({
    id: gwId, object: "chat.completion.chunk", created, model: alias.model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  });
  let streamStatus: LedgerRecord["status"] = "ok";
  let streamError: string | null = null;
  let toolIndex = 0;
  sse(res, chunk({ role: "assistant", content: "" }));
  try {
    const result = streamText(callOptions);
    for await (const part of result.stream) {
      if (part.type === "text-delta") sse(res, chunk({ content: part.text }));
      else if (part.type === "reasoning-delta") sse(res, chunk({ reasoning_content: part.text }));
      else if (part.type === "tool-call") {
        sse(res, chunk({
          tool_calls: [{
            index: toolIndex++, id: part.toolCallId, type: "function",
            function: { name: part.toolName, arguments: JSON.stringify(part.input ?? {}) },
          }],
        }));
      } else if (part.type === "error") {
        streamStatus = "stream_error";
        streamError = String(part.error ?? "stream error");
      }
    }
    let usage: OpenAiUsageJson | null = null;
    let finish = "stop";
    try {
      usage = toOpenAiUsage(await result.totalUsage);
      finish = mapFinishReason(await result.finishReason);
    } catch (err) {
      if (streamStatus === "ok") {
        streamStatus = "stream_error";
        streamError = String((err as Error)?.message ?? err);
      }
    }
    if (streamStatus === "ok") {
      sse(res, chunk({}, finish === "tool_calls" && toolIndex > 0 ? "tool_calls" : finish));
    } else {
      sse(res, { error: { message: streamError ?? "stream error" } });
    }
    if (usage && includeUsage) {
      sse(res, { id: gwId, object: "chat.completion.chunk", created, model: alias.model, choices: [], usage });
    }
    const rec = baseLedger(alias, attr, gwId, started, alias.model);
    rec.http_status = 200;
    if (usage) {
      fillUsage(rec, usage, alias);
      rec.status = streamStatus;
    } else {
      rec.status = streamStatus === "ok" ? "ok_no_usage" : streamStatus;
    }
    deps.recordLedger(rec);
  } catch (err) {
    sse(res, { error: { message: String((err as Error)?.message ?? err) } });
    const rec = baseLedger(alias, attr, gwId, started, alias.model);
    rec.status = "stream_error";
    rec.http_status = 200;
    deps.recordLedger(rec);
  } finally {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

function sendError(res: http.ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message, type: "gw_error" } }));
}
