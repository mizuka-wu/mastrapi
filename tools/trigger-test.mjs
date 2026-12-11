// M8 主动性验收:两级过滤(规则零调用/模型 YES-NO)、去重、watchdog 停顿检测与免过滤直审、失败退避。CI 常跑。
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, utimesSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { Router } from "../packages/router/src/router.ts";
import { Triage } from "../packages/router/src/triage.ts";

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

const textResp = (content) => ({
  id: "c", object: "chat.completion", created: 0, model: "e",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

// 假 gw:按脚本应答;记录每次调用的 body+归因头+是否带工具(router 调用特征)
async function harness(script, triageOpts) {
  const captured = [];
  let failNext = false;
  const gw = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const body = JSON.parse(b);
      captured.push({ body, attribution: req.headers["x-mastrap-attribution"], router: Array.isArray(body.tools) });
      if (failNext) {
        failNext = false;
        res.writeHead(500);
        res.end("{}");
        return;
      }
      const resp = script.shift();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(resp ?? textResp("(脚本外请求:不该发生)")));
    });
  });
  await new Promise((r) => gw.listen(0, "127.0.0.1", r));
  const state = mkdtempSync(join(tmpdir(), "trg-"));
  const engine = new Engine(state);
  const router = new Router({ engine, db: engine.db, gwBaseUrl: `http://127.0.0.1:${gw.address().port}/v1`, alias: "e" });
  const triage = new Triage(engine, router, { gwBaseUrl: `http://127.0.0.1:${gw.address().port}/v1`, ...triageOpts });
  return {
    engine,
    captured,
    triage,
    breakGw: () => (failNext = true),
    close: () => {
      gw.close();
      engine.db.close();
      rmSync(state, { recursive: true, force: true });
    },
  };
}

// S1 规则 ignore:零模型调用(这是"ignore 不花钱"的硬断言)
{
  const h = await harness([], { rules: [{ kind: "noise", match: "点赞|广告", action: "ignore" }] });
  h.engine.addTrigger({ source: "group", kind: "noise", text: "群里有人发了条广告" });
  await h.triage.tick();
  ok(h.captured.length === 0, `规则吞掉应零模型调用, got ${h.captured.length}`);
  const row = h.engine.listTriggers(5)[0];
  ok(row.status === "ignored" && row.verdict_by === "rule", `rule ignore: ${JSON.stringify(row)}`);
  h.close();
}

// S2 key 去重:同 key pending 中再入队直接吞
{
  const h = await harness([textResp("知道了")], {});
  const a = h.engine.addTrigger({ source: "api", kind: "note", text: "事件一", key: "k1" });
  const b = h.engine.addTrigger({ source: "api", kind: "note", text: "事件一重复", key: "k1" });
  ok(!a.deduped && b.deduped && a.triggerId === b.triggerId, "同 key 应去重且返回原 id");
  await h.triage.tick();
  ok(h.engine.listTriggers(5).filter((r) => r.kind === "note").length === 1, "去重后队列只有一条");
  h.close();
}

// S3 过滤模型 NO:一次 filter 调用(purpose=filter),Router 零调用
{
  const h = await harness([textResp("NO")], { filterAlias: "tiny" });
  h.engine.addTrigger({ source: "rss", kind: "article", text: "某博客更新了一篇水文" });
  await h.triage.tick();
  ok(h.captured.length === 1, `NO 只应一次模型调用, got ${h.captured.length}`);
  ok(JSON.parse(h.captured[0].attribution).purpose === "filter", "过滤调用 purpose=filter 入账");
  ok(!h.captured[0].router, "filter 调用不带工具面(极小请求)");
  const row = h.engine.listTriggers(5)[0];
  ok(row.status === "ignored" && row.verdict_by === "model", `model ignore: ${JSON.stringify(row)}`);
  h.close();
}

// S4 过滤模型 YES → 送审 Router(model 判决 → routed)
{
  const h = await harness([textResp("YES"), textResp("已派单诊断")], { filterAlias: "tiny" });
  h.engine.addTrigger({ source: "ci", kind: "build.failed", text: "CI 挂了:测试套件失败" });
  await h.triage.tick();
  ok(h.captured.length === 2 && h.captured[1].router, "YES 应第二行进 Router(带工具面)");
  const row = h.engine.listTriggers(5)[0];
  ok(row.status === "routed" && row.verdict_by === "model" && row.verdict.includes("已派单诊断"), `routed: ${JSON.stringify(row)}`);
  h.close();
}

// S5 watchdog:working 无进展 → 事件免过滤直审;同一停顿点不重复报警
{
  const h = await harness([textResp("继续等待")], { stallMs: 60_000 });
  const { ticketId, assignmentId } = h.engine.submit({ text: "长跑任务" });
  const sessDir = join(h.engine.stateDir, "sess");
  mkdirSync(sessDir, { recursive: true });
  const f = join(sessDir, "session.jsonl");
  writeFileSync(f, "{}\n");
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(f, old, old); // 会话文件停在 10 分钟前 = 卡死信号
  h.engine.markAssignmentStarted(assignmentId, h.engine.stateDir, sessDir, 4242);
  // started_ts 回拨 10 分钟:停顿判定必须确定性(否则 started=now 与 stallMs=1 竞争)
  h.engine.db.prepare("UPDATE assignment SET started_ts=? WHERE id=?").run(old.toISOString(), assignmentId);
  await h.triage.tick();
  const wd = h.engine.listTriggers(10).find((r) => r.kind === "watchdog");
  ok(wd && wd.status === "routed" && wd.verdict_by === "watchdog", `watchdog 免过滤直审: ${JSON.stringify(wd)}`);
  ok(h.captured.length === 1 && h.captured[0].router, "watchdog 只走 Router 一次,无 filter 调用");
  h.captured.length = 0;
  await h.triage.tick(); // 再巡检:同一进展点,去重吞掉
  ok(h.captured.length === 0 && h.engine.listTriggers(10).filter((r) => r.kind === "watchdog").length === 1, "同一停顿点只报一次");
  writeFileSync(f, "{}\n{}\n"); // worker 恢复写会话 = 新进展点 → 若再卡可再报
  await h.triage.tick();
  ok(h.engine.listTriggers(10).filter((r) => r.kind === "watchdog").length === 1, "刚更新不该立刻再报");
  h.close();
}

// S6 过滤调用挂 → pending+退避,事件不丢
{
  const h = await harness([], { filterAlias: "tiny" });
  h.engine.addTrigger({ source: "rss", kind: "article", text: "待过滤事件" });
  h.breakGw();
  await h.triage.tick();
  const row = h.engine.listTriggers(5)[0];
  ok(row.status === "pending" && row.next_ts, `失败退避回 pending: ${JSON.stringify(row)}`);
  h.close();
}

// S7 无 router 配置:failed 显式失败,不静默
{
  const h = await harness([], {});
  const bad = new Triage(h.engine, undefined, { gwBaseUrl: "http://127.0.0.1:1/v1" });
  h.engine.addTrigger({ source: "api", kind: "x", text: "无处送审" });
  await bad.tick();
  const row = h.engine.listTriggers(5)[0];
  ok(row.status === "failed" && row.verdict.includes("router"), `无 router → failed: ${JSON.stringify(row)}`);
  h.close();
}

console.log("trigger: all ok");
