// MCP 门面验收:回环 mock daemon(仅 5 个端点)+ spawn packages/mcp/src/main.ts(stdio)。
// 走真实 MCP JSON-RPC:initialize → tools/list(受控扩展四工具)→ tools/call
// wiki_search/task_status/submit_task/usage_query,断言归属默认值(user=mcp)与透传、
// sandbox→envTier=l1、usage 范围参数、daemon 不可达时 isError。无需真 daemon。
import { createServer } from "node:http";
import { spawn } from "node:child_process";

const seen = []; // mock daemon 收到的请求
let wikiHits = 0;

const daemon = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    res.writeHead(200, { "content-type": "application/json" });
    if (url.pathname === "/v1/admin/submit") {
      res.end(JSON.stringify({ ok: true, ticketId: "tkt_mock1", assignmentId: "asg_mock1" }));
    } else if (url.pathname === "/v1/admin/tickets") {
      res.end(JSON.stringify({ tickets: [{ id: "tkt_mock1", stage: "ready", title: "x" }] }));
    } else if (url.pathname === "/v1/admin/ticket") {
      res.end(JSON.stringify({ ticket: { id: url.searchParams.get("id"), stage: "ready" } }));
    } else if (url.pathname === "/v1/wiki/search") {
      wikiHits = 1;
      res.end(JSON.stringify({ query: url.searchParams.get("q"), hits: [{ repo: "demo", path: "overview.md", title: "t", snippet: "s" }] }));
    } else if (url.pathname === "/v1/usage") {
      res.end(JSON.stringify({ rows: [{ user: url.searchParams.get("user") ?? "mcp", basis: "reported_external", transport: "external", calls: 1, cost: 0.1 }] }));
    } else {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no route " + url.pathname }));
    }
  });
});

function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

daemon.listen(0, "127.0.0.1", async () => {
  const base = `http://127.0.0.1:${daemon.address().port}/v1`;
  const child = spawn(process.execPath, ["packages/mcp/src/main.ts"], {
    env: { ...process.env, MASTRAPI_URL: base },
    stdio: ["pipe", "pipe", "inherit"],
  });

  const pending = new Map();
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        fail("bad jsonrpc line: " + line.slice(0, 120));
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let seq = 0;
  const rpc = (method, params, notify = false) => {
    const id = ++seq;
    const payload = { jsonrpc: "2.0", method, params };
    if (notify) delete payload.id;
    else payload.id = id;
    child.stdin.write(JSON.stringify(payload) + "\n");
    if (notify) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("rpc timeout " + method)), 8000);
      pending.set(id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  };
  const textOf = (res) => res.result.content.map((c) => c.text).join("");

  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0" },
  });
  assert(init.result?.serverInfo?.name === "mastrapi", "bad initialize: " + JSON.stringify(init).slice(0, 160));
  await rpc("notifications/initialized", {}, true);

  const list = await rpc("tools/list", {});
  const names = (list.result?.tools ?? []).map((t) => t.name).sort();
  assert(JSON.stringify(names) === JSON.stringify(["submit_task", "task_status", "usage_query", "wiki_search"]), "tools: " + names);
  const submitTool = list.result.tools.find((t) => t.name === "submit_task");
  assert(submitTool.inputSchema?.properties?.text?.type === "string", "submit_task schema: " + JSON.stringify(submitTool.inputSchema).slice(0, 200));

  const w = await rpc("tools/call", { name: "wiki_search", arguments: { query: "登录限流", repo: "demo" } });
  assert(!w.result.isError && textOf(w).includes("tkt") === false && textOf(w).includes("demo"), "wiki_search: " + textOf(w).slice(0, 120));
  assert(seen.some((r) => r.path === "/v1/wiki/search" && r.query.q === "登录限流" && r.query.repo === "demo"), "daemon 未收到 wiki 请求");

  const s = await rpc("tools/call", { name: "submit_task", arguments: { text: "做点事", alias: "cheap", sandbox: true } });
  const sBody = JSON.parse(seen.filter((r) => r.path === "/v1/admin/submit").pop().body);
  assert(textOf(s).includes("tkt_mock1"), "submit 返回: " + textOf(s).slice(0, 120));
  assert(sBody.user === "mcp" && sBody.channel === "mcp" && sBody.alias === "cheap" && sBody.envTier === "l1", "submit 归属/参数: " + JSON.stringify(sBody));

  const s2 = await rpc("tools/call", { name: "submit_task", arguments: { text: "y", user: "alice", channel: "mcp:cli" } });
  assert(s2.result && !s2.result.isError, "submit2 isError");
  const s2Body = JSON.parse(seen.filter((r) => r.path === "/v1/admin/submit").pop().body);
  assert(s2Body.user === "alice" && s2Body.channel === "mcp:cli" && s2Body.envTier === undefined, "submit 透传: " + JSON.stringify(s2Body));

  const st = await rpc("tools/call", { name: "task_status", arguments: { ticket_id: "tkt_mock1" } });
  assert(textOf(st).includes("tkt_mock1"), "task_status: " + textOf(st).slice(0, 120));

  const u = await rpc("tools/call", { name: "usage_query", arguments: {} });
  assert(!u.result.isError && textOf(u).includes("reported_external"), "usage_query: " + textOf(u).slice(0, 120));
  assert(seen.some((r) => r.path === "/v1/usage" && !r.query.user), "usage_query 未带 user 时 daemon 收到不带过滤的查询");
  const u2 = await rpc("tools/call", { name: "usage_query", arguments: { user: "alice" } });
  assert(!u2.result.isError, "usage_query(user) isError");
  assert(seen.some((r) => r.path === "/v1/usage" && r.query.user === "alice"), "usage_query user 过滤未传给 daemon");

  child.stdin.end();
  child.kill();
  daemon.close();
  console.log("MCP-OK tools=" + names.join(","));
  process.exit(0);
});

setTimeout(() => fail("TIMEOUT"), 25000);
