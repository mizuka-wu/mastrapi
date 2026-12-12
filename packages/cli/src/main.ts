#!/usr/bin/env node
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Engine, decideNext, principalOf, type TicketRow } from "@mastrapi/core";
import { createGwServer, ensureGwConfig, makeAuthGate, type GwConfig, type PrincipalDef } from "@mastrapi/modelgw";
import { Supervisor, materializeAgentDir } from "@mastrapi/kernel";
import { mountPanel } from "@mastrapi/webview";
import { Router, Triage } from "@mastrapi/router";
import { ChannelManager } from "@mastrapi/channel";
import { RepoFs } from "@mastrapi/repofs";
import { ExecRegistry, ExtHttpRegistry, ExtensionHost } from "@mastrapi/ext";

const stateDir = resolve(process.env.MASTRAPI_HOME ?? ".mastrapi");
const gwPath = join(stateDir, "gw.json");
const pidPath = join(stateDir, "daemon.pid");

function readGwPort(): number {
  if (!existsSync(gwPath)) return 3470;
  const raw = JSON.parse(readFileSync(gwPath, "utf8")) as { port?: unknown };
  return typeof raw.port === "number" ? raw.port : 3470;
}

function gwFilePort(): number | null {
  return existsSync(gwPath) ? readGwPort() : null;
}

function workerPrompt(brief: string, ticketId: string, kind?: string | null): string {
  const base = `You are a mastrapi worker for ticket ${ticketId}.

Task:
${brief}

Complete the task autonomously in the current directory. When done, reply with a final report: what was done, which files changed, how you verified it.`;
  if (kind !== "triage") return base;
  return base + `

【排障契约(本票是排障票,收口按此铁律)】
1. 回路:提假设 → 取证据(日志行号/代码文件:行号/查询结果) → 评估;每轮先问宿主再继续:
   \`bin/mastrapi triage decide --ticket ${ticketId} --json '{"symptoms_total":N,"symptoms_covered":N,"retained":N,"excluded":N,"excluded_evidenced":N}'\`
   返回 continue|conclude|escalate(宿主裁决,必须遵守;calls/tokens 以台账为准,票级硬顶由网关强制超限 429)。
2. 最终回复=单个 JSON 对象(不要任何周围文字):
   {"symptoms":[{"text":"症状","evidence":["log:文件:起-止行"]}],
    "findings":[{"claim":"结论","status":"confirmed","evidence":[{"type":"log|code|query","ref":"文件:行 或 tpl:<模板id>","quote":"原文摘句"}]}],
    "pending_hypotheses":[{"claim":"待验证假设","missing":"缺什么证据"}],
    "excluded":N,"retained":N,"assumed":false}
3. 没有证据的结论只能进 pending_hypotheses——宿主落库前会把无证据 claim 机械降级,写在 findings 里也会被降级并留痕。
4. 信息不足允许反问(最多 2 次,必须给候选):
   \`bin/mastrapi triage ask --ticket ${ticketId} --question "..." --options "候选A,候选B" --default "候选A"\`
   人选默认或超时按默认继续并在报告标 assumed=true。`;
}

