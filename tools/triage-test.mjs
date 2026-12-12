// M12 排障链验收:L1 decideNext 纯函数全分支 + sanitizeReport 铁律;L2 票级硬顶执法(网关 429)、
// 报告降级留痕、人回合反问/回执/超时 assumed、CLI triage decide。CI 常跑。
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { decideNext, sanitizeReport, confidenceOf } from "../packages/core/src/triage.ts";
import { createGwServer } from "../packages/modelgw/src/index.ts";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };

// ---- L1:decideNext 四停止条件,判定者是纯函数 ----
ok(decideNext({ symptoms_total: 2, symptoms_covered: 2, retained: 1, excluded: 3, excluded_evidenced: 3, calls: 99, tokens: 0 }, { max_calls: 100, max_tokens: 5000 }).reason === "complete", "顶内且完备→正常收口非预算硬停");
ok(decideNext({ symptoms_total: 2, symptoms_covered: 2, retained: 1, excluded: 3, excluded_evidenced: 3, calls: 101, tokens: 0 }, { max_calls: 100, max_tokens: 5000 }).reason === "budget", "调用超顶→conclude/budget");
ok(decideNext({ symptoms_total: 2, symptoms_covered: 2, retained: 1, excluded: 3, excluded_evidenced: 3, calls: 0, tokens: 5001 }, { max_calls: 100, max_tokens: 5000 }).reason === "budget", "token 超顶→conclude/budget");
ok(decideNext({ symptoms_total: 2, symptoms_covered: 2, retained: 1, excluded: 3, excluded_evidenced: 3, calls: 5, tokens: 100 }, { max_calls: 100, max_tokens: 5000 }).reason === "complete", "症状全覆盖+排他完成→conclude/complete");
ok(decideNext({ symptoms_total: 4, symptoms_covered: 1, retained: 3, excluded: 0, excluded_evidenced: 0, calls: 5, tokens: 100 }, { max_calls: 100, max_tokens: 5000 }).action === "escalate", "低置信→escalate");
ok(decideNext({ symptoms_total: 2, symptoms_covered: 2, retained: 2, excluded: 3, excluded_evidenced: 3, calls: 5, tokens: 100 }, { max_calls: 100, max_tokens: 5000 }).action === "continue", "未收口但置信够→continue");
ok(confidenceOf({ symptoms_total: 4, symptoms_covered: 2, retained: 1, excluded: 1, excluded_evidenced: 1 }) > confidenceOf({ symptoms_total: 4, symptoms_covered: 1, retained: 3, excluded: 0, excluded_evidenced: 0 }), "置信度随覆盖/排他单调升");

// ---- L1:sanitizeReport 无证据 claim 机械降级 ----
const sr = sanitizeReport({
  symptoms: [{ text: "500 激增", evidence: ["log:a.log:10-12"] }],
  findings: [
    { claim: "连接池耗尽", status: "confirmed", evidence: [{ type: "log", ref: "a.log:120", quote: "pool exhausted" }] },
    { claim: "疑似 GC 停顿", status: "confirmed", evidence: [] },
    { claim: "坏证据格式", status: "confirmed", evidence: [{ ref: "只有ref无type" }] },
  ],
  retained: 1, excluded: 2,
});
ok(sr.clean.findings.length === 1 && sr.clean.findings[0].claim === "连接池耗尽", "仅带 type+ref 证据的 claim 进 findings");
ok(sr.demoted === 2 && sr.clean.pending_hypotheses.length === 2, "无证据 claim 降级进 pending(计数留痕)");

// ---- L2:票级硬顶在网关预检执法 ----
const state = mkdtempSync(join(tmpdir(), "triage-"));
const engine = new Engine(state);
const CFG = { default_alias: "cheap", aliases: { cheap: { base: "", key: "k", model: "m", class: "s", transport: "local", cost_per_1k_in: 0.02, cost_per_1k_out: 0 } } };
const upstream = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "u", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "x" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } } }));
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
CFG.aliases.cheap.base = `http://127.0.0.1:${upstream.address().port}/v1`;
const gw = createGwServer({ config: structuredClone(CFG), reload: () => CFG, recordLedger: (r) => engine.recordLedger(r), ticketOverBudget: (t) => engine.ticketOverBudget(t) });
await new Promise((r) => gw.listen(0, "127.0.0.1", r));
const gwPort = gw.address().port;

