import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { Engine } from "@mastrapi/core";

export interface ToolAuditEntry {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

/**
 * Router toolset: the router never executes work itself, it dispatches through the engine.
 * `audit` collects every call (with args + result) for the /v1/chat response and event trail.
 */
export function createRouterTools(engine: Engine, user: string, channel: string, audit: ToolAuditEntry[]) {
  const submitTask = createTool({
    id: "submit_task",
    description:
      "Submit a real work task to a background worker. Use for ANY request that asks to DO work (write/modify code, analyze, generate files, research). The worker runs in an isolated directory. Returns the ticket id.",
    inputSchema: z.object({
      text: z.string().describe("Self-contained task brief for the worker; the worker sees nothing else"),
      alias: z.string().optional().describe("Optional model alias override (e.g. scout/cheap); default worker"),
    }),
    execute: async ({ text, alias }) => {
      const r = engine.submit({ text, user, channel, alias });
      const result = { ticket_id: r.ticketId, assignment_id: r.assignmentId, status: "queued" };
      audit.push({ tool: "submit_task", args: { text, alias }, result });
      return result;
    },
  });

  const taskStatus = createTool({
    id: "task_status",
    description:
      "Check task status. With ticket_id: full detail (stage timeline, assignments, token usage, report). Without: the latest tasks.",
    inputSchema: z.object({
      ticket_id: z.string().optional().describe("Ticket id like tkt_xxx"),
    }),
    execute: async ({ ticket_id }) => {
      let result: unknown;
      if (ticket_id) {
        const s = engine.ticketShow(ticket_id);
        result = s.ticket
          ? {
              ticket: {
                id: s.ticket.id,
                stage: s.ticket.stage,
                title: s.ticket.title,
                user: s.ticket.user,
                channel: s.ticket.channel,
                model_alias: s.ticket.model_alias,
              },
              timeline: s.timeline.map((t) => ({ stage: t.stage, ts: t.ts, note: t.note })),
              assignments: s.assignments.map((a) => ({
                id: a.id,
                status: a.status,
                tokens_in: a.tokens_in,
                tokens_out: a.tokens_out,
                error: a.error,
              })),
              usage: s.usage,
              report: s.ticket.report ?? null,
            }
          : { error: `no ticket ${ticket_id}` };
      } else {
        result = {
          tickets: engine.listTickets().slice(0, 10).map((t) => ({
            id: t.id,
            stage: t.stage,
            title: t.title,
            user: t.user,
            channel: t.channel,
          })),
        };
      }
      audit.push({ tool: "task_status", args: { ticket_id }, result });
      return result;
    },
  });

  const wikiSearch = createTool({
    id: "wiki_search",
    description:
      "Search the generated project wikis (deepwiki output over hosted repos). Use for ANY question about hosted projects: what a repo does, module responsibilities, architecture, '哪个项目做过 X'. Answers come free — do NOT submit_task for questions this tool can answer.",
    inputSchema: z.object({
      query: z.string().describe("Keywords (Chinese or English); multi-word = AND"),
      repo: z.string().optional().describe("Optional repo name filter"),
    }),
    execute: async ({ query, repo }) => {
      const result = { hits: engine.wiki.search(query, { repo, limit: 8 }) };
      audit.push({ tool: "wiki_search", args: { query, repo }, result });
      return result;
    },
  });

  return { submit_task: submitTask, task_status: taskStatus, wiki_search: wikiSearch };
}
