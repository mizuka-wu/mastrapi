import type { DatabaseSync } from "node:sqlite";
import { Agent } from "@mastra/core/agent";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ModelMessage } from "ai";
import type { Engine } from "@mastrapi/core";
import { RouterStore, type RouterMessage } from "./store.ts";
import { createRouterTools, type ToolAuditEntry } from "./tools.ts";

const INSTRUCTIONS = `You are mastrapi Router, the front desk of a personal agent system.

Rules:
- You NEVER execute work yourself. Any request to do work (write code, modify files, analyze, research) goes through submit_task; a worker runs it in the background.
- Questions about tasks/usage (status, history) → answer from task_status tool results.
- Questions about hosted projects (what a repo does, module responsibilities, "哪个项目做过 X") → wiki_search; answer from hits when the wiki covers it, only submit_task for real work.
- After submit_task, reply with the ticket id and one line about what happens next.
- Reply in the user's language (usually Chinese). Be terse. No pleasantries.`;

export interface ChatContext {
  session: string;
  user: string;
  channel: string;
}

export interface ChatReply {
  session: string;
  reply: string;
  tickets: string[];
  toolCalls: ToolAuditEntry[];
}

export interface RouterOptions {
  engine: Engine;
  db: DatabaseSync;
  /** Gateway base, e.g. http://127.0.0.1:3470/v1 — router model calls go through our own gw, metered like everything else. */
  gwBaseUrl: string;
  alias?: string;
  maxSteps?: number;
  historyLimit?: number;
}

export class Router {
  private store: RouterStore;
  private opts: RouterOptions;

  constructor(opts: RouterOptions) {
    this.opts = opts;
    this.store = new RouterStore(opts.db);
  }

  history(session: string): RouterMessage[] {
    return this.store.history(session, this.opts.historyLimit ?? 30);
  }

  async chat(ctx: ChatContext, text: string): Promise<ChatReply> {
    const alias = this.opts.alias ?? "router";
    const provider = createOpenAICompatible({
      name: "mastrapi-gw",
      baseURL: this.opts.gwBaseUrl,
      apiKey: "mastrapi-router",
      headers: {
        "x-mastrap-attribution": JSON.stringify({ user: ctx.user, channel: ctx.channel, purpose: "router" }),
      },
    });
    const audit: ToolAuditEntry[] = [];
    const agent = new Agent({
      id: "mastrapi-router",
      name: "mastrapi-router",
      instructions: INSTRUCTIONS,
      model: provider(alias),
      tools: createRouterTools(this.opts.engine, ctx.user, ctx.channel, audit),
    });
    const messages: ModelMessage[] = [
      ...this.store.history(ctx.session, this.opts.historyLimit ?? 30).map((m): ModelMessage => ({
        role: m.role,
        content: m.content,
      })),
      { role: "user", content: text },
    ];
    const res = await agent.generate(messages, {
      maxSteps: this.opts.maxSteps ?? 8,
      modelSettings: { temperature: 0.2, maxOutputTokens: 1024 },
    });
    this.store.append(ctx.session, "user", text);
    this.store.append(ctx.session, "assistant", res.text);
    return {
      session: ctx.session,
      reply: res.text,
      tickets: audit
        .filter((a) => a.tool === "submit_task")
        .map((a) => (a.result as { ticket_id?: string }).ticket_id ?? ""),
      toolCalls: audit,
    };
  }
}
