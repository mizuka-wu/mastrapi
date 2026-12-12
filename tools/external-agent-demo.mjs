#!/usr/bin/env node
// M11 外跑任务演示:一个零依赖的"外部执行体"最小实现。
//
// 中心(daemon)永不主动连执行体;poller 自己上来领活(§32.3 拉取面):
//   poll(caps) → claim(CAS 单行) → heartbeat 续租 → 在"外面"干活 → report(outcome + 自报 usage)
//
// 用法(默认只领一单;--loop 持续领):
//   node tools/external-agent-demo.mjs --url http://127.0.0.1:3470 \
//     --caps model.remote,net --executor demo-agent --work-ms 1200
//
// 演示"外跑"的两种活:
//   --cmd 'node -e "console.log(2+2)"'   真的在外部机器上执行命令(输出进 report)
//   缺省                                 模拟干活(心跳续租 work-ms 毫秒)
//
// 其它开关:
//   --ttl-ms 60000           claim 租约长度(演示回收可调小)
//   --heartbeat-ms 400       心跳间隔
//   --tokens-in/--tokens-out/--cost  自报账(演示两本账 basis=reported_external)
//   --fail                   回写失败结果,验证票转 failed
//   --verify-late-report     收口后再回写一次,断言中心回 409(迟到结果不得覆盖新派发)
//   --token xxx / MASTRAPI_TOKEN     鉴权面开启时带 Bearer
//   --json                   机器可读输出(每步一行 JSON,活体测试用)
//
// 退出码:0=正常收口;2=没活/租约被回收(执行体应弃做);1=协议或执行错误。
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(`外跑执行体演示(M11 拉取面最小实现)

  node tools/external-agent-demo.mjs [--url http://127.0.0.1:3470] [--executor demo-agent]
    [--caps model.local,net] [--work-ms 1200] [--heartbeat-ms 400] [--ttl-ms 60000]
    [--cmd 'echo hello'] [--fail] [--verify-late-report] [--loop] [--json]

缺省只领一单;--cmd 在外部机器真跑命令(stdout 进 report),否则模拟计算。
退出码:0=收口,2=无活/租约被回收,1=协议错误。`);
  process.exit(0);
}
const flag = (name, fallback) => {
  const idx = argv.indexOf(`--${name}`);
  if (idx < 0) return fallback;
  const value = argv[idx + 1];
  return value !== undefined && !value.startsWith("--") ? value : "true";
};

const BASE = (flag("url", process.env.MASTRAPI_URL ?? "http://127.0.0.1:3470")).replace(/\/+$/, "");
const EXECUTOR = flag("executor", "demo-agent");
const CAPS = flag("caps", "model.local").split(",").map((s) => s.trim()).filter(Boolean);
const WORK_MS = Number(flag("work-ms", "1200"));
const HEARTBEAT_MS = Math.max(50, Number(flag("heartbeat-ms", String(Math.min(400, Math.max(50, WORK_MS / 3))))));
const TTL_MS = Number(flag("ttl-ms", "60000"));
const TOKENS_IN = Number(flag("tokens-in", "900"));
const TOKENS_OUT = Number(flag("tokens-out", "120"));
const COST = Number(flag("cost", "0.0042"));
const CMD = flag("cmd", "");
const FAIL = flag("fail", "false") === "true";
const VERIFY_LATE = flag("verify-late-report", "false") === "true";
const LOOP = flag("loop", "false") === "true";
const JSON_OUT = flag("json", "false") === "true";
const TOKEN = flag("token", process.env.MASTRAPI_TOKEN ?? "");

const say = (event, data = {}) => {
  if (JSON_OUT) console.log(JSON.stringify({ event, ...data }));
  else if (event === "poll") console.log(`poll    caps=${CAPS.join(",")} → ${data.tasks} 单可领`);
  else if (event === "claim") console.log(`claim   ${data.ticket} lease=${data.lease} ttl=${data.ttl_ms}ms`);
  else if (event === "heartbeat") console.log(`heartbeat ${data.lease} → ${data.expires_at}`);
  else if (event === "work") console.log(`work    ${data.detail}`);
  else if (event === "report") console.log(`report  ${data.ok ? "done" : "error"} usage=${data.tokens_in}/${data.tokens_out} cost=${data.cost}`);
  else if (event === "late-report") console.log(`late-report ${data.status} ${data.status === 409 ? "(拒绝,符合预期)" : "(异常)"}`);
  else console.log(event, data);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, body) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, ok: res.ok, data };
}

