// Router 历史折叠验收:foldHistory 纯函数边界 + chat 全链(假 gw 捕获 prompt)。CI 常跑。
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { Router, foldHistory } from "../packages/router/src/router.ts";

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

// —— 纯函数
{
  const small = [{ role: "user", content: "a" }, { role: "assistant", content: "b" }];
  ok(foldHistory(small, 12).length === 2 && foldHistory(small, 12)[0].content === "a", "≤keep 应逐字原样");
  const big = Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? "user" : "assistant", content: "x".repeat(100) + i }));
  const f = foldHistory(big, 12);
  ok(f.length === 13, `200 条应折成 1+12, got ${f.length}`);
  ok(f[0].content.startsWith("【 conversation digest") && f[0].content.includes("…"), "超限摘要应保近舍远");
  ok(f[12].content.endsWith("199"), "最后一条应是最新原文");
}

// —— chat 全链
const captured = [];
const gw = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    captured.push(JSON.parse(b));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "c1", object: "chat.completion", created: 0, model: "main", choices: [{ index: 0, message: { role: "assistant", content: "好的" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }));
  });
});
await new Promise((r) => gw.listen(0, "127.0.0.1", r));
const state = mkdtempSync(join(tmpdir(), "fold-"));
const engine = new Engine(state);
const router = new Router({ engine, db: engine.db, gwBaseUrl: `http://127.0.0.1:${gw.address().port}/v1`, alias: "main" });
for (let i = 0; i < 40; i++) router.store.append("s1", i % 2 ? "user" : "assistant", `m${i} ` + "长".repeat(80));
const reply = await router.chat({ user: "t", channel: "cli", session: "s1" }, "继续");
ok(reply.reply === "好的", "chat 应答");
const msgs = captured[0].messages;
ok(msgs[0].role === "system", "system 指令应居首");
ok(msgs[1].role === "user" && msgs[1].content.startsWith("【 conversation digest"), "system 后首条应是折叠纪要");
ok(!JSON.stringify(msgs).includes("m0 长长"), "老消息不应以原文出现");
ok(!msgs[1].content.includes("m39"), "纪要不含最近 keep 范围");
const ctxStr = JSON.stringify(msgs);
ok(ctxStr.includes("m39 ") && ctxStr.includes("m28 "), "最近 12 条原文在场");
ok(msgs.filter((m) => m.role === "system").length === 1, "system 指令仍居首且唯一");
// 纪要条目里的换行/超长已压缩:每条 ≤60 正文
const digestLines = msgs[1].content.split("\n").slice(1);
ok(digestLines.every((l) => l.length <= 66), "纪要单行应截断到 60 字级");
gw.close();
engine.db.close();
rmSync(state, { recursive: true, force: true });
console.log("router-fold: 全部通过");