function readReqBody(req: IncomingMessage): Promise<Buffer> {
  const { promise, resolve: done, reject } = Promise.withResolvers<Buffer>();
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => done(Buffer.concat(chunks)));
  req.on("error", reject);
  return promise;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function adminRouter(engine: Engine, router: Router | undefined, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  /** 具名票 → 已验证 user;legacy/无票 → undefined(沿用自报,存量零变化) */
  const verifiedUser = (req: IncomingMessage): string | undefined => {
    const p = principalOf(req);
    return p && !p.legacy ? p.user : undefined;
  };
  if (req.method === "POST" && url.pathname === "/v1/chat") {
    if (!router) {
      sendJson(res, 503, { error: "router alias not configured in gw.json" });
      return true;
    }
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const message = typeof raw.message === "string" ? raw.message : "";
    if (!message) {
      sendJson(res, 400, { error: "message required" });
      return true;
    }
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    try {
      const r = await router.chat(
        { session: str(raw.session) ?? "default", user: verifiedUser(req) ?? str(raw.user) ?? "local", channel: str(raw.channel) ?? "chat" },
        message,
      );
      sendJson(res, 200, r);
    } catch (e) {
      sendJson(res, 502, { error: e instanceof Error ? e.message : String(e) });
    }
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/admin/submit") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const text = typeof raw.text === "string" ? raw.text : "";
    if (!text) {
      sendJson(res, 400, { error: "text required" });
      return true;
    }
    const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
    const r = engine.submit({
      text, user: verifiedUser(req) ?? str(raw.user), channel: str(raw.channel), alias: str(raw.alias),
      envTier: raw.envTier === "l1" ? "l1" : undefined, repo: str(raw.repo),
      execHint: raw.execHint === "external" ? "external" : undefined,
      caps: Array.isArray(raw.caps) ? raw.caps.map(String) : undefined,
      kind: raw.kind === "triage" ? "triage" : undefined,
      maxCalls: typeof raw.maxCalls === "number" && raw.maxCalls > 0 ? raw.maxCalls : undefined,
      maxTokens: typeof raw.maxTokens === "number" && raw.maxTokens > 0 ? raw.maxTokens : undefined,
    });
    sendJson(res, 201, { ok: true, ...r });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/trigger") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const text = typeof raw.text === "string" ? raw.text : "";
    const kind = typeof raw.kind === "string" ? raw.kind : "";
    if (!text || !kind) {
      sendJson(res, 400, { error: "kind and text required" });
      return true;
    }
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    const r = engine.addTrigger({ source: str(raw.source) ?? "api", kind, text, key: str(raw.key) });
    sendJson(res, 201, { ok: true, ...r });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/exec/poll") {
    const caps = (url.searchParams.get("caps") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    sendJson(res, 200, { tasks: engine.execPoll(caps, Number(url.searchParams.get("limit") ?? "5"), url.searchParams.get("executor") ?? undefined) });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/exec/claim") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    const caps = Array.isArray(raw.caps) ? raw.caps.map(String) : [];
    const r = engine.execClaim(
      str(raw.executor) ?? verifiedUser(req) ?? "anon",
      String(raw.ticket_id ?? ""), caps,
      typeof raw.ttl_ms === "number" && raw.ttl_ms > 0 ? raw.ttl_ms : undefined,
    );
    sendJson(res, r.ok ? 200 : 409, r);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/exec/heartbeat") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const r = engine.execHeartbeat(String(raw.lease_id ?? ""));
    sendJson(res, r.ok ? 200 : 410, r);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/exec/report") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const usage = (typeof raw.usage === "object" && raw.usage !== null ? raw.usage : undefined) as
      { tokens_in?: number; tokens_out?: number; cost?: number } | undefined;
    const r = engine.execReport(String(raw.lease_id ?? ""), raw.ok !== false, {
      result: typeof raw.result === "string" ? raw.result : undefined,
      error: typeof raw.error === "string" ? raw.error : undefined,
      usage,
    });
    sendJson(res, r.ok ? 200 : 409, r.ok ? r : { ...r, error: "late report rejected (see exec.late_report event)" });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/usage") {
    // chat scope 只见本人;admin/legacy 可看全量或指定 user(MCP usage_query 走这条)。
    const p = principalOf(req);
    let user = verifiedUser(req);
    if (p && (p.scope === "admin" || p.legacy)) {
      const q = url.searchParams.get("user");
      if (q) user = q;
    }
    sendJson(res, 200, { rows: engine.usageSummary(user ?? undefined) });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/triage/ask") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const options = Array.isArray(raw.options) ? raw.options.map(String) : [];
    const r = engine.askHuman(String(raw.ticket_id ?? ""), {
      question: typeof raw.question === "string" ? raw.question : "",
      options,
      defaultOption: typeof raw.default_option === "string" ? raw.default_option : undefined,
      deadlineHours: typeof raw.deadline_hours === "number" ? raw.deadline_hours : undefined,
    });
    sendJson(res, r.ok ? 200 : 400, r);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/triage/reply") {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse((await readReqBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return true;
    }
    const r = engine.replyHuman(String(raw.ticket_id ?? ""), String(raw.choice ?? ""));
    sendJson(res, r.ok ? 200 : 400, r);
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/admin/tickets") {
    const stage = url.searchParams.get("stage") ?? undefined;
    sendJson(res, 200, { tickets: engine.listTickets(stage) });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/admin/ticket") {
    sendJson(res, 200, engine.ticketShow(url.searchParams.get("id") ?? ""));
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/wiki/search") {
    const q = url.searchParams.get("q") ?? "";
    if (!q) {
      sendJson(res, 400, { error: "q required" });
      return true;
    }
    const repo = url.searchParams.get("repo") ?? undefined;
    sendJson(res, 200, { query: q, hits: engine.wiki.search(q, { repo, limit: Number(url.searchParams.get("limit") ?? "20") }) });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/wiki/tree") {
    sendJson(res, 200, { repos: engine.wiki.tree() });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/wiki/page") {
    const p = engine.wiki.page(url.searchParams.get("repo") ?? "", url.searchParams.get("path") ?? "");
    if (!p) {
      sendJson(res, 404, { error: "page not found" });
      return true;
    }
    sendJson(res, 200, p);
    return true;
  }
  return false;
}

