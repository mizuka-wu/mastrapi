// M11 拉取面验收:external 派单 / caps 双 fail-closed / claim 唯一 / 租约心跳-过期-回收-attempt 弃单 /
// 迟到 report 拒绝留痕 / 两本账 basis 分列 / ExecRegistry 名册(waiting_exec/unavailable/busy/disabled)。
// 纯 engine 级,CI 常跑。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (cond, name) => { console.log(`${cond ? "ok  " : "FAIL"} ${name}`); if (!cond) fails++; };

const state = mkdtempSync(join(tmpdir(), "exec-"));
const engine = new Engine(state);

// 1) external 提交:无预建 assignment、无 launch_worker effect
const a = engine.submit({ text: "外跑:整理 CSV 并出图", user: "bob", execHint: "external", caps: ["model.remote", "net"] });
ok(a.assignmentId === "", "external submit 不预建 assignment");
ok(engine.getTicket(a.ticketId).stage === "queued", "external 停在 queued 等领取");
const pendingLaunch = engine.db.prepare("SELECT COUNT(*) n FROM effects WHERE payload LIKE ?").get(`%"${a.ticketId}"%`);
ok(pendingLaunch.n === 0, "external 不排 launch_worker");

// 2) poll 双 fail-closed:执行体能力不足/未声明 → 拿不到
ok(engine.execPoll([]).length === 0, "执行体未声明 caps=领不到任何");
ok(!engine.execPoll(["model.remote"]).some((t) => t.ticket_id === a.ticketId), "caps 不足不含该票");
const seen = engine.execPoll(["model.remote", "net", "exec"]);
ok(seen.some((t) => t.ticket_id === a.ticketId && t.caps.includes("net")), "caps 齐 → 可领");
ok(!seen.some((t) => t.ticket_id === a.ticketId && t.caps.includes("exec")), "票面 caps 只回声明集");

// 2b) 默认最小集:无声明任务只能被含 model.local 的执行体领
const b = engine.submit({ text: "外跑:默认能力任务", user: "bob", execHint: "external" });
ok(!engine.execPoll(["net"]).some((t) => t.ticket_id === b.ticketId), "未声明任务不给无 model.local 执行体");
ok(engine.execPoll(["model.local"]).some((t) => t.ticket_id === b.ticketId), "未声明任务=最小集可领");

// 2c) 非 external 票永不入 poll
const c = engine.submit({ text: "本机任务不进拉取面", user: "bob" });
ok(!engine.execPoll(["model.local", "model.remote", "net", "exec", "fs.read", "fs.write", "git"]).some((t) => t.ticket_id === c.ticketId), "legacy 票不进 poll");

// 3) claim 唯一 + 状态/能力闸
const cl1 = engine.execClaim("runner-x", a.ticketId, ["model.remote", "net"]);
ok(cl1.ok === true && cl1.leaseId.startsWith("lse_"), "claim 成功发租约");
const cl2 = engine.execClaim("runner-y", a.ticketId, ["model.remote", "net"]);
ok(cl2.ok === false && cl2.conflict === "taken", "二次 claim=conflict(taken)");
ok(engine.execClaim("runner-y", c.ticketId, ["model.local"]).conflict === "no_ticket", "非 external 票不可领");
ok(engine.getTicket(a.ticketId).stage === "working", "claim 后 working");
const asg = engine.db.prepare("SELECT * FROM assignment WHERE ticket_id=?").all(a.ticketId);
ok(asg.length === 1 && asg[0].status === "running" && asg[0].cwd === "external:runner-x", "租约即派遣(external 记账)");

// 4) heartbeat 续期 → report 收口 + 自报账 basis
const hb = engine.execHeartbeat(cl1.leaseId);
ok(hb.ok === true, "heartbeat 续期");
const rep = engine.execReport(cl1.leaseId, true, { result: "图已出", usage: { tokens_in: 900, tokens_out: 120, cost: 0.42 } });
ok(rep.ok === true, "report 收口");
ok(engine.getTicket(a.ticketId).stage === "ready", "report 后 ready");
const led = engine.db.prepare("SELECT * FROM usage_ledger WHERE ticket=?").all(a.ticketId);
ok(led.length === 1 && led[0].basis === "reported_external" && led[0].cost === 0.42, "自报账 basis=reported_external");
ok(led[0].user === "bob" && led[0].transport === "external", "自报账归因照票面 user");
const show = engine.ticketShow(a.ticketId);
ok(show.by_basis.length === 1 && show.by_basis[0].basis === "reported_external", "ticketShow by_basis 分列");
const rep2 = engine.execReport(cl1.leaseId, true, { result: "重复回写" });
ok(rep2.ok === false && rep2.rejected === "late", "重复回写(consumed)被拒");

