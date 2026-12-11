// ext v2 验收(纯进程内,无网络依赖除本地 stub):
//  1. requires 拓扑装载 + provides→api.deps 注入
//  2. 缺依赖 / 依赖环:只失败受影响子树,其余照常装载
//  3. permissions 硬闸:未声明即抛(含空声明下 log 等非闸面仍可用);声明面正常放行
//  4. api.exec 注册 → Router remote_exec 工具全链(存在性/默认提供者/结果映射/审计/未知提供者报错)
//  5. 真 extensions/cfworker.ts 对 stub CF runner(真 HTTP,按 cf/runner worker.ts 契约应答):
//     health 映射、/tasks 请求体+bearer、done/401 两类响应映射、exec 未声明权限时装载失败
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { ExtensionHost, ExecRegistry } from "../packages/ext/src/index.ts";
import { createRouterTools } from "../packages/router/src/tools.ts";

function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

const dir = mkdtempSync(join(tmpdir(), "extv2-"));
const ORDER = join(dir, "order.log");
writeFileSync(ORDER, "");
const head = `import { appendFileSync } from "node:fs";\nconst mark = (s) => appendFileSync(${JSON.stringify(ORDER)}, s + "\\n");\n`;
const P = (name, body) => {
  const p = join(dir, `${name}.ts`);
  writeFileSync(p, head + body);
  return p;
};

P("a", `export default function setup(api){ mark("load:a"); }\nexport function provides(){ return { ping: () => "pong" }; }\n`);
P("b", `export default function setup(api){ mark("load:b dep:" + api.deps.a.ping()); }\n`);
P("ghosty", `export default function setup(api){ mark("load:ghosty"); }\n`);
P("cyc1", `export default function setup(api){ mark("load:cyc1"); }\n`);
P("cyc2", `export default function setup(api){ mark("load:cyc2"); }\n`);
P("deny", `export default function setup(api){\n  try { api.submit({ text: "x" }); mark("granted:submit"); } catch (e) { mark("denied:" + e.message); }\n  try { api.every(3600, async () => {}); mark("granted:cron"); } catch (e) { mark("denied:" + e.message); }\n  mark("log-still-ok");\n}\n`);
P("subok", `export default function setup(api){\n  try { api.submit({ text: "t" }); mark("submit-ok"); } catch (e) { mark("submit-err:" + e.message); }\n}\n`);
P("stub", `export default function setup(api){\n  api.exec({ name: "stub", health: async () => ({ ok: true, detail: "stub" }),\n    run: async ({ code, args }) => ({ ok: true, output: JSON.stringify(new Function("args", code)(args ?? null)), logs: ["ran"] }) });\n  mark("exec:ok");\n}\n`);

// 装配顺序故意乱序:依赖方 b 排在提供方 a 之前
const entries1 = [
  { module: join(dir, "b.ts"), name: "b", enabled: true, requires: ["a"] },
  { module: join(dir, "a.ts"), name: "a", enabled: true },
  { module: join(dir, "ghosty.ts"), name: "ghosty", enabled: true, requires: ["nope"] },
  { module: join(dir, "cyc1.ts"), name: "cyc1", enabled: true, requires: ["cyc2"] },
  { module: join(dir, "cyc2.ts"), name: "cyc2", enabled: true, requires: ["cyc1"] },
  { module: join(dir, "deny.ts"), name: "deny", enabled: true, permissions: [] },
  { module: join(dir, "subok.ts"), name: "subok", enabled: true, permissions: ["submit"] },
  { module: join(dir, "stub.ts"), name: "stub", enabled: true, permissions: ["exec"] },
];

const state1 = join(dir, "state1");
mkdirSync(state1, { recursive: true });
const engine = { db: new DatabaseSync(":memory:"), submit: () => ({ ticketId: "tkt_fake" }), emit: () => {}, stateDir: dir, workersDir: dir };

function registryFor(stateDir, entries) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "extensions.json"), JSON.stringify(entries));
}

