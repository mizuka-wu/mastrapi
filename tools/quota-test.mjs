// M9 自控验收:具名票=已验证归因(冒充无效)、hard 日预算 429 执法、soft 每日一条、scope 卡访问面、legacy 零变化。CI 常跑。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { createGwServer, makeAuthGate } from "../packages/modelgw/src/index.ts";

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

const PRINCIPALS = {
  "bob-tok": { user: "bob", scope: "chat", hard_cny: 0.05, soft_cny: 0.03 },
  "eye-tok": { user: "viewer", scope: "panel" },
};
const CFG = {
  default_alias: "cheap",
  aliases: {
    // 每次调用成本 = 1000 in × 0.02/1k = 0.02 元(确定性,喂预算断言)
    cheap: { base: "", key: "k", model: "m", class: "s", transport: "local", cost_per_1k_in: 0.02, cost_per_1k_out: 0 },
  },
};

// 桩上游:固定 usage 的 chat completion
const upstream = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: "u", object: "chat.completion", created: 0, model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } },
  }));
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
CFG.aliases.cheap.base = `http://127.0.0.1:${upstream.address().port}/v1`;

const state = mkdtempSync(join(tmpdir(), "quota-"));
const engine = new Engine(state);
const config = structuredClone(CFG);
const srv = createGwServer({
  config,
  reload: () => config,
  // 与 cli 同款收口:ledger 记账 + soft 报警(每人每天一条)
  recordLedger: (rec) => {
    engine.recordLedger(rec);
    if (rec.user) {
      const def = Object.values(PRINCIPALS).find((d) => d.user === rec.user);
      if (def?.soft_cny) engine.maybeSoftBudget(rec.user, def.soft_cny);
    }
  },
  dayCost: (u) => engine.dayCost(u),
  auth: makeAuthGate("root-tok", () => PRINCIPALS),
  admin: (req, res, url) => {
    if (url.pathname === "/panel/state") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return true;
    }
    return false;
  },
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;

const chat = (auth, attrUser) =>
  fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${auth}`, ...(attrUser ? { "x-mastrap-attribution": JSON.stringify({ user: attrUser, purpose: "test" }) } : {}) },
    body: JSON.stringify({ model: "cheap", messages: [{ role: "user", content: "hi" }] }),
  });

// 1 已验证归因:bob 持票冒充 alice → ledger 记 bob
{
  const r = await chat("bob-tok", "alice");
  ok(r.status === 200, `bob 首次调用应放行, got ${r.status}`);
  const rows = engine.db.prepare("SELECT user,purpose,cost FROM usage_ledger WHERE user='bob'").all();
  ok(rows.length === 1 && rows[0].user === "bob", `归因必须票面=bob(冒充作废): ${JSON.stringify(rows)}`);
  ok(Math.abs(rows[0].cost - 0.02) < 1e-9, `成本入账 ${rows[0].cost}`);
  ok(Math.abs(engine.dayCost("bob") - 0.02) < 1e-9, "dayCost 同步");
}
// 2 hard 执法:预检=达顶后拒下一笔(单笔内不可撤销,最多超一笔);0.02×3=0.06 越 0.05 → 第四次 429
{
  ok((await chat("bob-tok")).status === 200, "第二次(0.04<hard)应放行");
  // soft 0.03 已被第二次越过:domain_events 恰一条
  const softs = engine.db.prepare("SELECT COUNT(*) AS n FROM domain_events WHERE type='budget.soft' AND subject='user:bob'").get();
  ok(softs.n === 1, `soft 报警每日恰一条, got ${softs.n}`);
  ok((await chat("bob-tok")).status === 200, "第三次(0.04<hard 预检时)放行,允许最后一笔越顶");
  const r = await chat("bob-tok");
  ok(r.status === 429, `hard 0.05 已越(0.06),第四次应 429, got ${r.status}`);
  ok(JSON.stringify(await r.json()).includes("预算"), "429 说明含预算");
  ok(engine.db.prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE user='bob'").get().n === 3, "被拒调用不进 ledger(零模型流量)");
  ok(softs.n === 1 && engine.db.prepare("SELECT COUNT(*) AS n FROM domain_events WHERE type='budget.soft' AND subject='user:bob'").get().n === 1, "soft 仍一条");
}
// 3 scope:panel 票能看面板、碰模型端点 403
{
  ok((await (await fetch(`${base}/panel/state`, { headers: { authorization: "Bearer eye-tok" } })).status) === 200, "panel 票看面板");
  const r = await chat("eye-tok");
  ok(r.status === 403, `panel 票打模型端点应 403, got ${r.status}`);
  ok((await (await fetch(`${base}/panel/state`)).status) === 401, "无票面板 401");
}
// 4 legacy 共享票:全部放行 + 归因维持自报(存量零变化)
{
  const r = await chat("root-tok", "whoever");
  ok(r.status === 200, "legacy 票放行");
  const row = engine.db.prepare("SELECT user FROM usage_ledger WHERE purpose='test' ORDER BY id DESC LIMIT 1").get();
  ok(row.user === "whoever", `legacy 不覆盖自报归因: ${JSON.stringify(row)}`);
}
// 5 cookie 流转:bob 换 cookie → 面板可看;check 回显票面 user
{
  const a = await fetch(`${base}/v1/auth`, { method: "POST", body: JSON.stringify({ token: "bob-tok" }) });
  ok(a.status === 200, "bob cookie 换取");
  const cookie = (a.headers.getSetCookie?.()[0] ?? a.headers.get("set-cookie") ?? "").split(";")[0];
  ok(cookie.startsWith("mastrapi_token=bob-tok"), `cookie 携带具名票: ${cookie}`);
  ok((await (await fetch(`${base}/panel/state`, { headers: { cookie } })).status) === 200, "cookie 看面板");
  const c = await (await fetch(`${base}/v1/auth/check`, { headers: { authorization: "Bearer eye-tok" } })).json();
  ok(c.ok && c.user === "viewer", `check 回显票面 user: ${JSON.stringify(c)}`);
}

srv.close();
upstream.close();
engine.db.close();
rmSync(state, { recursive: true, force: true });
console.log("quota: all ok");
