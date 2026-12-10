// CF runner 端到端:wrangler dev(local,含 workerd)+ CLI 真调用。
// 链路:schema 落 D1 → dev server → cf health → 401 校验 → Code Mode 任务(真实 fetchAllowed
// api.github.com/zen + store 制品 + args 注入)→ CLI status 断言 done → CLI get 制品回读 →
// 清单外 host 任务如实 failed。CI  ubuntu 可跑(api.github.com 公开可达)。
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const CF = join(ROOT, "cf", "runner");
const PORT = 54788;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = "testtok";

function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cli = (args) =>
  execFileSync(process.execPath, ["packages/cli/src/main.ts", "cf", ...args, "--url", BASE, "--token", TOKEN], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });

const dev = spawn(join(ROOT, "node_modules", ".bin", "wrangler"), ["dev", "--ip", "127.0.0.1", "--port", String(PORT), "--var", `RUNNER_TOKEN:${TOKEN}`], {
  cwd: CF,
  stdio: ["ignore", "pipe", "pipe"],
  detached: true, // 独立进程组:workerd 孙进程一起收
});
let devLog = "";
dev.stdout.on("data", (c) => (devLog += c));
dev.stderr.on("data", (c) => (devLog += c));

try {
  // 1) 本地 D1 schema
  execFileSync(join(ROOT, "node_modules", ".bin", "wrangler"), ["d1", "execute", "mastrapi-runner", "--local", "--file", "schema.sql", "--yes"], {
    cwd: CF,
    encoding: "utf8",
    timeout: 120_000,
  });

  // 2) 等 dev server
  let up = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) {
        up = true;
        break;
      }
    } catch {
      /* not yet */
    }
    await sleep(1000);
  }
  if (!up) fail(`dev server 未就绪:\n${devLog.slice(-800)}`);

  // 3) CLI health + 401
  assert(cli(["health"]).includes("code-mode"), "health 输出异常");
  const bad0 = await fetch(`${BASE}/tasks/nope`, { headers: { authorization: "Bearer wrong" } });
  assert(bad0.status === 401, `错 token 应 401,得 ${bad0.status}`);

  // 4) Code Mode 正任务
  const tmp = mkdtempSync(join(tmpdir(), "cf-task-"));
  const codeFile = join(tmp, "zen.js");
  writeFileSync(
    codeFile,
    `caps.log('start', caps.args.tag);
const r = await caps.fetchAllowed('https://api.github.com/zen');
caps.log('status', r.status);
if (r.status !== 200) throw new Error('zen 非 200: ' + r.status);
await caps.store('zen.txt', r.text);
return { zen_len: r.text.length, host: 'api.github.com' };`,
  );
  const out = cli(["submit", "--file", codeFile, "--args", '{"tag":"t1"}']);
  const idm = /task (tsk_[0-9a-f-]{8}) → done/.exec(out);
  if (!idm) fail(`submit 输出异常:\n${out}`);
  assert(out.includes("start t1") && out.includes("status 200"), `logs 缺失:\n${out}`);
  assert(out.includes("zen_len") && out.includes("api.github.com"), `result 缺失:\n${out}`);
  const id = idm[1];

  // 5) status + 制品回读
  const st = cli(["status", id]);
  assert(st.includes("done") && st.includes("zen.txt"), `status 输出:\n${st}`);
  const zen = cli(["get", id, "zen.txt"]);
  assert(zen.trim().length > 10, "制品回读为空");

  // 6) 清单外 host → 如实 failed(经 HTTP 直投,拿状态)
  const bad = await fetch(`${BASE}/tasks`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ code: "await caps.fetchAllowed('https://evil.invalid/x'); return 1;" }),
  });
  const badRow = await bad.json();
  assert(badRow.status === "failed" && String(badRow.error).includes("不在能力清单"), `host 清单未拦截: ${JSON.stringify(badRow)}`);

  // 7) 制品超限 → failed(独立小任务)
  const big = await fetch(`${BASE}/tasks`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ code: "await caps.store('big.txt', 'x'.repeat(200000)); return 1;" }),
  });
  const bigRow = await big.json();
  assert(bigRow.status === "failed" && String(bigRow.error).includes("上限"), `制品上限未拦: ${JSON.stringify(bigRow)}`);

  console.log("CF-RUNNER-OK(health/401/CodeMode/args/制品回读/host 清单/大小限)");
} finally {
  try {
    process.kill(-dev.pid, "SIGKILL");
  } catch {
    /* gone */
  }
}
