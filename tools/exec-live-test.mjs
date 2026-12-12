// M11 活体验收:真 daemon + 真 CLI + 真"外部执行体"进程走完拉取面全链。
//
// 与 exec-test.mjs(engine 级状态机)互补:这里断的是"隔着一层 HTTP 的活体链路"——
//   daemon 起在临时 state/端口 → CLI submit --exec external → 演示执行体
//   poll/claim/heartbeat/report(经 /v1/exec/*)→ 面板/审计/CLI 读到 ready + 两本账分列;
//   再验 caps fail-closed、claim 唯一、租约过期回收、迟到 report 409 + 留痕。
// 全程隔离(MASTRAPI_HOME 临时目录 + 随机端口),CI 常跑,不碰本机 .mastrapi。
import { execFile, spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const ROOT = join(import.meta.dirname, "..");
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (cond, name) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${name}`);
  if (!cond) fails++;
};

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

const home = mkdtempSync(join(tmpdir(), "exec-live-"));
const port = await freePort();
const BASE = `http://127.0.0.1:${port}`;
const gw = JSON.parse(readFileSync(join(ROOT, "docs", "gw.example.json"), "utf8"));
gw.port = port;
writeFileSync(join(home, "gw.json"), JSON.stringify(gw, null, 2));

const env = { ...process.env, MASTRAPI_HOME: home };
const cli = (args) =>
  execFileSync(process.execPath, ["packages/cli/src/main.ts", ...args], { cwd: ROOT, env, encoding: "utf8", timeout: 60_000 });
const demo = (args) =>
  run(process.execPath, ["tools/external-agent-demo.mjs", "--url", BASE, ...args], { cwd: ROOT, env, encoding: "utf8", timeout: 60_000 });

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : undefined };
}
const get = (p) => api("GET", p);
const post = (p, b) => api("POST", p, b);

const daemon = spawn(process.execPath, ["packages/cli/src/main.ts", "start"], {
  cwd: ROOT,
  env,
  stdio: ["ignore", "pipe", "pipe"],
  detached: true, // 独立进程组:清理时连子进程一起收
});
let daemonLog = "";
daemon.stdout.on("data", (c) => (daemonLog += c));
daemon.stderr.on("data", (c) => (daemonLog += c));