function fmtMs(ms: number | null): string {
  return ms === null ? "-" : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function printReport(ticket: TicketRow): void {
  console.log(`\n=== report ${ticket.id} (${ticket.stage}) ===\n${ticket.report ?? ""}\n`);
}

/** principals.json:具名票表(token→{user,scope,hard_cny,soft_cny})。每次现读,改文件不重启生效。 */
function loadPrincipals(stateDir: string): Record<string, PrincipalDef> {
  try {
    return JSON.parse(readFileSync(join(stateDir, "principals.json"), "utf8")) as Record<string, PrincipalDef>;
  } catch {
    return {};
  }
}

function panelBudgets(engine: Engine, principals: () => Record<string, PrincipalDef>) {
  const rows: { user: string; used: number; hard: number | null; soft: number | null }[] = [];
  for (const def of Object.values(principals())) {
    if (rows.some((r) => r.user === def.user)) continue;
    rows.push({ user: def.user, used: Number(engine.dayCost(def.user).toFixed(4)), hard: def.hard_cny ?? null, soft: def.soft_cny ?? null });
  }
  return rows;
}

async function cmdStart(): Promise<void> {
  const engine = new Engine(stateDir);
  let config: GwConfig = ensureGwConfig(gwPath);
  const agentDir = materializeAgentDir(stateDir, config.port, Object.keys(config.aliases));
  const sandbox = process.env.MASTRAPI_SANDBOX
    ? {
        venvPy: process.env.MASTRAPI_QS_PY ?? join(homedir(), ".local/share/mastrapi/qs-venv/bin/python"),
        image: process.env.MASTRAPI_QS_IMAGE ?? join(homedir(), ".local/share/mastrapi/qs-workspace/mastrapi-worker-v3"),
        workspace: process.env.MASTRAPI_QS_WS ?? join(homedir(), ".local/share/mastrapi/qs-workspace"),
        gwPort: config.port,
      }
    : undefined;
  const supervisor = new Supervisor(engine, agentDir, Number(process.env.MASTRAPI_SLOTS ?? "4"), {
    sandbox,
    aliases: Object.keys(config.aliases),
    memFloorMb: Number(process.env.MASTRAPI_MEM_FLOOR_MB ?? "2048"),
  });
  // worker 型算力槽:插件经 api.exec 注册,Router 侧成 remote_exec 工具
  const execs = new ExecRegistry();
  // 插件自有 HTTP 路由(/v1/ext/<plugin>/…):webapp 渠道等 webhook 型接入的入站面
  const extHttp = new ExtHttpRegistry();
  // M9 具名票面:token→已验证身份+scope+预算(文件改动即时生效,不用重启)
  const principals = () => loadPrincipals(stateDir);
  const panelRouter = mountPanel(engine, { budgets: () => panelBudgets(engine, principals) });
  const router = config.aliases.router
    ? new Router({ engine, db: engine.db, gwBaseUrl: `http://127.0.0.1:${config.port}/v1`, alias: "router", execs })
    : undefined;
  const timeoutMs = Number(process.env.MASTRAPI_WORKER_TIMEOUT_S ?? "900") * 1000;
  // 渠道即插件:kernel 只提供总线,具体协议由 extensions/*.ts 经 api.channel 注册。
  const channels = new ChannelManager({ baseUrl: `http://127.0.0.1:${config.port}/v1`, db: engine.db });
  const extHost = ExtensionHost.fromConfig({ stateDir, engine, channels, execs, http: extHttp });

  engine.onReport = (t) => {
    printReport(t);
    channels.notify(t);
  };
  engine.on("launch_worker", async (p) => {
    const assignment = engine.getAssignment(String(p.assignmentId));
    if (!assignment) return;
    const ticket = engine.getTicket(assignment.ticket_id);
    if (!ticket) return;
    await supervisor.launch({
      assignmentId: assignment.id,
      ticketId: ticket.id,
      user: ticket.user,
      channel: ticket.channel,
      alias: ticket.model_alias,
      prompt: workerPrompt(ticket.brief, ticket.id, ticket.kind),
      timeoutMs,
      envTier: ticket.env_tier === "l1" ? "l1" : "l0",
      repo: ticket.repo ?? undefined,
    });
  });

  const recovered = engine.recoverOnBoot();
  // 磁盘治理:终态工单会话目录留存 MASTRAPI_GC_DAYS 天(0=关闭);会话本体已由 archive 插件入仓
  const gcN = engine.gcWorkerSessions(Number(process.env.MASTRAPI_GC_DAYS ?? "30"));
  if (gcN > 0) console.log(`gc: 清理 ${gcN} 个超期终态工单会话目录`);
  engine.startLoop();
  const server = createGwServer({
    config,
    reload: () => {
      config = ensureGwConfig(gwPath);
      return config;
    },
    recordLedger: (rec) => {
      engine.recordLedger(rec);
      // 软预算:ledger 是所有模型成本的唯一收口,报警挂这里最准(每人每天至多一条)
      if (rec.user) {
        const def = Object.values(principals()).find((d) => d.user === rec.user);
        if (def?.soft_cny && engine.maybeSoftBudget(rec.user, def.soft_cny)) {
          console.log(`budget: ${rec.user} 越过软预算 ${def.soft_cny}(已用 ${engine.dayCost(rec.user).toFixed(4)})`);
        }
      }
    },
    dayCost: (u) => engine.dayCost(u),
    ticketOverBudget: (t) => engine.ticketOverBudget(t),
    auth: makeAuthGate(process.env.MASTRAPI_TOKEN, principals),
    // 注意:链里混入 async 段后不能再用裸 `||`(Promise 恒真短路掉后续路由),必须逐段 await
    admin: async (req, res, url) =>
      panelRouter(req, res, url) || (await extHttp.handle(req, res, url)) || adminRouter(engine, router, req, res, url),
  });
  await new Promise<void>((r) => server.listen(config.port, "127.0.0.1", r));
  writeFileSync(pidPath, String(process.pid));
  console.log(`mastrapi daemon on 127.0.0.1:${config.port} · state ${stateDir} · recovered ${recovered}`);
  if (process.env.MASTRAPI_TOKEN) console.log("auth: MASTRAPI_TOKEN 生效(除 /admin/health 外全部路由需 Bearer/cookie)");
  {
    const defs = principals();
    const n = Object.keys(defs).length;
    if (n > 0) console.log(`auth: principals.json ${n} 张具名票(${Object.values(defs).map((d) => `${d.user}:${d.scope ?? "chat"}${d.hard_cny ? ` ¥${d.hard_cny}/日` : ""}`).join(", ")})· 归因以票面为准`);
  }
  if (extHost) void extHost.start();
  // M8 主动性:triage.json {enabled,rules,filter_alias,poll_ms,stall_minutes}。
  // 默认开:规则层(状态文件)+ watchdog(20min 停顿);配 filter_alias 后有廉价模型闸。
  const triageCfg = ((): { enabled?: boolean; rules?: unknown[]; filter_alias?: string; poll_ms?: number; stall_minutes?: number } => {
    try {
      return JSON.parse(readFileSync(join(stateDir, "triage.json"), "utf8")) as never;
    } catch {
      return {};
    }
  })();
  const triage = new Triage(engine, router, {
    gwBaseUrl: `http://127.0.0.1:${config.port}/v1`,
    filterAlias: triageCfg.filter_alias,
    rules: triageCfg.rules as never,
    pollMs: triageCfg.poll_ms ?? 5000,
    stallMs: (triageCfg.stall_minutes ?? 20) * 60_000,
  });
  if (triageCfg.enabled !== false) {
    triage.start();
    console.log(`triage: 事件过滤 + watchdog(停顿 ${triageCfg.stall_minutes ?? 20} 分钟)${triageCfg.filter_alias ? ` · 过滤模型 ${triageCfg.filter_alias}` : " · 仅规则层"} · ${triageCfg.rules?.length ?? 0} 条规则`);
  }

  const shutdown = (): void => {
    extHost?.stop();
    triage.stop();
    void supervisor.shutdown().finally(() => {
      engine.stopLoop();
      server.close();
      rmSync(pidPath, { force: true });
      engine.db.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function cmdChat(text: string, flags: Record<string, string>): Promise<void> {
  if (!text) {
    console.error('usage: mastrapi chat <message> [--session s] [--user u] [--channel c]');
    process.exitCode = 1;
    return;
  }
  const port = gwFilePort() ?? readGwPort();
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: text,
      session: flags.session ?? "default",
      user: flags.user ?? "local",
      channel: flags.channel ?? "cli",
    }),
  });
  const body = (await res.json()) as { reply?: string; tickets?: string[]; error?: string; toolCalls?: { tool: string }[] };
  if (!res.ok) {
    console.error("chat failed:", body.error ?? res.status);
    process.exitCode = 1;
    return;
  }
  console.log(body.reply ?? "");
  if (body.tickets?.length) console.log(`(已分派任务: ${body.tickets.join(", ")})`);
  if (body.toolCalls?.length) console.log(`(工具: ${body.toolCalls.map((t) => t.tool).join(", ")})`);
}

async function cmdSubmit(text: string, flags: Record<string, string>): Promise<void> {
  const port = gwFilePort() ?? readGwPort();
  const res = await fetch(`http://127.0.0.1:${port}/v1/admin/submit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, user: flags.user, channel: flags.channel, alias: flags.alias, repo: flags.repo, envTier: flags.sandbox ? "l1" : undefined, execHint: flags.exec === "external" ? "external" : undefined, caps: flags.caps ? flags.caps.split(",").map((s) => s.trim()).filter(Boolean) : undefined, kind: flags.triage ? "triage" : undefined, maxCalls: flags["max-calls"] ? Number(flags["max-calls"]) : undefined, maxTokens: flags["max-tokens"] ? Number(flags["max-tokens"]) : undefined }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    console.error("submit failed:", JSON.stringify(body));
    process.exitCode = 1;
    return;
  }
  console.log(body.assignmentId
    ? `ticket ${String(body.ticketId)} (assignment ${String(body.assignmentId)})`
    : `ticket ${String(body.ticketId)} (external:等 /v1/exec/poll 领取)`);
}

async function cmdTrigger(args: string[], flags: Record<string, string>): Promise<void> {
  const text = args.join(" ");
  if (!text) {
    console.error('usage: mastrapi trigger <text> [--kind k] [--source s] [--key k]');
    process.exitCode = 1;
    return;
  }
  const port = gwFilePort() ?? readGwPort();
  const res = await fetch(`http://127.0.0.1:${port}/v1/trigger`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, kind: flags.kind ?? "manual", source: flags.source ?? "cli", key: flags.key }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    console.error("trigger failed:", JSON.stringify(body));
    process.exitCode = 1;
    return;
  }
  console.log(`${String(body.deduped ? "去重命中(已有同 key 事件)" : "事件入队")} ${String(body.triggerId)} · 处置见面板 Trigger 表或 mastrapi ls`);
}

async function cmdWiki(query: string, flags: Record<string, string>): Promise<void> {
  const port = gwFilePort() ?? readGwPort();
  if (flags.page) {
    const slash = flags.page.indexOf("/");
    if (slash <= 0) {
      console.error("用法: mastrapi wiki --page <repo>/<path.md>");
      process.exitCode = 1;
      return;
    }
    const res = await fetch(
      `http://127.0.0.1:${port}/v1/wiki/page?repo=${encodeURIComponent(flags.page.slice(0, slash))}&path=${encodeURIComponent(flags.page.slice(slash + 1))}`,
    );
    const body = (await res.json()) as { content?: string; error?: string };
    if (!res.ok) {
      console.error("wiki page failed:", body.error ?? res.status);
      process.exitCode = 1;
      return;
    }
    console.log(body.content ?? "");
    return;
  }
  if (!query) {
    console.error("用法: mastrapi wiki <关键词…> [--repo r]  |  mastrapi wiki --page <repo>/<path.md>");
    process.exitCode = 1;
    return;
  }
  const res = await fetch(
    `http://127.0.0.1:${port}/v1/wiki/search?q=${encodeURIComponent(query)}${flags.repo ? `&repo=${encodeURIComponent(flags.repo)}` : ""}`,
  );
  const body = (await res.json()) as { hits?: { repo: string; path: string; title: string; snippet: string }[]; error?: string };
  if (!res.ok) {
    console.error("wiki search failed:", body.error ?? res.status);
    process.exitCode = 1;
    return;
  }
  const hits = body.hits ?? [];
  if (hits.length === 0) {
    console.log("(无命中——wiki 目录为空或关键词不匹配;用 extensions/deepwiki 插件生成)");
    return;
  }
  for (const h of hits) {
    console.log(`${h.repo}/${h.path}  ·  ${h.title}`);
    console.log(`    ${h.snippet.replace(/\s+/g, " ")}`);
  }
}

function cmdRepo(args: string[], flags: Record<string, string>): void {
  const rfs = new RepoFs(stateDir);
  const sub = args[0] ?? "ls";
  if (sub === "add") {
    const [, name, url] = args;
    if (!name || !url) {
      console.error("用法: mastrapi repo add <name> <git-url>");
      process.exitCode = 1;
      return;
    }
    const m = rfs.add(name, url);
    console.log(`已注册 ${name} → ${m.url}(主干 ${m.default_branch};工作区 stateDir/repos/${name})`);
  } else if (sub === "sync") {
    const names = args[1] ? [args[1]] : Object.keys(rfs.list());
    for (const n of names) {
      rfs.sync(n);
      console.log(`已同步 ${n}`);
    }
  } else if (sub === "branches") {
    const name = args[1];
    if (!name) {
      console.error("用法: mastrapi repo branches <name>");
      process.exitCode = 1;
      return;
    }
    for (const b of rfs.branches(name)) console.log(`${b.branch}  ${b.head}  ${b.date.slice(0, 19)}  ${b.subject}`);
  } else if (sub === "work") {
    const [, name, ticket] = args;
    if (!name || !ticket) {
      console.error("用法: mastrapi repo work <name> <ticketId>");
      process.exitCode = 1;
      return;
    }
    console.log(rfs.worktree(name, ticket));
  } else {
    const all = rfs.list();
    const names = Object.keys(all);
    if (names.length === 0) console.log("(未注册仓库:mastrapi repo add <name> <git-url>)");
    for (const n of names) console.log(`${n}  主干 ${all[n].default_branch}  ${all[n].url}`);
    void flags;
  }
}

function cmdIntegrate(args: string[], flags: Record<string, string>): void {
  const [name, ...tickets] = args;
  if (!name || tickets.length === 0) {
    console.error("用法: mastrapi integrate <repo> <tkt_a> [tkt_b…] [--push] [--but]");
    process.exitCode = 1;
    return;
  }
  const rfs = new RepoFs(stateDir);
  const useBut = flags.but === "true";
  const r = useBut
    ? rfs.integrateBut(name, tickets)
    : rfs.integrate(name, tickets, { push: flags.push === "true" });
  for (const t of r.merged) console.log(`✓ ${t} → ${r.stack}`);
  if (!r.ok) {
    console.error(`✗ 停在 ${r.conflict}(栈保留在最后成功点${useBut ? ";but 已推送的不可回滚" : ",未推送可重来"})`);
    process.exitCode = 1;
    return;
  }
  if (r.pushed) console.log(`已推 ${r.pushed}`);
  else console.log(`栈分支 ${r.stack} 就绪(本地)。--push 推远端;PR: gh pr create --base <主干> --head ${r.stack}`);
}

async function cmdCf(args: string[], flags: Record<string, string>): Promise<void> {
  const base = (flags.url ?? process.env.MASTRAPI_CF_URL ?? "").replace(/\/+$/, "");
  const token = flags.token ?? process.env.MASTRAPI_CF_TOKEN ?? "";
  if (!base) {
    console.error("用法: mastrapi cf health|submit <code|--file f.js> [--args '<json>']|status <id>|get <id> <制品> --url https://runner.example --token t");
    process.exitCode = 1;
    return;
  }
  const call = async (path: string, init?: RequestInit): Promise<Response> =>
    fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init?.headers ?? {}) } });
  const sub = args[0] ?? "health";
  if (sub === "health") {
    const r = await call("/health");
    console.log((await r.text()).trim());
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (sub === "submit") {
    const code = flags.file ? readFileSync(flags.file, "utf8") : args.slice(1).join(" ");
    if (!code.trim()) {
      console.error("submit 需要 code(位置参数或 --file)");
      process.exitCode = 1;
      return;
    }
    const body: Record<string, unknown> = { code };
    if (flags.args) body.args = JSON.parse(flags.args);
    const r = await call("/tasks", { method: "POST", body: JSON.stringify(body) });
    const t = (await r.json()) as { id?: string; status?: string; result?: unknown; logs?: string[]; error?: string };
    console.log(`task ${t.id ?? "?"} → ${t.status ?? "?"}`);
    if (t.logs?.length) console.log(t.logs.join("\n"));
    if (t.status === "done") console.log("result:", JSON.stringify(t.result));
    else console.error("error:", t.error);
    if (t.status !== "done") process.exitCode = 1;
    return;
  }
  if (sub === "status" && args[1]) {
    const r = await call(`/tasks/${encodeURIComponent(args[1])}`);
    const t = (await r.json()) as Record<string, unknown>;
    if (!r.ok) {
      console.error(String(t.error ?? r.status));
      process.exitCode = 1;
      return;
    }
    console.log(`task ${String(t.id)}  ${String(t.status)}  ${String(t.duration_ms)}ms  code=${String(t.code_len)}B`);
    if (t.error) console.error("error:", String(t.error));
    if (t.logs) console.log("logs:", String(t.logs));
    if (t.result) console.log("result:", String(t.result));
    if (Array.isArray(t.artifacts) && t.artifacts.length) console.log("artifacts:", (t.artifacts as string[]).join(", "));
    return;
  }
  if (sub === "get" && args[1] && args[2]) {
    const r = await call(`/tasks/${encodeURIComponent(args[1])}/artifacts/${encodeURIComponent(args[2])}`);
    if (!r.ok) {
      console.error("制品拉取失败:", (await r.text()).slice(0, 120));
      process.exitCode = 1;
      return;
    }
    console.log(await r.text());
    return;
  }
  console.error("cf 子命令:health|submit|status|get");
  process.exitCode = 1;
}

