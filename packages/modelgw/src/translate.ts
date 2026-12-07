import { jsonSchema, type FinishReason, type ModelMessage, type Tool, type ToolSet } from "ai";
import type { LanguageModelUsage } from "ai";

/**
 * OpenAI wire ⇄ AI SDK translation.
 * pi (and any OpenAI-compatible client) talks wire-in/wire-out; the AI SDK
 * speaks its own message/tool model in between (DESIGN §3.1 metering choke point).
 */

export interface OpenAiToolCallSpec {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

export interface OpenAiToolSpec {
  type?: string;
  function?: { name?: string; description?: string; parameters?: unknown };
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null)
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("");
  }
  return "";
}

function parseArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return { __raw: raw };
  }
}

/** OpenAI messages[] → AI SDK ModelMessage[]; system messages hoist to the instructions option. */
export function toModelMessages(rawMessages: unknown[]): { messages: ModelMessage[]; system: string | undefined } {
  const messages: ModelMessage[] = [];
  const toolNames = new Map<string, string>();
  const systems: string[] = [];
  if (!Array.isArray(rawMessages)) return { messages, system: undefined };
  for (const item of rawMessages) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const role = m.role;
    if (role === "system" || role === "developer") {
      const text = textContent(m.content);
      if (text) systems.push(text);
    } else if (role === "user") {
      messages.push({ role: "user", content: textContent(m.content) });
    } else if (role === "assistant") {
      const parts: Array<{ type: "text"; text: string } | { type: "tool-call"; toolCallId: string; toolName: string; input: Record<string, unknown> }> = [];
      const text = textContent(m.content);
      if (text) parts.push({ type: "text", text });
      const calls = Array.isArray(m.tool_calls) ? (m.tool_calls as OpenAiToolCallSpec[]) : [];
      for (const call of calls) {
        const id = call.id ?? `call_${toolNames.size}`;
        const name = call.function?.name ?? "unknown";
        toolNames.set(id, name);
        parts.push({ type: "tool-call", toolCallId: id, toolName: name, input: parseArgs(call.function?.arguments) });
      }
      messages.push({ role: "assistant", content: parts });
    } else if (role === "tool") {
      const id = typeof m.tool_call_id === "string" ? m.tool_call_id : "unknown";
      messages.push({
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: id,
          toolName: toolNames.get(id) ?? (typeof m.name === "string" ? m.name : "unknown"),
          output: { type: "text", value: textContent(m.content) },
        }],
      });
    }
  }
  return { messages, system: systems.length > 0 ? systems.join("\n\n") : undefined };
}

/** OpenAI tools[] → AI SDK ToolSet (no execute: calls surface as tool-call parts, client executes). */
export function toToolSet(rawTools: unknown): ToolSet | undefined {
  if (!Array.isArray(rawTools) || rawTools.length === 0) return undefined;
  const set: Record<string, Tool> = {};
  for (const item of rawTools as OpenAiToolSpec[]) {
    const spec = item?.function;
    if (!spec?.name) continue;
    const schema = (spec.parameters ?? { type: "object" }) as Record<string, unknown>;
    set[spec.name] = {
      description: spec.description ?? "",
      inputSchema: jsonSchema(schema as Parameters<typeof jsonSchema>[0]),
    };
  }
  return Object.keys(set).length > 0 ? set : undefined;
}

export function toToolChoice(raw: unknown, hasTools: boolean): "auto" | "none" | "required" | { type: "tool"; toolName: string } | undefined {
  if (!hasTools) return undefined;
  if (raw === "none" || raw === "auto" || raw === "required") return raw;
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (o.type === "function") {
      const fn = o.function as Record<string, unknown> | undefined;
      if (typeof fn?.name === "string") return { type: "tool", toolName: fn.name };
    }
  }
  return "auto";
}

export function mapFinishReason(reason: FinishReason): string {
  switch (reason) {
    case "tool-calls": return "tool_calls";
    case "length": return "length";
    case "content-filter": return "content_filter";
    default: return "stop";
  }
}

export interface OpenAiUsageJson {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details: { cached_tokens: number };
  completion_tokens_details: { reasoning_tokens: number };
}

export function toOpenAiUsage(usage: LanguageModelUsage): OpenAiUsageJson {
  const prompt = usage.inputTokens ?? 0;
  const completion = usage.outputTokens ?? 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: usage.totalTokens ?? prompt + completion,
    prompt_tokens_details: { cached_tokens: usage.inputTokenDetails?.cacheReadTokens ?? 0 },
    completion_tokens_details: { reasoning_tokens: usage.outputTokenDetails?.reasoningTokens ?? 0 },
  };
}