// —— 主装载:拓扑 / 注入 / 失败子树 / 权限闸 ——
registryFor(state1, entries1);
const execs = new ExecRegistry();
const host = ExtensionHost.fromConfig({ stateDir: state1, engine, execs });
assert(host, "host created from extensions.json");
await host.start();
host.stop();

const log = readFileSync(ORDER, "utf8");
assert(log.includes("load:a\n"), "provider a loaded");
assert(log.includes("load:b dep:pong"), "topo order + provides injection into api.deps");
assert(log.indexOf("load:a") < log.indexOf("load:b"), "dependency loads before dependent despite registry order");
assert(!log.includes("load:ghosty"), "missing dependency blocks plugin");
assert(!log.includes("load:cyc"), "cycle blocks both plugins");
assert(log.includes('denied:permission "submit" not declared'), "undeclared submit denied");
assert(log.includes('denied:permission "cron" not declared'), "undeclared cron denied");
assert(!log.includes("granted:"), "no gated surface leaked under empty permissions");
assert(log.includes("log-still-ok"), "ungated members (log) still work with permissions:[]");
assert(log.includes("submit-ok"), "declared permission grants submit");
assert(log.includes("exec:ok"), "exec permission registers provider during setup");
assert(execs.list().length === 1 && execs.get("stub"), "provider visible in registry");
assert(execs.get()?.name === "stub", "get() without name returns first registered");

// —— remote_exec 工具(真 mastra createTool 直调)——
const audit = [];
const tools = createRouterTools(engine, "tester", "cli", audit, execs);
assert(tools.remote_exec, "remote_exec tool exists when providers registered");
assert(!createRouterTools(engine, "u", "c", [], new ExecRegistry()).remote_exec, "no remote_exec with empty registry");
const r1 = await tools.remote_exec.execute({ code: "return args.a + args.b", args: { a: 2, b: 3 } });
assert(r1.output === "5" && r1.logs?.[0] === "ran", `remote_exec result mapping: ${JSON.stringify(r1)}`);
assert(audit.at(-1)?.tool === "remote_exec", "remote_exec audited");
const r2 = await tools.remote_exec.execute({ code: "1", provider: "nope" });
assert(String(r2.error).includes("stub"), `unknown provider error lists available: ${JSON.stringify(r2)}`);

// —— 真 cfworker 插件 × stub CF runner(worker.ts 契约,含 async 提交+轮询)——
const seen = [];
const tasks = new Map();
const srv = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const send = (code, obj) => {
      res.statusCode = code;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(obj));
    };
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true, runtime: "code-mode" });
    if (req.method === "POST" && req.url === "/tasks") {
      const auth = req.headers.authorization ?? "";
      const parsed = JSON.parse(body || "{}");
      seen.push({ auth, body: parsed });
      if (auth !== "Bearer tok-x") return send(401, { error: "unauthorized" });
      try {
        const result = new Function("args", parsed.code)(parsed.args);
        return send(201, { id: "tsk_1", status: "done", logs: ["hi"], stored: [], result, duration_ms: 3 });
      } catch (e) {
        return send(201, { id: "tsk_1", status: "failed", error: String(e?.message ?? e), duration_ms: 3 });
      }
    }
    if (req.method === "POST" && req.url === "/tasks?async=1") {
      const auth = req.headers.authorization ?? "";
      const parsed = JSON.parse(body || "{}");
      seen.push({ auth, body: parsed });
      if (auth !== "Bearer tok-x") return send(401, { error: "unauthorized" });
      const id = "tsk_a" + (tasks.size + 1);
      tasks.set(id, { status: "running" });
      setTimeout(() => {
        // D1 行形态:result/logs 是 JSON 串列
        try {
          tasks.set(id, { status: "done", result: JSON.stringify(new Function("args", parsed.code)(parsed.args)), logs: JSON.stringify(["hi"]) });
        } catch (e) {
          tasks.set(id, { status: "failed", error: String(e?.message ?? e) });
        }
      }, 30);
      return send(202, { id, status: "running" });
    }
    const tm = /^\/tasks\/([\w-]+)$/.exec(req.url ?? "");
    if (req.method === "GET" && tm) {
      const t = tasks.get(tm[1]);
      return t ? send(200, { id: tm[1], duration_ms: 5, ...t }) : send(404, { error: "no such task" });
    }
    send(404, { error: "not found" });
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
const cfModule = join(process.cwd(), "extensions/cfworker.ts");

