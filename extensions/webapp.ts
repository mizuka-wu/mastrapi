import type { ServerResponse } from "node:http";
import { principalOf } from "@mastrapi/ext";
import type { ExtApi } from "@mastrapi/ext";

interface WebappConfig {
  /** 审计归属用户名(默认 webuser;渠道固定为 `web:<session>`) */
  user?: string;
}

const SESSION_RE = /^[\w.-]{1,64}$/;

/**
 * 默认 webapp 渠道:控制页即渠道,走的是和 QQ/飞书完全相同的标准面——
 * 入站 api.channel ingest(→ Router 对话,工单渠道 `web:<session>`,归属 webuser),
 * 出站 send() → 该 session 的 SSE 流(对话回复与 im_notify 任务报告同一通道)。
 * api.http 只为 web 提供两条自有路由(SSE 事件流 + 入站 POST),协议细节不出插件。
 */
export default function setup(api: ExtApi, config: WebappConfig): void {
  const user = config.user ?? "webuser";
  const subs = new Map<string, Set<ServerResponse>>();

  const pub = (target: string, obj: Record<string, unknown>): void => {
    for (const res of subs.get(target) ?? []) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };

  const ingest = api.channel({
    name: "web",
    send: async (target, text) => {
      pub(target, { kind: "message", text });
    },
  });

  const json = (res: ServerResponse, status: number, obj: Record<string, unknown>): true => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
    return true;
  };

  api.http({
    method: "GET",
    path: "events",
    handler: (req, res, url) => {
      const target = url.searchParams.get("session") ?? "";
      if (!SESSION_RE.test(target)) return json(res, 400, { error: "session required ([\\w.-]{1,64})" });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify({ kind: "hello", target })}\n\n`);
      let set = subs.get(target);
      if (!set) subs.set(target, (set = new Set()));
      set.add(res);
      const ka = setInterval(() => res.write(": ka\n\n"), 20_000);
      req.on("close", () => {
        clearInterval(ka);
        set.delete(res);
        if (set.size === 0) subs.delete(target);
      });
      return true;
    },
  });

  api.http({
    method: "POST",
    path: "inbound",
    handler: async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      let body: { session?: unknown; text?: unknown };
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        return json(res, 400, { error: "json body required" });
      }
      const session = typeof body.session === "string" ? body.session : "";
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!SESSION_RE.test(session) || !text) return json(res, 400, { error: "session + text required" });
      json(res, 202, { accepted: true });
      // 回复与任务报告都经 send() 落回该 session 的 SSE,这里不阻塞等 Router
      // M9:登录过具名票的浏览器以票面身份归因(验证值);未登录/legacy 维持配置声明值
      void ingest({ target: session, user: principalOf(req)?.user ?? user, text }).catch((e) => console.error("webapp ingest:", e));
      return true;
    },
  });

  api.onStop(() => {
    for (const set of subs.values()) for (const res of set) res.end();
    subs.clear();
  });
  api.log(`web channel up: GET /v1/ext/webapp/events?session=<id> · POST /v1/ext/webapp/inbound {session,text}`);
}

export function provides(): { kind: string; adapter: string } {
  return { kind: "channel", adapter: "web" };
}
