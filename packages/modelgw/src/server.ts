import http from "node:http";
import type { LedgerRecord } from "@mastrapi/core";
import type { GwConfig } from "./config.ts";
import { chatRoute } from "./chat.ts";

export type { Attribution } from "./chat.ts";

import type { AuthGate } from "./auth.ts";

export interface GwDeps {
  config: GwConfig;
  reload: () => GwConfig;
  recordLedger: (rec: LedgerRecord) => void;
  /** M9 hard-budget enforcement input (see ChatDeps). */
  dayCost?: (user: string) => number;
  /** M12 票级硬顶 enforcement input (see ChatDeps). */
  ticketOverBudget?: (ticket: string) => string | null;
  /** Extra routes (daemon admin API). Return true when the request was handled. */
  admin?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean | Promise<boolean>;
  /** Optional static-Bearer gate covering every route except /admin/health (model endpoints included — an open gateway invites token burn). */
  auth?: AuthGate;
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
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createGwServer(deps: GwDeps): http.Server {
  const chat = chatRoute(deps);
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://gw.local");
    // 鉴权闸覆盖除 health 与入口页 HTML 外的一切(含 /v1/chat/completions——模型端点漏闸=白嫖烧钱)。
    // 入口页豁免才可能弹 token 层:页面本身零数据,数据全走被闸住的 API/SSE。
    const exempt =
      url.pathname === "/admin/health" ||
      (req.method === "GET" && (url.pathname === "/panel" || url.pathname === "/panel/" || url.pathname === "/panel/index.html" || url.pathname === "/favicon.ico"));
    if (!exempt && deps.auth?.handle(req, res, url)) return;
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
          id, object: "model", owned_by: `mastrapi-${a.provider ?? "openai-compatible"}`, mastrapi: a,
        })),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      void readBody(req)
        .then((buf) => chat(req, res, buf))
        .catch((err: unknown) => json(res, 500, { error: { message: String((err as Error).message ?? err) } }));
      return;
    }
    void Promise.resolve(deps.admin?.(req, res, url)).then((handled) => {
      if (!handled) json(res, 404, { error: { message: `no route ${req.method} ${url.pathname}` } });
    }).catch((err: unknown) => json(res, 500, { error: { message: String((err as Error).message ?? err) } }));
  });
}
