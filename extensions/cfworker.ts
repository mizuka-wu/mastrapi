import type { ExecProvider, ExecRunInput, ExecRunResult, ExtApi } from "@mastrapi/ext";

interface CfWorkerConfig {
  /** cf/runner (Code Mode) base url */
  base?: string;
  /** RUNNER_TOKEN 同值的 bearer 令牌 */
  token?: string;
}

/**
 * worker 型算力插件:把 Cloudflare runner(Code Mode)挂成远程算力。
 * CF 不是内核路由层——它就是 extension 协议 `exec` 面的一个提供者(DESIGN §23):
 * 唯一消费方是 Router 的 remote_exec 工具(便宜计算不派 worker),工单不落这里。
 * 服务端契约见 cf/runner/src/worker.ts:GET /health、POST /tasks {code,args}
 * → {id,status:"done"|"failed",logs,stored,result|error,duration_ms}。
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
      let j: Record<string, any>;
      try {
        j = await req("/tasks", {
          method: "POST",
          body: JSON.stringify({ code, args }),
          signal: AbortSignal.timeout((timeoutMs ?? 60_000) + 15_000),
        });
      } catch (e) {
        return { ok: false, error: `cf runner unreachable: ${(e as Error).message ?? e}` };
      }
      // 4xx 早退形如 {error};201 形如 {id,status,...}
      if (j.status === undefined) return { ok: false, error: String(j.error ?? "malformed runner response") };
      return j.status === "done"
        ? { ok: true, output: j.result === undefined ? undefined : JSON.stringify(j.result), logs: j.logs }
        : { ok: false, error: String(j.error ?? `status ${j.status}`), logs: j.logs };
    },
  };

  api.exec(provider);
  const h = await provider.health();
  api.log(`runner ${base}: ${h.ok ? `healthy (${h.detail})` : `unreachable: ${h.detail}`}`);
}

export function provides(): { kind: string; provider: string } {
  return { kind: "worker", provider: "cf" };
}
