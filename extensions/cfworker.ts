import type { ExecProvider, ExecRunInput, ExecRunResult, ExtApi } from "@mastrapi/ext";

interface CfWorkerConfig {
  /** cf/runner (Code Mode) base url */
  base?: string;
  /** RUNNER_TOKEN 同值的 bearer 令牌 */
  token?: string;
  /** sync=一次 HTTP 等结果(默认);async=提交后轮询 GET /tasks/:id,长任务不受 HTTP 空闲限制 */
  mode?: "sync" | "async";
  /** async 模式轮询总预算秒(与 timeoutMs+30s 取小) */
  poll_timeout_s?: number;
}

/**
 * worker 型算力插件:把 Cloudflare runner(Code Mode)挂成远程算力。
 * CF 不是内核路由层——它就是 extension 协议 `exec` 面的一个提供者(DESIGN §23):
 * 唯一消费方是 Router 的 remote_exec 工具(便宜计算不派 worker),工单不落这里。
 * 服务端契约见 cf/runner/src/worker.ts:GET /health、POST /tasks {code,args}
 * → {id,status:"done"|"failed",logs,stored,result|error,duration_ms};
 * mode:"async" 走 POST /tasks?async=1 → 202 {id,status:"running"},轮询 GET /tasks/:id
 * 直到终态(长任务不吊在 HTTP 连接上;任务状态本就持久在 D1,轮询零成本)。
 */
export default async function setup(api: ExtApi, config: CfWorkerConfig): Promise<void> {
  const base = (config.base ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
  const token = config.token ?? "cf-dev-token";

  async function req(path: string, init?: RequestInit): Promise<Record<string, any>> {
    const res = await fetch(base + path, {
      ...init,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init?.headers ?? {}) },
    });
    return (await res.json()) as Record<string, any>;
  }

  // D1 行的 result/logs 列是 JSON 串(与 sync 响应体的对象形态不同),统一映射回 ExecRunResult
  const mapCol = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : typeof v === "string" ? v : JSON.stringify(v));
  const mapLogs = (v: unknown): string[] | undefined => {
    if (v === undefined || v === null) return undefined;
    if (Array.isArray(v)) return v.map(String);
    try {
      const p: unknown = JSON.parse(String(v));
      return Array.isArray(p) ? p.map(String) : undefined;
    } catch {
      return undefined;
    }
  };

  const provider: ExecProvider = {
    name: "cf",
    async health(): Promise<{ ok: boolean; detail?: string }> {
      try {
        const j = await req("/health");
        return { ok: j.ok === true, detail: j.runtime ?? (j.error ? String(j.error) : undefined) };
      } catch (e) {
        return { ok: false, detail: String((e as Error).message ?? e) };
      }
    },
    async run({ code, args, timeoutMs }: ExecRunInput): Promise<ExecRunResult> {
      const asyncMode = config.mode === "async";
      let j: Record<string, any>;
      try {
        j = await req(asyncMode ? "/tasks?async=1" : "/tasks", {
          method: "POST",
          body: JSON.stringify({ code, args }),
          signal: AbortSignal.timeout((timeoutMs ?? 60_000) + 15_000),
        });
      } catch (e) {
        return { ok: false, error: `cf runner unreachable: ${(e as Error).message ?? e}` };
      }
      // 4xx 早退形如 {error};sync 201 形如 {id,status,...};async 202 形如 {id,status:"running"}
      if (j.status === undefined) return { ok: false, error: String(j.error ?? "malformed runner response") };
      if (!asyncMode) {
        return j.status === "done"
          ? { ok: true, output: j.result === undefined ? undefined : JSON.stringify(j.result), logs: j.logs }
          : { ok: false, error: String(j.error ?? `status ${j.status}`), logs: j.logs };
      }
      if (j.status !== "running") return { ok: false, error: String(j.error ?? `async submit got status ${j.status}`) };
      const budget = Math.min((timeoutMs ?? 60_000) + 30_000, (config.poll_timeout_s ?? 120) * 1000);
      const until = Date.now() + budget;
      for (;;) {
        await new Promise((r) => setTimeout(r, 1000));
        let row: Record<string, any>;
        try {
          row = await req(`/tasks/${encodeURIComponent(String(j.id))}`);
        } catch (e) {
          return { ok: false, error: `cf poll failed: ${(e as Error).message ?? e}` };
        }
        if (row.status === "done") return { ok: true, output: mapCol(row.result), logs: mapLogs(row.logs) };
        if (row.status !== "running") return { ok: false, error: String(row.error ?? `status ${row.status}`), logs: mapLogs(row.logs) };
        if (Date.now() > until) return { ok: false, error: `cf task ${j.id} still running after ${Math.round(budget / 1000)}s budget` };
      }
    },
  };

  api.exec(provider);
  const h = await provider.health();
  api.log(`runner ${base}: ${h.ok ? `healthy (${h.detail})` : `unreachable: ${h.detail}`}`);
}

export function provides(): { kind: string; provider: string } {
  return { kind: "worker", provider: "cf" };
}
