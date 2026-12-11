// mastrapi-runner(Cloudflare Worker)= L2 轻量算力面:Code Mode 执行 + D1 状态 + R2 制品。
// 架构(CF Dynamic Workers 官方形态):主 Worker 是 loader,导出 Runner capability 类;
// 模型写的 JS 进一次性 Dynamic Worker(独立隔离、无 env、无网络 globalOutbound:null),
// 只见 `caps` 一个绑定——每次方法调用 RPC 回 loader 执行:宿主凭据永不进沙箱,
// 外联仅 CAP_HOSTS 清单,制品写 R2(128KB/个)主机回读。无字符串 eval:workerd 编译模块。
import { WorkerEntrypoint } from "cloudflare:workers";

interface D1Statement {
  bind(...v: unknown[]): D1Statement;
  run(): Promise<{ meta?: unknown }>;
  first<T = unknown>(): Promise<T | null>;
}
interface D1Database {
  prepare(q: string): D1Statement;
}
interface R2Bucket {
  put(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  list(opts: { prefix?: string; limit?: number }): Promise<{ objects?: { key?: string; name?: string }[] }>;
}
interface DynamicWorker {
  getEntrypoint<T = unknown>(name: string): T;
}
interface WorkerLoader {
  load(opts: {
    env?: Record<string, unknown>;
    compatibilityDate: string;
    mainModule: string;
    modules: Record<string, string>;
    globalOutbound?: null | "public";
    limits?: { cpuMs?: number; memoryMb?: number };
  }): DynamicWorker;
}
interface Env {
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  LOADER: WorkerLoader;
  RUNNER_TOKEN?: string;
  CAP_HOSTS?: string;
}
interface RunnerProps {
  taskId: string;
  capHosts: string;
}

// 模块只许导出 class/Handler 入口:上限常量保持模块内私有
const MAX_STORE_BYTES = 128 * 1024;
const MAX_FETCH_BYTES = 512 * 1024;
const MAX_TASK_MS = 20_000;
const MAX_CODE_BYTES = 32 * 1024;

const json = (obj: unknown, status = 200): Response =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

function bearerOk(req: Request, token: string | undefined): boolean {
  if (!token) return false;
  const got = req.headers.get("authorization") ?? "";
  const have = `Bearer ${token}`;
  if (got.length !== have.length) return false;
  let diff = 0; // 定长逐字节比,不短路
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ have.charCodeAt(i);
  return diff === 0;
}

// —— capability 面:Dynamic Worker 里 caps.* 的每次调用 RPC 到这里(沙箱看不到 props/env)——
export class Runner extends WorkerEntrypoint<Env, RunnerProps> {
  /** 唯一外联面:host 必须在能力清单里。返回文本(≤512KB),解析留给沙箱内代码。 */
  async fetchAllowed(url: string): Promise<{ status: number; text: string }> {
    let host = "";
    try {
      host = new URL(String(url)).host;
    } catch {
      throw new Error(`非法 URL: ${String(url).slice(0, 120)}`);
    }
    const allow = new Set(
      (this.ctx.props?.capHosts ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    if (!allow.has(host)) throw new Error(`host 不在能力清单: ${host}`);
    // GitHub 等 API 无 UA 直接 403;workerd 默认 UA 会被拒
    const r = await fetch(new Request(String(url), { redirect: "follow", headers: { "user-agent": "mastrapi-runner" } }));
    const text = (await r.text()).slice(0, MAX_FETCH_BYTES);
    return { status: r.status, text };
  }
  /** 制品回传:写 R2 本任务前缀下,返回落库名。 */
  async store(name: string, data: string): Promise<string> {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(String(name))) throw new Error(`制品名不合法: ${String(name).slice(0, 100)}`);
    if (data.length > MAX_STORE_BYTES) throw new Error(`制品 ${name} 超过 ${MAX_STORE_BYTES}B 上限`);
    await this.env.ARTIFACTS.put(`tasks/${this.ctx.props.taskId}/${name}`, String(data));
    return String(name);
  }
}

interface CapsResult {
  logs: string[];
  stored: string[];
  result: unknown;
}

type StubFactory = (o?: { props?: unknown }) => unknown;

async function runCode(code: string, args: unknown, env: Env, taskId: string, exports: Record<string, StubFactory>): Promise<CapsResult> {
  const stub = exports.Runner({ props: { taskId, capHosts: env.CAP_HOSTS ?? "" } }) as object;
  const sandbox = env.LOADER.load({
    env: { CAPS: stub },
    compatibilityDate: "2026-12-01",
    mainModule: "code.js",
    modules: {
      "code.js": `import { WorkerEntrypoint } from "cloudflare:workers";
export class Code extends WorkerEntrypoint {
  async run(args) {
    const rpc = this.env.CAPS
    const logs = []
    const stored = []
    const caps = {
      args,
      now: () => Date.now(),
      log: (...v) => { if (logs.length < 200) logs.push(v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")) },
      fetchAllowed: (u) => rpc.fetchAllowed(u),
      store: async (n, d) => { stored.push(await rpc.store(n, d)) },
    }
    let result
    try {
      result = await (async () => {
${code}
      })()
    } catch (e) {
      return { logs, stored, error: String((e && e.message) || e) }
    }
    try { result = JSON.parse(JSON.stringify(result === undefined ? null : result)) } catch { result = String(result) }
    return { logs, stored, result }
  }
}`,
    },
    globalOutbound: null, // 沙箱零网络:外联只能走 caps.fetchAllowed RPC
    limits: { cpuMs: 5_000 },
  });
  type Entry = { run(a: unknown): Promise<{ logs: string[]; stored: string[]; result?: unknown; error?: string }> };
  const entry = sandbox.getEntrypoint<Entry>("Code");
  const raced = await Promise.race([
    entry.run(args),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`超时 >${MAX_TASK_MS}ms`)), MAX_TASK_MS)),
  ]);
  if (raced.error) throw new Error(raced.error);
  return { logs: raced.logs, stored: raced.stored, result: raced.result };
}