const runCmd = promisify(execFile);

async function runWork(brief) {
  if (!CMD) {
    return { detail: `模拟外部计算 ${WORK_MS}ms · ${brief.slice(0, 60)}`, result: `外部执行完成(模拟):${brief}` };
  }
  // 真在外部机器上跑:执行体的本地命令,证据就是 stdout/stderr。异步执行=心跳不被阻塞。
  const { stdout, stderr } = await runCmd("bash", ["-lc", CMD], { encoding: "utf8", timeout: Math.max(WORK_MS, 30_000) });
  return { detail: `cmd=${CMD}`, result: `外部命令输出:\n${(stdout || "").trim()}\n${(stderr || "").trim()}`.trim() };
}

/** 干一次活:领一单并在租约内收口。返回 {done}|{idle}|{gone}。 */
async function pullOnce() {
  const poll = await api("GET", `/v1/exec/poll?caps=${encodeURIComponent(CAPS.join(","))}&limit=1`);
  const tasks = poll.data?.tasks ?? [];
  say("poll", { tasks: tasks.length, status: poll.status });
  if (poll.status !== 200) throw new Error(`poll ${poll.status}: ${JSON.stringify(poll.data)}`);
  if (!tasks.length) return { idle: true };

  const t = tasks[0];
  const claim = await api("POST", "/v1/exec/claim", { executor: EXECUTOR, caps: CAPS, ticket_id: t.ticket_id, ttl_ms: TTL_MS });
  if (!claim.ok) {
    // taken/caps/stage 都是正常竞争结果,不崩:下一轮再抢或退出。
    say("claim", { ticket: t.ticket_id, lease: "-", ttl_ms: 0, status: claim.status, conflict: claim.data?.conflict });
    return { idle: true };
  }
  const lease = claim.data.leaseId;
  say("claim", { ticket: t.ticket_id, lease, ttl_ms: TTL_MS });

  let gone = false;
  let stopHeartbeat = false;
  const heartbeat = (async () => {
    while (!stopHeartbeat) {
      await sleep(HEARTBEAT_MS);
      if (stopHeartbeat) break;
      const hb = await api("POST", "/v1/exec/heartbeat", { lease_id: lease });
      if (hb.status === 410) {
        gone = true;
        say("heartbeat", { lease, expires_at: "gone(租约已回收,执行体必须弃做)" });
        break;
      }
      if (!hb.ok) throw new Error(`heartbeat ${hb.status}: ${JSON.stringify(hb.data)}`);
      say("heartbeat", { lease, expires_at: hb.data.expiresAt });
    }
  })();

  let work;
  try {
    work = await runWork(t.brief ?? t.title ?? "");
    if (!CMD) await sleep(WORK_MS);
  } finally {
    stopHeartbeat = true;
    await heartbeat;
  }
  if (gone) return { gone: true };
  say("work", { detail: work.detail, ticket: t.ticket_id });

  const report = await api("POST", "/v1/exec/report", {
    lease_id: lease,
    ok: !FAIL,
    result: FAIL ? undefined : work.result,
    error: FAIL ? "演示:外部执行体主动报失败" : undefined,
    usage: { tokens_in: TOKENS_IN, tokens_out: TOKENS_OUT, cost: COST },
  });
  if (report.status !== 200) {
    // 收口撞上过期=迟到回写,中心已留 exec.late_report;执行体如实退场。
    say("report", { ok: false, status: report.status, detail: JSON.stringify(report.data) });
    return { gone: true };
  }
  say("report", { ok: !FAIL, ticket: t.ticket_id, tokens_in: TOKENS_IN, tokens_out: TOKENS_OUT, cost: COST });

  if (VERIFY_LATE) {
    const late = await api("POST", "/v1/exec/report", { lease_id: lease, ok: true, result: "迟到的重复回写" });
    say("late-report", { status: late.status, ticket: t.ticket_id });
    if (late.status !== 409) throw new Error(`迟到回写应 409, got ${late.status}`);
  }
  return { done: t.ticket_id };
}

try {
  do {
    const r = await pullOnce();
    if (r.idle) {
      if (!LOOP) {
        say(JSON_OUT ? "idle" : "poll", { tasks: 0, detail: "无匹配任务(执行体能力不足也算正常)" });
        process.exitCode = 2;
        break;
      }
      await sleep(2000);
      continue;
    }
    if (r.gone) {
      process.exitCode = 2;
      break;
    }
  } while (LOOP);
} catch (e) {
  console.error("external-agent-demo:", e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
}
