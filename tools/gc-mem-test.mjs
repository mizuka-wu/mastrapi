// E 治理面验收:Engine.gcWorkerSessions(终态超期删会话留产物;working 不动;0=关)+
// Supervisor L1 内存预检(BusyError 排队语义,不启动 VM)。CI 常跑。
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../packages/core/src/engine.ts";
import { Supervisor } from "../packages/kernel/src/supervisor.ts";
import { BusyError } from "../packages/core/src/engine.ts";

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

const state = mkdtempSync(join(tmpdir(), "gc-"));
const engine = new Engine(state);
const mk = (daysOld, stage) => {
  const { ticketId } = engine.submit({ text: "t", user: "g", channel: "gc" });
  engine.setStage(ticketId, stage);
  if (daysOld > 0) engine.db.prepare("UPDATE ticket SET updated_ts=? WHERE id=?").run(new Date(Date.now() - daysOld * 86400000).toISOString(), ticketId);
  mkdirSync(join(engine.workersDir, ticketId, "session"), { recursive: true });
  writeFileSync(join(engine.workersDir, ticketId, "session", "s.jsonl"), "{}");
  writeFileSync(join(engine.workersDir, ticketId, "artifact.bin"), "keepme");
  return ticketId;
};
const oldDone = mk(40, "ready");
const oldFail = mk(35, "failed");
const fresh = mk(0, "ready");
const oldWorking = mk(90, "working");

ok(engine.gcWorkerSessions(0) === 0, "days<=0 必须关闭");
ok(engine.gcWorkerSessions(30) === 2, "应清 2 个(ready+failed 超期)");
ok(!existsSync(join(engine.workersDir, oldDone, "session")) && !existsSync(join(engine.workersDir, oldFail, "session")), "超期会话目录应删");
ok(existsSync(join(engine.workersDir, oldDone, "artifact.bin")), "产物目录必须保留");
ok(existsSync(join(engine.workersDir, fresh, "session")), "未超期不动");
ok(existsSync(join(engine.workersDir, oldWorking, "session")), "非终态绝不动");

// —— 内存预检
const SB = { venvPy: "/nonexistent/python", image: "/nonexistent/save", workspace: "/nonexistent/ws", gwPort: 1 };
const supLow = new Supervisor(engine, join(state, "agent"), 4, { sandbox: SB, memFloorMb: 2048, freeMem: () => 512 * 1048576 });
const spec = { assignmentId: "asg_x", ticketId: "tkt_mem", user: "g", channel: "gc", alias: "worker", prompt: "p", timeoutMs: 1000, envTier: "l1" };
await supLow.launch(spec).then(
  () => ok(false, "低内存应 BusyError"),
  (e) => ok(e instanceof BusyError && /L1 deferred/.test(String(e.message)) && !String(e.message).includes("Launcher"), `应内存闸拦截, got ${e}`),
);
const supNoSb = new Supervisor(engine, join(state, "agent"), 4, { freeMem: () => 1024 * 1048576 });
await supNoSb.launch(spec).then(
  () => ok(false, "无沙箱配置应 BusyError"),
  (e) => ok(/none configured/.test(String(e.message)), "配置闸应先于内存闸"),
);
// 真实 freemem 默认注入不误伤(只看数值存在,不启动 VM)
const supDef = new Supervisor(engine, join(state, "agent"), 4, {});
ok(Number.isFinite(supDef["freeMem"]()), "默认 freeMem 应可用");

engine.db.close();
rmSync(state, { recursive: true, force: true });
console.log("gc-mem: 全部通过");
