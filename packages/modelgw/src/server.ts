import http from "node:http";
import type { LedgerRecord } from "@mastrapi/core";
import type { GwConfig } from "./config.ts";
import { chatRoute } from "./chat.ts";

export type { Attribution } from "./chat.ts";

export interface GwDeps {
  config: GwConfig;
  reload: () => GwConfig;
  recordLedger: (rec: LedgerRecord) => void;
  /** Extra routes (daemon admin API). Return true when the request was handled. */
  admin?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean | Promise<boolean>;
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
