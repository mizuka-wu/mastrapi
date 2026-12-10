import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { Engine } from "@mastrapi/core";

export interface ToolAuditEntry {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

/**
 * Structural view of @mastrapi/ext's ExecRegistry — remote-compute providers registered
 * by worker-type plugins. Narrow on purpose: router stays free of an ext dependency.
 */
export interface ExecToolLike {
  name: string;
  run(input: { code: string; args?: unknown; timeoutMs?: number }): Promise<{ ok: boolean; output?: string; logs?: string[]; error?: string }>;
}
export interface ExecToolBus {
  list(): { name: string }[];
  get(name?: string): ExecToolLike | undefined;
}

/**
 * Router toolset: the router never executes work itself, it dispatches through the engine.
 * `audit` collects every call (with args + result) for the /v1/chat response and event trail.
 * remote_exec is added only when worker-type plugins have registered exec providers.
 * 返回统一 Record 类型:条件工具的联合返回在 exactOptionalPropertyTypes 下会膨胀出
 * `key?: undefined` 臂,mastra ToolsInput 拒收。
 */
export function createRouterTools(
  engine: Engine,
  user: string,
  channel: string,
  audit: ToolAuditEntry[],
  execs?: ExecToolBus,
): Record<string, any> {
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

  // 显式两分支:合并成一条会让 remote_exec 带上 undefined 键,mastra ToolsInput 不接受
  if (execs && execs.list().length > 0) {
    return { submit_task: submitTask, task_status: taskStatus, wiki_search: wikiSearch, remote_exec: buildRemoteExec(execs, audit) };
  }
  return { submit_task: submitTask, task_status: taskStatus, wiki_search: wikiSearch };
}

function buildRemoteExec(execs: ExecToolBus, audit: ToolAuditEntry[]) {
  const names = execs.list().map((x) => x.name);
  return createTool({
    id: "remote_exec",
    description: `Run a self-contained JS snippet on a remote code-mode sandbox instead of spawning a worker. Use for cheap computation (math, data transforms, format conversion, quick scripted checks) — costs no worker. The code is an async function body; the JSON value in \`args\` is available inside it; return the result.`,
    inputSchema: z.object({
      code: z.string().describe("JS function body; may reference \`args\`; must return the result"),
      args: z.unknown().optional().describe("JSON value passed to the snippet as \`args\`"),
      provider: z.string().optional().describe(`sandbox provider; default "${names[0]}"`),
    }),
    execute: async ({ code, args, provider }) => {
      let result: unknown;
      const p = execs.get(provider);
      if (!p) {
        result = { error: `no exec provider "${provider ?? "(default)"}"; available: ${execs.list().map((x) => x.name).join(", ") || "none"}` };
      } else {
        const r = await p.run({ code, args, timeoutMs: 60_000 });
        result = r.ok ? { output: r.output, logs: r.logs ?? [] } : { error: r.error, logs: r.logs ?? [] };
      }
      audit.push({ tool: "remote_exec", args: { provider, code }, result });
      return result;
    },
  });
}