function cmdLs(stage?: string): void {
  const engine = new Engine(stateDir);
  for (const t of engine.listTickets(stage)) {
    console.log(`${t.id}  ${t.stage.padEnd(7)} ${t.model_alias.padEnd(7)} ${t.user.padEnd(10)} ${t.created_ts.slice(11, 19)}  ${t.title}`);
  }
  engine.db.close();
}

function cmdShow(id: string): void {
  const engine = new Engine(stateDir);
  const v = engine.ticketShow(id);
  if (!v.ticket) {
    console.error(`no ticket ${id}`);
    process.exitCode = 1;
    return;
  }
  const t = v.ticket;
  console.log(`ticket   ${t.id}`);
  console.log(`title    ${t.title}`);
  console.log(`stage    ${t.stage}   alias ${t.model_alias}   user ${t.user}@${t.channel}`);
  if (t.exec_hint === "external") {
    let caps: string[] = ["model.local"];
    try {
      const parsed = t.caps ? (JSON.parse(t.caps) as unknown) : null;
      if (Array.isArray(parsed) && parsed.length) caps = parsed.map(String);
    } catch {
      /* 坏 caps 落最小集,与引擎 fail-closed 一致 */
    }
    console.log(`exec     external   caps=${caps.join(",")}   attempts=${t.exec_attempts}`);
  }
  if (t.kind === "triage") {
    console.log(`kind     triage   budget calls=${t.budget_calls ?? "-"} tokens=${t.budget_tokens ?? "-"}`);
    if (t.human) {
      try {
        for (const [i, h] of ((JSON.parse(t.human) as { question: string; answer: string | null; assumed?: boolean; options: string[] }[])).entries()) {
          console.log(`human#${i + 1}  ${h.answer ? `→ ${h.answer}${h.assumed ? "(assumed)" : ""}` : `待答: ${h.question}`}`);
        }
      } catch { /* 坏堆栈不展示 */ }
    }
    if (t.report_json) {
      try {
        const r = JSON.parse(t.report_json) as { findings?: unknown[]; pending_hypotheses?: unknown[]; assumed?: boolean };
        console.log(`report   findings=${r.findings?.length ?? 0} pending=${r.pending_hypotheses?.length ?? 0} assumed=${r.assumed === true}`);
      } catch { console.log("report   (report_json 已存但不可解析)"); }
    }
  }
  console.log("timeline");
  let prev: number | undefined;
  for (const s of v.timeline) {
    const ts = Date.parse(s.ts);
    console.log(`  ${s.ts.slice(11, 23)}  ${s.stage.padEnd(7)} ${prev === undefined ? "" : `+${fmtMs(ts - prev)}`}${s.note ? `  (${s.note})` : ""}`);
    prev = ts;
  }
  for (const a of v.assignments) {
    console.log(`assign   ${a.id} ${a.status}  in=${a.tokens_in} out=${a.tokens_out}${a.error ? `  err=${a.error}` : ""}`);
    if (a.session_dir) console.log(`         session: ${a.session_dir}`);
  }
  // 两本账分列呈现(§32.4):settled=经网关实测,reported_external=外部自报;无行=unreported。
  if (v.by_basis.length === 0) {
    console.log("ledger   unreported(无账行——外部执行体未自报)");
  } else {
    for (const b of v.by_basis) {
      console.log(`ledger   ${b.basis.padEnd(18)} calls=${b.calls} in=${b.tokens_in} out=${b.tokens_out} cache=${b.cache_read} cost=${b.cost.toFixed(4)}`);
    }
  }
  if (t.report) {
    console.log("--- report ---");
    console.log(t.report);
  }
  engine.db.close();
}

