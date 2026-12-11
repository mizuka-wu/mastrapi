import type { DatabaseSync } from "node:sqlite";
import { Agent } from "@mastra/core/agent";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ModelMessage } from "ai";
import type { Engine } from "@mastrapi/core";
import { RouterStore, type RouterMessage } from "./store.ts";
import { createRouterTools, type ExecToolBus, type ToolAuditEntry } from "./tools.ts";

const INSTRUCTIONS = `You are mastrapi Router, the front desk of a personal agent system.

Rules:
- You NEVER execute work yourself. Any request to do work (write code, modify files, analyze, research) goes through submit_task; a worker runs it in the background.
- Questions about tasks/usage (status, history) → answer from task_status tool results.
- Questions about hosted projects (what a repo does, module responsibilities, "哪个项目做过 X") → wiki_search; answer from hits when the wiki covers it, only submit_task for real work.
- After submit_task, reply with the ticket id and one line about what happens next.
- Reply in the user's language (usually Chinese). Be terse. No pleasantries.`;

/** Appended only when worker-type plugins registered exec providers (remote_exec exists). */
const EXEC_RULES = `
- Cheap self-contained computation (math, data crunching, transforms, one-off scripted checks) → remote_exec (sandboxed JS, no worker). Never submit_task for those.`;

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
  /** exec providers registered by worker-type ext plugins; remote_exec tool appears only when non-empty */
  execs?: ExecToolBus;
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
    // wiki 目录盘点直接进 instructions:"有哪些托管项目"零 token 直答,也省掉盘点型 wiki_search
    const inv = this.opts.engine.wiki.tree();
    const inventory = inv.length > 0 ? `\nHosted project wikis already generated (answer directly from this list, no search needed for the mere count/roster): ${inv.map((r) => `${r.repo} (${r.pages.length} pages)`).join(", ")}.` : "";
    const agent = new Agent({
      id: "mastrapi-router",
      name: "mastrapi-router",
      instructions: (this.opts.execs && this.opts.execs.list().length > 0 ? INSTRUCTIONS + EXEC_RULES : INSTRUCTIONS) + inventory,
      model: provider(alias),
      tools: createRouterTools(this.opts.engine, ctx.user, ctx.channel, audit, this.opts.execs),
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