// 好 token + 声明 exec:provider 装载,health/run 按 runner 契约映射
const state2 = join(dir, "state2");
registryFor(state2, [{ module: cfModule, name: "cfworker", enabled: true, permissions: ["exec"], config: { base: `http://127.0.0.1:${port}`, token: "tok-x" } }]);
const execs2 = new ExecRegistry();
const host2 = ExtensionHost.fromConfig({ stateDir: state2, engine, execs: execs2 });
await host2.start();
host2.stop();
const cf = execs2.get("cf");
assert(cf, "real cfworker plugin registered cf provider");
const h = await cf.health();
assert(h.ok && h.detail === "code-mode", `health maps runner runtime: ${JSON.stringify(h)}`);
const rr = await cf.run({ code: "return args.a * args.b", args: { a: 6, b: 7 } });
assert(rr.ok && rr.output === "42" && rr.logs?.[0] === "hi", `run maps done→output/logs: ${JSON.stringify(rr)}`);
assert(seen.at(-1).auth === "Bearer tok-x" && seen.at(-1).body.code.includes("*"), "runner saw bearer + code body");

// 未声明 exec 权限:真插件装载失败,registry 保持空
const state3 = join(dir, "state3");
registryFor(state3, [{ module: cfModule, name: "cfworker", enabled: true, permissions: ["submit"], config: { base: `http://127.0.0.1:${port}`, token: "tok-x" } }]);
const execs3 = new ExecRegistry();
const host3 = ExtensionHost.fromConfig({ stateDir: state3, engine, execs: execs3 });
await host3.start();
host3.stop();
assert(execs3.list().length === 0, "cfworker without exec permission fails to register");

// 坏 token:runner 401 → run() 映射为 error(不是异常上抛)
const state4 = join(dir, "state4");
registryFor(state4, [{ module: cfModule, name: "cfworker", enabled: true, permissions: ["exec"], config: { base: `http://127.0.0.1:${port}`, token: "nope" } }]);
const execs4 = new ExecRegistry();
const host4 = ExtensionHost.fromConfig({ stateDir: state4, engine, execs: execs4 });
await host4.start();
host4.stop();
const rb = await execs4.get("cf").run({ code: "1" });
assert(!rb.ok && rb.error === "unauthorized", `401 maps to error: ${JSON.stringify(rb)}`);

// async 模式:202 running → 轮询到终态;D1 串列映射回 output/logs;失败同样映射
const state5 = join(dir, "state5");
registryFor(state5, [{ module: cfModule, name: "cfworker", enabled: true, permissions: ["exec"], config: { base: `http://127.0.0.1:${port}`, token: "tok-x", mode: "async", poll_timeout_s: 10 } }]);
const execs5 = new ExecRegistry();
const host5 = ExtensionHost.fromConfig({ stateDir: state5, engine, execs: execs5 });
await host5.start();
host5.stop();
const t0 = Date.now();
const ra = await execs5.get("cf").run({ code: "return args.a + args.b", args: { a: 20, b: 22 } });
assert(ra.ok && ra.output === "42" && ra.logs?.[0] === "hi", `async run maps D1 row: ${JSON.stringify(ra)}`);
assert(Date.now() - t0 >= 900, `async 应经轮询(≥1s 首查), got ${Date.now() - t0}ms`);
const raf = await execs5.get("cf").run({ code: "throw new Error('boom')" });
assert(!raf.ok && String(raf.error).includes("boom"), `async failed maps error: ${JSON.stringify(raf)}`);

srv.close();
console.log("ext-v2: all ok");