function cmdUsage(): void {
  const engine = new Engine(stateDir);
  console.log("user × channel × purpose × class × transport × basis");
  for (const r of engine.usageSummary()) {
    console.log(`  ${r.user.padEnd(10)} ${r.channel.padEnd(6)} ${r.purpose.padEnd(13)} ${String(r.model_class).padEnd(5)} ${r.transport.padEnd(8)} ${r.basis.padEnd(18)} calls=${String(r.calls).padStart(3)} in=${String(r.tokens_in).padStart(7)} out=${String(r.tokens_out).padStart(5)} cost=${r.cost.toFixed(4)}`);
  }
  console.log("stage durations (last tickets)");
  for (const d of engine.stageDurations().slice(-14)) {
    console.log(`  ${d.ticket_id}  ${d.stage.padEnd(7)} +${fmtMs(d.ms)}`);
  }
  engine.db.close();
}

function cmdTriage(args: string[], flags: Record<string, string>): void {
  const sub = args[0] ?? "";
  if (sub === "decide") {
    const engine = new Engine(stateDir);
    const ticket = engine.getTicket(flags.ticket ?? args[1] ?? "");
    if (!ticket) {
      console.error("无此票(宿主裁决需读票面预算与台账)");
      engine.db.close();
      process.exitCode = 1;
      return;
    }
    let state: Record<string, number> = {};
    try {
      state = JSON.parse(flags.json ?? "{}") as Record<string, number>;
    } catch {
      console.error("--json 需为对象");
      engine.db.close();
      process.exitCode = 1;
      return;
    }
    const usage = engine.ticketUsage(ticket.id);
    const decision = decideNext(
      {
        symptoms_total: state.symptoms_total ?? 0,
        symptoms_covered: state.symptoms_covered ?? 0,
        retained: state.retained ?? 0,
        excluded: state.excluded ?? 0,
        excluded_evidenced: state.excluded_evidenced ?? 0,
        calls: usage.calls,
        tokens: usage.tokens,
      },
      { max_calls: ticket.budget_calls ?? 60, max_tokens: ticket.budget_tokens ?? 400_000 },
    );
    console.log(JSON.stringify({ ...decision, used: usage, budget: { calls: ticket.budget_calls ?? 60, tokens: ticket.budget_tokens ?? 400_000 } }));
    engine.db.close();
    return;
  }
  if (sub === "ask" || sub === "reply") {
    const port = gwFilePort() ?? readGwPort();
    const token = process.env.MASTRAPI_TOKEN ?? "";
    const body = sub === "ask"
      ? { ticket_id: flags.ticket, question: flags.question, options: (flags.options ?? "").split(",").map((s) => s.trim()).filter(Boolean), default_option: flags.default }
      : { ticket_id: flags.ticket, choice: flags.choice };
    void fetch(`http://127.0.0.1:${port}/v1/triage/${sub}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }).then(async (r) => {
      console.log(JSON.stringify(await r.json()));
      if (!r.ok) process.exitCode = 1;
    }).catch((e: unknown) => {
      console.error("daemon 不可达:", String(e));
      process.exitCode = 1;
    });
    return;
  }
  console.error("usage: mastrapi triage decide --ticket <id> --json '<state>' | ask --ticket <id> --question q --options a,b [--default a] | reply --ticket <id> --choice x");
  process.exitCode = 1;
}

function cmdStop(): void {
  if (!existsSync(pidPath)) {
    console.error("no daemon.pid");
    process.exitCode = 1;
    return;
  }
  process.kill(Number(readFileSync(pidPath, "utf8")), "SIGTERM");
  console.log("stop signalled");
}

const [, , cmd, ...rest] = process.argv;
const flags: Record<string, string> = {};
const positional: string[] = [];
for (let i = 0; i < rest.length; i++) {
  const arg = rest[i];
  if (arg.startsWith("--")) {
    const key = arg.slice(2);
    const value = rest[i + 1];
    if (value !== undefined && !value.startsWith("--")) {
      flags[key] = value;
      i++;
    } else {
      flags[key] = "true";
    }
  } else {
    positional.push(arg);
  }
}

switch (cmd) {
  case "start":
    await cmdStart();
    break;
  case "stop":
    cmdStop();
    break;
  case "submit":
    await cmdSubmit(positional.join(" "), flags);
    break;
  case "chat":
    await cmdChat(positional.join(" "), flags);
    break;
  case "trigger":
    await cmdTrigger(positional, flags);
    break;
  case "triage":
    cmdTriage(positional, flags);
    break;
  case "ls":
    cmdLs(flags.stage);
    break;
  case "show":
    cmdShow(positional[0] ?? "");
    break;
  case "usage":
    cmdUsage();
    break;
  case "wiki":
    await cmdWiki(positional.join(" "), flags);
    break;
  case "repo":
    cmdRepo(positional, flags);
    break;
  case "integrate":
    cmdIntegrate(positional, flags);
    break;
  case "cf":
    await cmdCf(positional, flags);
    break;
  default:
    console.log("usage: mastrapi <start|stop|submit [--exec external] [--caps a,b]|chat|trigger|ls|show|usage|wiki|repo|integrate|cf health|status|get>");
    process.exitCode = cmd ? 1 : 0;
}