async function stopDaemon() {
  if (daemon.exitCode !== null) return;
  try {
    process.kill(-daemon.pid, "SIGTERM");
  } catch {
    try {
      daemon.kill("SIGTERM");
    } catch {
      /* already gone */
    }
  }
  for (let i = 0; i < 50 && daemon.exitCode === null; i++) await sleep(100);
  if (daemon.exitCode === null) {
    try {
      process.kill(-daemon.pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

/** 轮询本地需求:等 state 到达目标 stage(活体异步,不 sleep 定长)。 */
async function waitStage(ticketId, stage, deadlineMs = 6000) {
  const until = Date.now() + deadlineMs;
  let last;
  while (Date.now() < until) {
    last = (await get(`/panel/state?ticket=${encodeURIComponent(ticketId)}`)).data?.detail;
    if (last?.ticket?.stage === stage) return last;
    await sleep(120);
  }
  return last;
}

let up = false;
try {
  for (let i = 0; i < 80; i++) {
    if (daemon.exitCode !== null) break;
    try {
      if ((await fetch(BASE + "/admin/health")).ok) {
        up = true;
        break;
      }
    } catch {
      /* not yet */
    }
    await sleep(250);
  }
  if (!up) throw new Error(`daemon 未起来(stage=${daemon.exitCode})\n${daemonLog}`);
  ok(true, "隔离 daemon 起来(随机端口 + 临时 MASTRAPI_HOME)");

  // ---- 1) 活体全链:CLI 派外部单 → 演示执行体领取/心跳/收口 → 各消费面读回
  const brief = "外跑演示:整理 CSV 并出图";
  const submitOut = cli(["submit", brief, "--exec", "external", "--caps", "model.remote,net", "--user", "demo", "--channel", "extern"]);
  const tid = /ticket (tkt_[0-9a-f]+)/.exec(submitOut)?.[1];
  ok(Boolean(tid), `CLI 派单返回票号: ${submitOut.trim()}`);
  ok(submitOut.includes("external:等 /v1/exec/poll 领取"), "CLI 明示 external 不走本机 worker");

  const localPoll = await get("/v1/exec/poll?caps=model.local");
  ok(!localPoll.data.tasks.some((t) => t.ticket_id === tid), "caps 不足的执行体 poll 不到该票(HTTP 面 fail-closed)");
  const seen = await get("/v1/exec/poll?caps=model.remote,net");
  ok(seen.data.tasks.some((t) => t.ticket_id === tid && t.caps.includes("net")), "caps 齐的执行体可领到(HTTP 面)");

  const demoOut = await demo([
    "--executor", "demo-agent",
    "--caps", "model.remote,net",
    "--work-ms", "500",
    "--heartbeat-ms", "150",
    "--tokens-in", "900",
    "--tokens-out", "120",
    "--cost", "0.42",
    "--verify-late-report",
    "--json",
  ]);
  const steps = demoOut.stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const ev = (name) => steps.filter((s) => s.event === name);
  ok(ev("poll").length === 1 && ev("claim").length === 1, "演示执行体 poll→claim");
  ok(ev("heartbeat").length >= 1, `演示执行体在干活期间心跳续租(${ev("heartbeat").length} 次)`);
  ok(ev("report").some((s) => s.ok && s.ticket === tid), "演示执行体回写成功");
  ok(ev("late-report")?.[0]?.status === 409, "重复/迟到回写经 HTTP 回 409 被拒");

  const detail = await waitStage(tid, "ready");
  const ticket = detail?.ticket;
  ok(ticket?.stage === "ready", `活体票收口 ready (实际 ${ticket?.stage})`);
  ok(detail.assignments.length === 1 && detail.assignments[0].cwd === "external:demo-agent", "派遣记账为 external:<执行体>");
  ok(detail.assignments[0].status === "done", "派遣状态 done");
  ok(detail.by_basis.length === 1 && detail.by_basis[0].basis === "reported_external" && detail.by_basis[0].cost === 0.42, "两本账分列:reported_external 自报 ¥0.42");

  const show = cli(["show", tid]);
  ok(/stage\s+ready/.test(show), "CLI show 读到 ready");
  ok(show.includes("external") && show.includes("model.remote,net"), "CLI show 展示 external + 能力声明");
  ok(show.includes("reported_external") && show.includes("0.4200"), "CLI show 按 basis 分列自报账");
  ok(/claimed by demo-agent/.test(show), "CLI show 时间线含 claim 证据");

  const audit = await get(`/panel/audit?ticket=${encodeURIComponent(tid)}`);
  const types = new Set(audit.data.events.map((e) => e.type));
  ok(types.has("ticket.created") && types.has("exec.claimed") && types.has("exec.reported"), "审计包含 created/claimed/reported 事件");
  ok(types.has("exec.late_report"), "迟到回写留痕 exec.late_report");
  const led = audit.data.ledger.find((l) => l.basis === "reported_external");
  ok(led?.ticket === tid && led.transport === "external" && led.user === "demo", "审计包账行归因照票面 user + transport=external");

  const usage = await get("/v1/usage");
  const row = usage.data.rows.find((r) => r.transport === "external" && r.purpose === "exec.external");
  ok(row?.basis === "reported_external" && row.calls === 1 && row.cost === 0.42, "GET /v1/usage 汇总按 basis 分列");

  const page = await (await fetch(BASE + "/panel")).text();
  ok(page.includes("<th>basis</th>"), "面板用量表带 basis 列(静态壳)");
  ok(page.includes(".st-waiting_exec"), "面板支持 waiting_exec 阶段样式");

  // ---- 1b) 真外跑：--cmd 在“外部机器”上执行真实命令,stdout 进报告
  const cmdBrief = "外跑:在外部环境数一遍行数";
  const cmdSubmit = cli(["submit", cmdBrief, "--exec", "external", "--caps", "model.local", "--user", "demo", "--channel", "extern"]);
  const ctid = /ticket (tkt_[0-9a-f]+)/.exec(cmdSubmit)?.[1];
  const cmdOut = await demo([
    "--executor", "cmd-runner",
    "--caps", "model.local",
    "--work-ms", "50",
    "--heartbeat-ms", "200",
    "--cmd", "echo rows=42",
    "--json",
  ]);
  const cmdSteps = cmdOut.stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  ok(cmdSteps.some((s) => s.event === "report" && s.ok), "--cmd 模式在外部环境执行命令并回写成功");
  const cdetail = await waitStage(ctid, "ready");
  ok(cdetail?.ticket?.report?.includes("外部命令输出") && cdetail.ticket.report.includes("rows=42"), "报告含外部命令真实 stdout(rows=42)");

  // ---- 2) 活体负向:capability 闸 / claim 唯一 / 租约过期回收 / 心跳 gone / 迟到拒绝
  const b = await post("/v1/admin/submit", {
    text: "外跑:租约回收演示",
    user: "demo",
    channel: "extern",
    execHint: "external",
    caps: ["net"],
  });
  const bid = b.data.ticketId;
  ok(b.status === 201 && b.data.assignmentId === "", "HTTP 派外部单:201 且不预建 assignment");

  const wrong = await post("/v1/exec/claim", { executor: "late-runner", caps: ["model.local"], ticket_id: bid });
  ok(wrong.status === 409 && wrong.data.conflict === "caps", "能力不足 claim=409 caps");

  const c1 = await post("/v1/exec/claim", { executor: "late-runner", caps: ["net"], ticket_id: bid, ttl_ms: 1200 });
  ok(c1.status === 200 && c1.data.leaseId.startsWith("lse_"), "能力匹配 claim 成功发租约");
  const c2 = await post("/v1/exec/claim", { executor: "other-runner", caps: ["net"], ticket_id: bid });
  ok(c2.status === 409 && c2.data.conflict === "taken", "并发二次 claim=409 taken(唯一成功者)");
  ok((await get(`/panel/state?ticket=${bid}`)).data.detail.ticket.stage === "working", "claim 后 working");

  // 不心跳,等 watchdog(tick 400ms)回收 1200ms 租约
  const reclaimed = await (async () => {
    const until = Date.now() + 8000;
    let d;
    while (Date.now() < until) {
      d = (await get(`/panel/state?ticket=${encodeURIComponent(bid)}`)).data.detail;
      if (d.ticket.stage === "queued" && d.ticket.exec_attempts === 1) return d;
      await sleep(150);
    }
    return d;
  })();
  ok(reclaimed?.ticket.stage === "queued" && reclaimed.ticket.exec_attempts === 1, "过期租约被 watchdog 回收 → queued + attempt=1");
  ok(reclaimed.assignments.some((a) => a.status === "failed" && a.error === "lease expired"), "回收把派遣记 failed(lease expired)");

  const dead = await post("/v1/exec/heartbeat", { lease_id: c1.data.leaseId });
  ok(dead.status === 410 && dead.data.gone === true, "失效租约 heartbeat=410 gone(执行体必须弃做)");
  const late = await post("/v1/exec/report", { lease_id: c1.data.leaseId, ok: true, result: "迟到的结果" });
  ok(late.status === 409, "过期租约 report=409 迟到拒绝");
  const baudit = await get(`/panel/audit?ticket=${encodeURIComponent(bid)}`);
  ok(baudit.data.events.some((e) => e.type === "exec.late_report"), "回收票的迟到回写同样留痕");
} catch (e) {
  console.error("FAIL: 活体验收异常:", e instanceof Error ? e.message : e);
  if (daemonLog) console.error(daemonLog.trim().split("\n").slice(-15).join("\n"));
  fails++;
} finally {
  await stopDaemon();
  rmSync(home, { recursive: true, force: true });
}

if (fails) {
  console.log(`\n${fails} FAILURES`);
  process.exit(1);
}
console.log("\nexec-live-test: all green(活体 daemon + 外部执行体进程全链)");