// 5) 过期回收:attempt 递增、迟到回写留痕、三次弃单
const b2 = engine.submit({ text: "外跑:会过期的活", user: "bob", execHint: "external", caps: ["model.local"] });
const cl3 = engine.execClaim("runner-z", b2.ticketId, ["model.local"], 40); // 40ms TTL 观察回收
await sleep(80);
ok(engine.recoverExecLeases() === 1, "recover 回收 1 条");
ok(engine.getTicket(b2.ticketId).exec_attempts === 1 && engine.getTicket(b2.ticketId).stage === "queued", "回收后 attempt=1 回 queued");
ok(engine.execHeartbeat(cl3.leaseId).ok === false, "失效租约 heartbeat=gone");
const late = engine.execReport(cl3.leaseId, true, { result: "迟到的结果" });
ok(late.ok === false && late.rejected === "late", "过期租约迟到 report 被拒");
const lateEv = engine.db.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='exec.late_report' AND subject=?").get(`ticket:${b2.ticketId}`);
ok(lateEv.n >= 1, "迟到回写留痕 exec.late_report");
ok(engine.db.prepare("SELECT COUNT(*) n FROM assignment WHERE ticket_id=? AND status='failed' AND error='lease expired'").all(b2.ticketId).length === 1, "过期派遣记失败");
// 第二、第三次:attempt 到 MAX_ATTEMPTS 弃单
let claims = 0;
for (let i = 0; i < 4; i++) {
  const r = engine.execClaim("runner-z", b2.ticketId, ["model.local"], 30);
  if (r.ok) { claims++; await sleep(60); engine.recoverExecLeases(); }
  if (engine.getTicket(b2.ticketId).stage === "failed") break;
}
ok(engine.getTicket(b2.ticketId).stage === "failed" && engine.getTicket(b2.ticketId).exec_attempts === 3, "attempt 到顶弃单(3)");
const abEv = engine.db.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='exec.abandoned' AND subject=?").get(`ticket:${b2.ticketId}`);
ok(abEv.n === 1, "弃单事件恰好一条");
ok(claims === 2, "共 3 次尝试=首 claim+2 重领");

// 6) settled 默认不变(存量零变化):手插无 basis 记录读回 settled
engine.recordLedger({ gw_request_id: "g1", ts: new Date().toISOString(), user: "bob", channel: "cli", purpose: "worker", ticket: c.ticketId, assignment: null, provider: "p", model_id: "m", model_class: "s", tokens_in: 1, tokens_out: 1, cache_read: 0, reasoning: 0, transport: "local", status: "ok", latency_ms: 1, http_status: 200, cost: 0.01 });
const def = engine.db.prepare("SELECT basis FROM usage_ledger WHERE gw_request_id='g1'").get();
ok(def.basis === "settled", "缺省 basis=settled");
const mixed = engine.ticketShow(c.ticketId);
ok(mixed.by_basis.length === 1 && mixed.by_basis[0].basis === "settled", "settled 票分列不受外票影响");

// 7) ExecRegistry 名册:无人覆盖→waiting_exec;能覆盖→queued;poll 解锁;disabled/busy 闸
writeFileSync(join(state, "executors.json"), JSON.stringify([
  { id: "cloud-1", caps: ["net", "model.remote"], max_parallel: 1 },
  { id: "box", caps: ["model.local"] },
  { id: "off", caps: ["fs.read"], enabled: false },
]));
const d = engine.submit({ text: "外跑:名册无人能做", user: "bob", execHint: "external", caps: ["db"] });
ok(engine.getTicket(d.ticketId).stage === "waiting_exec", "名册无覆盖→waiting_exec(不静默排队)");
ok(engine.db.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='exec.unavailable' AND subject=?").get(`ticket:${d.ticketId}`).n === 1, "exec.unavailable 事件");
const e1 = engine.submit({ text: "外跑:名册有人做", user: "bob", execHint: "external", caps: ["net"] });
ok(engine.getTicket(e1.ticketId).stage === "queued", "名册有覆盖→queued");
ok(engine.execPoll(["db", "exec"], 5, "adhoc").some((t) => t.ticket_id === d.ticketId), "能力够的 poll 可解锁 waiting_exec");
ok(engine.getTicket(d.ticketId).stage === "queued", "解锁后回 queued");
ok(engine.db.prepare("SELECT COUNT(*) n FROM domain_events WHERE type='exec.resumed' AND subject=?").get(`ticket:${d.ticketId}`).n === 1, "exec.resumed 事件");
const clc = engine.execClaim("cloud-1", e1.ticketId, ["net"]);
ok(clc.ok === true, "cloud-1 领 net 票");
const e2 = engine.submit({ text: "外跑:超并发", user: "bob", execHint: "external", caps: ["net"] });
ok(engine.execClaim("cloud-1", e2.ticketId, ["net"]).conflict === "busy", "max_parallel=1 满→busy");
const g = engine.submit({ text: "外跑:停机执行体专属", user: "bob", execHint: "external", caps: ["fs.read"] });
ok(engine.getTicket(g.ticketId).stage === "waiting_exec", "disabled 执行体不算覆盖");
ok(engine.execClaim("off", g.ticketId, ["fs.read"]).conflict === "disabled", "disabled 执行体 claim 被拒");
ok(engine.db.prepare("SELECT last_seen FROM exec_health WHERE executor='adhoc'").get() !== undefined, "poll 带 executor 记健康");

engine.db.close();
rmSync(state, { recursive: true, force: true });
if (fails) { console.log(`\n${fails} FAILURES`); process.exit(1); }
console.log("\nexec-test: all green");
