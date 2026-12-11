import type { IncomingMessage, ServerResponse } from "node:http";
import { principalOf, setPrincipal, type Principal } from "@mastrapi/core";

/** principals.json 的票面:`{ "<token>": { user, scope?, hard_cny?, soft_cny? } }`。传函数=热改不重启。 */
export interface PrincipalDef {
  user: string;
  /** panel=只能看面板;chat=可对话派单(默认);admin=全部 */
  scope?: "panel" | "chat" | "admin";
  /** 日预算硬顶(元):达到即模型调用 429 */
  hard_cny?: number;
  /** 日预算软线(元):越过当日报警一次 */
  soft_cny?: number;
}

export interface AuthGate {
  required: boolean;
  /** true=响应已发出,调用方必须立刻 return,不再走后续路由 */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
}

const SCOPE_RANK = { panel: 1, chat: 2, admin: 3 } as const;

/** health/auth/面板 HTML 已在 server 层豁免到这里;其余按 scope 等级卡。 */
function rankOfPath(path: string): number {
  if (path === "/panel" || path.startsWith("/panel/")) return 1;
  return 2; // 其余(模型端点/submit/chat/wiki/插件路由)至少 chat 级
}

/**
 * Bearer/cookie 鉴权闸(M9 起为多票面):
 * - `MASTRAPI_TOKEN` 共享票 → legacy Principal(user=local,有全部访问、**不覆盖自报归因**,存量零变化)
 * - `principals.json` 具名票 → Principal{user,scope,预算}:归因以票面为准(自报 header 无效),
 *   scope 卡访问面,hard_cny 由 chat 路由执法(429),soft_cny 由 ledger 收口处报警。
 * - POST /v1/auth {token} 换 httpOnly cookie(面板/SSE 用,EventSource 不能带 header)
 * - GET /v1/auth/check {required, ok, user?} 无鉴权(bootstrap 用,不回显 token)
 */
export function makeAuthGate(token: string | undefined, principals: () => Record<string, PrincipalDef> = () => ({})): AuthGate {
  const cookieName = "mastrapi_token=";
  const present = (req: IncomingMessage): string | undefined => {
    const h = req.headers.authorization;
    if (h?.startsWith("Bearer ")) return h.slice(7);
    const c = (req.headers.cookie ?? "").match(/(?:^|;\s*)mastrapi_token=([^;]*)/);
    return c ? safeDecode(c[1]) : undefined;
  };
  const resolve = (t: string | undefined): Principal | undefined => {
    if (!t) return undefined;
    if (token && t === token) return { user: "local", scope: "admin", legacy: true };
    const def = principals()[t];
    if (!def) return undefined;
    return { user: def.user, scope: def.scope ?? "chat", hardCny: def.hard_cny, softCny: def.soft_cny };
  };
  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  return {
    get required() {
      return (token !== undefined && token !== "") || Object.keys(principals()).length > 0;
    },
    handle(req, res, url): boolean {
      const p = resolve(present(req));
      if (url.pathname === "/v1/auth/check") {
        json(res, 200, { required: this.required, ok: !this.required || p !== undefined, ...(p ? { user: p.user } : {}) });
        return true;
      }
      if (url.pathname === "/v1/auth" && req.method === "POST") {
        const done = (buf: Buffer): void => {
          let t = "";
          try {
            t = String((JSON.parse(buf.toString("utf8")) as { token?: unknown }).token ?? "");
          } catch {
            /* 非法体按错 token 处理 */
          }
          const hit = resolve(t);
          if (hit) {
            res.writeHead(200, {
              "content-type": "application/json",
              "set-cookie": `${cookieName}${encodeURIComponent(t)}; Path=/; HttpOnly; SameSite=Strict`,
            });
            res.end(JSON.stringify({ ok: true, user: hit.user, scope: hit.scope }));
          } else {
            json(res, 401, { error: "bad token" });
          }
        };
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => done(Buffer.concat(chunks)));
        req.on("error", () => json(res, 400, { error: "body read failed" }));
        return true;
      }
      if (!this.required) return false;
      if (!p) {
        json(res, 401, { error: "unauthorized", hint: "Authorization: Bearer <token> 或先 POST /v1/auth 换 cookie" });
        return true;
      }
      if (SCOPE_RANK[p.scope] < rankOfPath(url.pathname)) {
        json(res, 403, { error: `scope "${p.scope}" cannot access this surface` });
        return true;
      }
      setPrincipal(req, p);
      return false;
    },
  };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export { principalOf, type Principal };