const tk = engine.submit({ text: "排查 500 激增", kind: "triage", maxCalls: 2, maxTokens: 200000 });
ok(engine.ticketOverBudget(tk.ticketId) === null, "新票未超票级顶");
const call = () => fetch(`http://127.0.0.1:${gwPort}/v1/chat/completions`, {
  method: "POST", headers: { "content-type": "application/json", "x-mastrap-attribution": JSON.stringify({ ticket: tk.ticketId }) },
  body: JSON.stringify({ model: "cheap", messages: [{ role: "user", content: "hi" }] }),
});
const r1 = await call(); const r2 = await call(); const r3 = await call();
ok(r1.status === 200 && r2.status === 200, "顶内调用放行(2 次)");
ok(r3.status === 429, "第 3 次达票级调用顶(2≥2)→拒下一笔");
const r3body = await r3.json();
ok(String(r3body?.error?.message ?? "").includes("票级调用上限"), "429 拒因写明票级上限");

// ---- L2:报告降级留痕 ----
const rr = engine.reportJsonSet(tk.ticketId, { findings: [{ claim: "有证", status: "confirmed", evidence: [{ type: "log", ref: "x:1", quote: "q" }] }, { claim: "无证", status: "confirmed", evidence: [] }], retained: 1 });
ok(rr.ok && rr.demoted === 1, "reportJsonSet 降级 1 条无证据 claim");
const dlev = engine.db.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='triage.demoted' AND subject=?").get(`ticket:${tk.ticketId}`);
ok(dlev.n === 1, "triage.demoted 域事件恰一条");
ok(engine.ticketShow(tk.ticketId).ticket.kind === "triage", "票面 kind=triage 持久化");

// ---- L2:人回合反问必须给候选 → 回执恢复 working ----
const ask = engine.askHuman(tk.ticketId, { question: "重启发生在部署前还是后?", options: ["部署前", "部署后"], defaultOption: "部署后" });
ok(ask.ok && engine.getTicket(tk.ticketId).stage === "waiting_human", "反问带候选→waiting_human");
ok(!engine.askHuman(tk.ticketId, { question: "开放式?", options: [] }).ok, "空候选(开放式追问)被拒");
ok(!engine.replyHuman(tk.ticketId, "候选外").ok, "候选外的回执被拒");
ok(engine.replyHuman(tk.ticketId, "部署前").ok && engine.getTicket(tk.ticketId).stage === "working", "合法回执→working");

// ---- L2:超时人回合按默认 assumed ----
const tk2 = engine.submit({ text: "排查内存泄漏", kind: "triage" });
engine.askHuman(tk2.ticketId, { question: "近期改过缓存?", options: ["是", "否"], defaultOption: "否", deadlineHours: -1 });
ok(engine.recoverHumanTimeouts() === 1, "超时人回合被回收");
const stack2 = JSON.parse(engine.getTicket(tk2.ticketId).human);
ok(stack2[0].answer === "否" && stack2[0].assumed === true && engine.getTicket(tk2.ticketId).stage === "working", "超时按默认选项继续并标 assumed");

// ---- CLI:triage decide 用票面预算 + 台账权威计数 ----
const cli = spawnSync(process.execPath, ["packages/cli/src/main.ts", "triage", "decide", "--ticket", tk.ticketId, "--json", JSON.stringify({ symptoms_total: 2, symptoms_covered: 2, retained: 1, excluded: 3, excluded_evidenced: 3 })], { env: { ...process.env, MASTRAPI_HOME: state }, encoding: "utf8" });
const cliOut = JSON.parse(cli.stdout.trim().split("\n").pop());
ok(cliOut.used.calls === 2 && cliOut.budget.calls === 2, "CLI decide 台账 calls=2、票面预算 calls=2(被拒次不记账)");
ok(cliOut.reason === "budget" || cliOut.action === "conclude", "CLI decide 判超限收口(台账不信任模型自报)");

engine.db.close();
gw.close();
upstream.close();
rmSync(state, { recursive: true, force: true });
if (fails) { console.log(`\n${fails} FAILURES`); process.exit(1); }
console.log("\ntriage-test: all green");
