#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * mastrapi MCP 门面(stdio)。工具面瘦身原则:只开少量门面工具——
 * 派单 submit_task / 查询 task_status / 项目检索 wiki_search / 只读台账 usage_query,
 * 全部转发给 daemon HTTP(§32.1 受控扩展:加件须同步登记表)。
 * 平台的其余能力走 `mastrapi` CLI(零 schema token);这里只给 MCP 系客户端一个窄门。
 * daemon 地址:MASTRAPI_URL(默认 http://127.0.0.1:3470/v1);归属:MASTRAPI_MCP_USER/CHANNEL。
 */
const BASE = (process.env.MASTRAPI_URL ?? "http://127.0.0.1:3470/v1").replace(/\/+$/, "");
const DEFAULT_USER = process.env.MASTRAPI_MCP_USER ?? "mcp";
const DEFAULT_CHANNEL = process.env.MASTRAPI_MCP_CHANNEL ?? "mcp";

const TOKEN = process.env.MASTRAPI_TOKEN ?? "";

async function api(pathname: string, init?: RequestInit): Promise<unknown> {
  if (TOKEN) init = { ...init, headers: { ...(init?.headers ?? {}), authorization: `Bearer ${TOKEN}` } };
  const res = await fetch(BASE + pathname, init).catch((e) => {
    throw new Error(`daemon 不可达(${BASE}): ${String(e)}`);
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${res.status} ${String(data.error ?? JSON.stringify(data)).slice(0, 200)}`);
  return data;
}

const post = (pathname: string, body: unknown) =>
  api(pathname, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const ok = (payload: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] });
const err = (e: unknown) => ({
  content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
  isError: true,
});

const server = new McpServer({ name: "mastrapi", version: "0.1.0" });

server.registerTool(
  "submit_task",
  {
    title: "提交任务",
    description:
      "Submit a real work task to a mastrapi background worker (isolated dir, metered, auditable). The worker sees ONLY this brief — make it self-contained. Returns ticket id.",
    inputSchema: {
      text: z.string().describe("Self-contained task brief"),
      user: z.string().optional().describe(`Audit user (default ${DEFAULT_USER})`),
      channel: z.string().optional().describe(`Audit channel (default ${DEFAULT_CHANNEL})`),
      alias: z.string().optional().describe("Optional model alias override (scout/cheap/worker)"),
      sandbox: z.boolean().optional().describe("Run in L1 VM sandbox (untrusted code)"),
    },
  },
  async ({ text, user, channel, alias, sandbox }) => {
    try {
      return ok(
        await post("/admin/submit", {
          text,
          user: user ?? DEFAULT_USER,
          channel: channel ?? DEFAULT_CHANNEL,
          alias,
          envTier: sandbox ? "l1" : undefined,
        }),
      );
    } catch (e) {
      return err(e);
    }
  },
);

server.registerTool(
  "task_status",
  {
    title: "查询任务",
    description: "Check task status. With ticket_id: full detail (stage timeline, assignments, token usage, report). Without: latest tickets.",
    inputSchema: {
      ticket_id: z.string().optional().describe("Ticket id like tkt_xxx"),
    },
  },
  async ({ ticket_id }) => {
    try {
      return ok(
        ticket_id
          ? await api("/admin/ticket?" + new URLSearchParams({ id: ticket_id }))
          : await api("/admin/tickets"),
      );
    } catch (e) {
      return err(e);
    }
  },
);

server.registerTool(
  "usage_query",
  {
    title: "查询用量台账",
    description:
      "Query the token/cost ledger (user × channel × purpose × model_class × transport). With your chat-scope token you only see your own rows; admin-scope tokens may pass user= to inspect that principal. Use for 'this week cost / which purpose burns tokens'.",
    inputSchema: {
      user: z.string().optional().describe("Admin-only: filter one principal"),
    },
  },
  async ({ user }) => {
    try {
      const qs = user ? "?user=" + encodeURIComponent(user) : "";
      return ok(await api("/usage" + qs));
    } catch (e) {
      return err(e);
    }
  },
);

server.registerTool(
  "wiki_search",
  {
    title: "检索项目 wiki",
    description:
      "Search generated project wikis (deepwiki output over hosted repos) — what a repo does, module responsibilities, architecture, '哪个项目做过 X'. Chinese substrings work. Hit fields include repo+path; read the page via CLI `mastrapi wiki --page repo/path` or GET /v1/wiki/page.",
    inputSchema: {
      query: z.string().describe("Keywords (Chinese or English); multi-word = AND"),
      repo: z.string().optional().describe("Optional repo name filter"),
    },
  },
  async ({ query, repo }) => {
    try {
      const qs = new URLSearchParams({ q: query });
      if (repo) qs.set("repo", repo);
      return ok(await api("/wiki/search?" + qs));
    } catch (e) {
      return err(e);
    }
  },
);

await server.connect(new StdioServerTransport());
