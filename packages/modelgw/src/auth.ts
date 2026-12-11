import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * 共享静态 Bearer 面(MASTRAPI_TOKEN 启用;未设=完全关闭,默认行为零变化)。
 * - `Authorization: Bearer <t>` 或 `mastrapi_token` cookie 二选一
 * - POST /v1/auth {token} 换 httpOnly cookie(面板/SSE 用,EventSource 不能带 header)
 * - GET /v1/auth/check {required, ok} 无鉴权(页面 bootstrap 用,不泄露 token 本身)
 * 归因(user×channel)仍是责任划分;这里是访问控制,两者正交。
 */
export interface AuthGate {
  required: boolean;
  /** true=响应已发出,调用方必须立刻 return,不再走后续路由 */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
}

export function makeAuthGate(token: string | undefined): AuthGate {
  const required = token !== undefined && token !== "";
  const cookieName = "mastrapi_token=";
  const headerOk = (req: IncomingMessage): boolean => req.headers.authorization === `Bearer ${token}`;
  const cookieOk = (req: IncomingMessage): boolean =>
    (req.headers.cookie ?? "").split(/;\s*/).some((c) => c === cookieName + encodeURIComponent(token ?? ""));
  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  return {
    required,
    handle(req, res, url): boolean {
      if (url.pathname === "/v1/auth/check") {
        json(res, 200, { required, ok: !required || headerOk(req) || cookieOk(req) });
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
          if (required && t === token) {
            res.writeHead(200, {
              "content-type": "application/json",
              "set-cookie": `${cookieName}${encodeURIComponent(token!)}; Path=/; HttpOnly; SameSite=Strict`,
            });
            res.end('{"ok":true}');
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
      if (!required || headerOk(req) || cookieOk(req)) return false;
      json(res, 401, { error: "unauthorized", hint: "Authorization: Bearer <MASTRAPI_TOKEN> 或先 POST /v1/auth 换 cookie" });
      return true;
    },
  };
}
