// M10 审计验收:auditBundle 全记录收口(票/派遣/时间线/账/域事件,无关事件不混入)、
// /panel/audit 导出(json 整包 + jsonl 一行一记录)、budgetTrend 按 user×本地日聚合。CI 常跑。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { mountPanel } from "../packages/webview/src/index.ts";

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

const state = mkdtempSync(join(tmpdir(), "audit-"));
const engine = new Engine(state);
const { ticketId, assignmentId } = engine.submit({ text: "审计探针任务", user: "bob", channel: "webapp" });
engine.setStage(ticketId, "working", "执行中");
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const led = (id, over) => ({
  gw_request_id: id, ts: iso(), user: "bob", channel: "webapp", purpose: "worker",
  ticket: ticketId, assignment: assignmentId, provider: "p", model_id: "m", model_class: "s",
  tokens_in: 1000, tokens_out: 200, cache_read: 0, reasoning: 0, transport: "local",
  status: "ok", latency_ms: 10, http_status: 200, cost: 0, ...over,
});
engine.recordLedger(led("g1", { cost: 0.02 }));
engine.recordLedger(led("g2", { cost: 0.03 }));
// 无关账与无关事件:必须不进包、也不混 alice 的窗口
engine.recordLedger(led("g3", { ticket: "tkt-other", user: "alice", ts: iso(86_400_000), cost: 0.07 }));
engine.emit("budget.soft", "user:bob", { note: "无关主体,不该进包" });
engine.emit("worker.note", `assignment:${assignmentId}`, { note: "hi" });

// 1) bundle 内容收口
{
  const b = engine.auditBundle(ticketId);
  ok(b.ticket?.id === ticketId, "ticket 行");
  ok(b.assignments.length === 1 && b.assignments[0].id === assignmentId, "assignment 行");
  ok(JSON.stringify(b.timeline.map((t) => t.stage)) === '["open","queued","working"]', `时间线: ${JSON.stringify(b.timeline)}`);
  ok(b.timeline.every((t, i) => i === 0 || Date.parse(t.ts) >= Date.parse(b.timeline[i - 1].ts)), "时间线升序");
  ok(b.ledger.length === 2 && b.timeline.length === 3, "只收本票账行");
  const sum = b.ledger.reduce((s, r) => s + r.cost, 0);
  ok(Math.abs(sum - 0.05) < 1e-9, `账合计 ${sum}`);
  const types = b.events.map((e) => e.type);
  ok(types.includes("ticket.created") && types.includes("stage.changed") && types.includes("trigger.received"),
    `域事件含 created/stage/trigger: ${types}`);
  ok(types.includes("worker.note"), "assignment 主体事件入包");
  ok(!types.includes("budget.soft"), "无关 user 主体事件不混入");
  ok(engine.auditBundle("tkt-none").ticket === undefined, "查无此票 ticket=undefined");
}

// 2) budgetTrend:user×本地日聚合(今日 bob 0.05 / 昨日 alice 0.07)
{
  const rows = engine.budgetTrend(new Date(Date.now() - 7 * 86_400_000).toISOString());
  const bob = rows.find((r) => r.user === "bob");
  ok(bob && Math.abs(bob.cost - 0.05) < 1e-9 && bob.calls === 2, `bob 今日: ${JSON.stringify(bob)}`);
  const alice = rows.find((r) => r.user === "alice");
  ok(alice && alice.day === iso(86_400_000).slice(0, 10), "alice 昨日独立一格");
  ok(engine.budgetTrend(iso(60_000)).every((r) => r.user === "bob"), "窗口右界生效");
}

// 3) HTTP 导出面
const panel = mountPanel(engine);
const srv = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (!panel(req, res, url)) {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
{
  const r0 = await fetch(`${base}/panel/audit`);
  ok(r0.status === 400, `无 ticket 参数应 400, got ${r0.status}`);
  const r1 = await fetch(`${base}/panel/audit?ticket=tkt-none`);
  ok(r1.status === 404, `查无此票应 404, got ${r1.status}`);
  const r2 = await fetch(`${base}/panel/audit?ticket=${ticketId}`);
  ok(r2.status === 200 && /attachment; filename="audit-.*\.json"/.test(r2.headers.get("content-disposition") ?? ""), "json 整包 + 下载名");
  const j = await r2.json();
  ok(j.ticket.id === ticketId && j.ledger.length === 2, "json 体完整");
  const r3 = await fetch(`${base}/panel/audit?ticket=${ticketId}&format=jsonl`);
  ok((r3.headers.get("content-type") ?? "").includes("ndjson"), "jsonl content-type");
  const lines = (await r3.text()).trimEnd().split("\n");
  ok(lines[0] && JSON.parse(lines[0]).kind === "export", "首行 export 头");
  const kinds = new Set(lines.slice(1).map((l) => JSON.parse(l).kind));
  ok(["ticket", "assignment", "stage", "ledger", "event"].every((k) => kinds.has(k)), `jsonl 记录种类: ${kinds}`);
  const st = await (await fetch(`${base}/panel/state?ticket=${ticketId}`)).json();
  ok(st.budgetTrend.length >= 2 && st.detail?.timeline.length === 3, "state 带 trend+detail");
}

srv.close();
engine.db.close();
rmSync(state, { recursive: true, force: true });
console.log("audit: all ok");