interface TaskRow {
  id: string;
  ts: string;
  status: string;
  logs: string | null;
  result: string | null;
  error: string | null;
  duration_ms: number | null;
  code_len: number;
}

export default {
  async fetch(req: Request, env: Env, ctx: { exports: Record<string, StubFactory>; waitUntil?: (p: Promise<unknown>) => void }): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") return json({ ok: true, runtime: "code-mode" });
    if (!env.RUNNER_TOKEN) return json({ error: "RUNNER_TOKEN 未配置" }, 503);
    if (!bearerOk(req, env.RUNNER_TOKEN)) return json({ error: "unauthorized" }, 401);

    if (req.method === "POST" && url.pathname === "/tasks") {
      let raw: { code?: unknown; args?: unknown };
      try {
        raw = (await req.json()) as typeof raw;
      } catch {
        return json({ error: "invalid JSON body" }, 400);
      }
      const code = typeof raw.code === "string" ? raw.code : "";
      if (!code) return json({ error: "code required" }, 400);
      if (code.length > MAX_CODE_BYTES) return json({ error: `code 超过 ${MAX_CODE_BYTES}B` }, 400);
      const id = `tsk_${crypto.randomUUID().slice(0, 8)}`;
      await env.DB.prepare("INSERT INTO task(id,ts,status,duration_ms,code_len) VALUES(?,?,?,?,?)")
        .bind(id, new Date().toISOString(), "running", 0, code.length)
        .run();
      const execOnce = async (): Promise<Record<string, unknown>> => {
        const t0 = Date.now();
        try {
          const r = await runCode(code, raw.args, env, id, ctx.exports);
          const ms = Date.now() - t0;
          await env.DB.prepare("UPDATE task SET status=?,logs=?,result=?,duration_ms=? WHERE id=?")
            .bind("done", JSON.stringify(r.logs), JSON.stringify(r.result), ms, id)
            .run();
          return { id, status: "done", ...r, duration_ms: ms };
        } catch (e) {
          const ms = Date.now() - t0;
          const msg = String((e as Error)?.message ?? e);
          await env.DB.prepare("UPDATE task SET status=?,error=?,duration_ms=? WHERE id=?").bind("failed", msg, ms, id).run();
          return { id, status: "failed", error: msg, duration_ms: ms };
        }
      };
      // ?async=1:立即回 id,执行续在 waitUntil 里(长任务不再受 HTTP 空闲限制);
      // 客户端轮询 GET /tasks/:id 读 D1 行(status running→done/failed,result/logs 为 JSON 串列)
      if (url.searchParams.get("async") === "1") {
        if (typeof ctx.waitUntil !== "function") return json({ error: "async mode unsupported by this runtime" }, 400);
        ctx.waitUntil(execOnce().then(() => undefined));
        return json({ id, status: "running" }, 202);
      }
      return json(await execOnce(), 201);
    }

    const tMatch = /^\/tasks\/([A-Za-z0-9_-]{1,40})$/.exec(url.pathname);
    if (req.method === "GET" && tMatch) {
      const row = await env.DB.prepare("SELECT * FROM task WHERE id=?").bind(tMatch[1]).first<TaskRow>();
      if (!row) return json({ error: "no such task" }, 404);
      const listed = await env.ARTIFACTS.list({ prefix: `tasks/${row.id}/`, limit: 50 });
      // 新 runtime:list()→objects,对象键字段叫 key(旧 keys[].name 已废)
      const names = (listed.objects ?? []).map((o) => o.key ?? o.name ?? "");
      return json({ ...row, artifacts: names.map((n) => n.replace(`tasks/${row.id}/`, "")) });
    }

    const aMatch = /^\/tasks\/([A-Za-z0-9_-]{1,40})\/artifacts\/([A-Za-z0-9._-]{1,80})$/.exec(url.pathname);
    if (req.method === "GET" && aMatch) {
      const obj = await env.ARTIFACTS.get(`tasks/${aMatch[1]}/${aMatch[2]}`);
      if (!obj) return json({ error: "no such artifact" }, 404);
      return new Response(await obj.text(), { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    return json({ error: "not found" }, 404);
  },
};
