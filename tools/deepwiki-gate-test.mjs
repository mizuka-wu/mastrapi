// deepwiki sha 门验收：HEAD 未动+wiki 已有产物 → 不派单；有提交 → 派单；wiki 缺失 → 兜底派单。
// 本地真 git（file:// 远端），假 api 收集派单。CI 常跑。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const root = mkdtempSync(join(tmpdir(), "dw-gate-"));
const remote = join(root, "remote");
const state = join(root, "state");
mkdirSync(remote, { recursive: true });
mkdirSync(state, { recursive: true });
const git = (...a) => execFileSync("git", ["-C", remote, ...a], { stdio: "pipe" });
git("init", "-q");
git("config", "user.email", "t@t");
git("config", "user.name", "t");
writeFileSync(join(remote, "a.txt"), "1");
git("add", "-A");
git("commit", "-qm", "1");

const ok = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } };
const submits = [];
const timers = [];
const api = {
  stateDir: state,
  log: (m) => console.log("[ext]", m),
  every: (_s, fn) => timers.push(fn),
  submit: (t) => (submits.push(t), { ticketId: "tkt_fake" }),
  channel: () => {},
  provides: () => {},
  exec: () => {},
  http: () => {},
  deps: {},
};
const mod = await import(new URL(`../extensions/deepwiki.ts?x=${Date.now()}`, import.meta.url).href);
mod.default(api, { repos: [{ name: "demo", url: "file://" + remote }] });
await timers[0](); // 首轮:clone → 派单
ok(submits.length === 1, `首轮应派单, got ${submits.length}`);
writeFileSync(join(state, "wiki", "demo", "overview.md"), "ok"); // 模拟 wiki 已有产物
await timers[0](); // 二轮:无提交 → 跳过
ok(submits.length === 1, `无变化应跳过, got ${submits.length}`);
writeFileSync(join(remote, "b.txt"), "2");
git("add", "-A");
git("commit", "-qm", "2");
await timers[0](); // 三轮:有新提交 → 派单
ok(submits.length === 2, `有新提交应派单, got ${submits.length}`);
rmSync(join(state, "wiki", "demo", "overview.md"));
await timers[0](); // 四轮:无提交但 wiki 缺失 → 兜底派单
ok(submits.length === 3, `wiki 缺失应兜底派单, got ${submits.length}`);
rmSync(root, { recursive: true, force: true });
console.log("deepwiki-gate: 4/4 OK");
