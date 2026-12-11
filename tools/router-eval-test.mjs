// Router eval 集:假 gw 按脚本应答,场景断言 Router 的决策形态(派单/澄清/远程算力/盘点直答)。CI 常跑。
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { Router } from "../packages/router/src/router.ts";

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
const toolResp = (name, args) => ({
  id: "c", object: "chat.completion", created: 0, model: "e",
  choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_" + Math.random().toString(36).slice(2), type: "function", function: { name, arguments: JSON.stringify(args) } }] } }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

async function scenario(script, { execs, wiki } = {}) {
  const captured = [];
  const gw = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      captured.push(JSON.parse(b));
      const resp = script.shift();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(resp ?? textResp("(脚本外请求:不该发生)")));
    });
  });
  await new Promise((r) => gw.listen(0, "127.0.0.1", r));
  const state = mkdtempSync(join(tmpdir(), "eval-"));
  for (const [p, body] of Object.entries(wiki ?? {})) {
    mkdirSync(join(state, "wiki", p.split("/")[0]), { recursive: true });
    writeFileSync(join(state, "wiki", p), body);
  }
  const engine = new Engine(state);
  const router = new Router({ engine, db: engine.db, gwBaseUrl: `http://127.0.0.1:${gw.address().port}/v1`, alias: "e", execs });
  const reply = await router.chat({ user: "eval", channel: "eval", session: "s" }, "__TEXT__");
  gw.close();
  engine.db.close();
  rmSync(state, { recursive: true, force: true });
  return { reply, captured };
}

// S1 派单:tool_call submit_task → 引擎真落单 → 收尾文本
{
  const { reply, captured } = await scenario([toolResp("submit_task", { text: "整理季度报表并给出摘要", alias: "worker" }), textResp("已派单")]);
  ok(reply.tickets.length === 1 && reply.tickets[0].startsWith("tkt_"), `应派单成功, got ${JSON.stringify(reply.tickets)}`);
  ok(reply.reply === "已派单" && reply.toolCalls[0].tool === "submit_task", "审计含 submit_task");
  ok(captured[1].messages.some((m) => m.role === "tool"), "第二轮应带工具回执");
  ok(captured[0].messages[0].role === "system" && captured[0].tools, "首轮带 system 指令与工具面");
}
// S2 模糊输入:直接澄清,零工具
{
  const { reply, captured } = await scenario([textResp("要给哪个用户跑？说清楚再派单")]);
  ok(captured.length === 1, "澄清场景只应一轮模型调用");
  ok(reply.toolCalls.length === 0 && reply.reply.includes("哪个用户"), "零工具+原文回显");
}
// S3 远程算力:remote_exec 走 stub provider,不派工单
{
  let ran = null;
  const bus = {
    list: () => [{ name: "stub" }],
    get: () => ({
      name: "stub",
      run: async (i) => {
        ran = i;
        return { ok: true, output: "1092" };
      },
    }),
  };
  const { reply } = await scenario([toolResp("remote_exec", { code: "return args.a*args.b+args.c", args: { a: 23, b: 47, c: 11 } }), textResp("1092")], { execs: bus });
  ok(ran && ran.args.a === 23, "provider 应收到原始 code/args");
  ok(reply.toolCalls[0].tool === "remote_exec" && reply.toolCalls[0].result.output === "1092", "审计含 remote_exec 结果");
  ok(reply.tickets.length === 0, "远程算力不产生工单");
}
// S4 盘点直答:wiki 目录注入 system,"有哪些项目"零工具,且不派单
{
  const { reply, captured } = await scenario([textResp("已收录 demo(2页) 与 projx(1页)")], {
    wiki: { "demo/overview.md": "# demo", "demo/modules.md": "# mods", "projx/overview.md": "# projx" },
  });
  ok(captured[0].messages[0].content.includes("demo (2 pages)") && captured[0].messages[0].content.includes("projx (1 pages)"), "system 应含盘点注入");
  ok(reply.toolCalls.length === 0, "盘点问题零工具");
}
console.log("router-eval: 4 场景全过");
