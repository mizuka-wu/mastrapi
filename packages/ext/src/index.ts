import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import type { Engine } from "@mastrapi/core";
export { principalOf } from "@mastrapi/core"; // 插件从 @mastrapi/ext 拿得到已验证身份,不必直依赖 core

/**
 * Extension protocol v2. The v1 surface (submit/cron/channel/onStop/log/stateDir) is
 * unchanged; v2 layers three declarations on top of it:
 * - `permissions`: capability whitelist, hard-gated. Every gated api.* member throws when
 *   undeclared; entries without the field keep the v1 trio (see DEFAULT_PERMISSIONS).
 * - `requires`: inter-extension dependencies. Entries load in topological order and each
 *   plugin may export `provides()` whose value is injected into dependents via api.deps.
 *   Missing dep or cycle fails only the affected entries — everyone else still loads.
 * - `exec`: worker-type capability slot. A plugin registers a remote-compute provider
 *   (e.g. the Cloudflare Code Mode runner) and the kernel exposes it to the Router as
 *   the remote_exec tool. The kernel keeps a registry and nothing else — the capability
 *   itself is pure plugin code (DESIGN §23 ruling: CF is a plugin, not a kernel tier).
 * - `http`: webhook-style surface. A plugin mounts GET/POST handlers under
 *   `/v1/ext/<plugin>/<path>` on the daemon port — the inbound lane HTTP-callback
 *   channels need (webapp control page, Telegram webhook, …).
 */

/** v1 compat: undeclared entries keep the legacy trio; anything newer (exec…) must be declared. */
const DEFAULT_PERMISSIONS = ["submit", "cron", "channel", "trigger"];

export interface ExecRunInput {
  code: string;
  args?: unknown;
  timeoutMs?: number;
}

export interface ExecRunResult {
  ok: boolean;
  /** JSON-serialized result of the remote execution, when produced */
  output?: string;
  logs?: string[];
  error?: string;
}

/** worker-type capability: cheap isolated compute behind a plugin (CF runner, container pool, …). */
export interface ExecProvider {
  name: string;
  health(): Promise<{ ok: boolean; detail?: string }>;
  run(input: ExecRunInput): Promise<ExecRunResult>;
}

/**
 * Kernel-side provider registry. The Router consumes it structurally
 * (tools.ExecToolBus), so no package dependency points back here.
 */
export class ExecRegistry {
  private readonly providers = new Map<string, ExecProvider>();

  register(provider: ExecProvider): void {
    if (this.providers.has(provider.name)) throw new Error(`exec provider "${provider.name}" already registered`);
    this.providers.set(provider.name, provider);
  }

  /** named provider; without a name the first registered one acts as default. */
  get(name?: string): ExecProvider | undefined {
    return name ? this.providers.get(name) : this.providers.values().next().value;
  }

  list(): { name: string }[] {
    return [...this.providers.keys()].map((n) => ({ name: n }));
  }
}

export type ExtHttpHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean | Promise<boolean>;

/**
 * Exact-match route table mounted into the daemon admin chain before the panel router
 * falls through. Paths are namespaced per plugin by api.http (`/v1/ext/<name>/<path>`).
 */
export class ExtHttpRegistry {
  private readonly routes = new Map<string, ExtHttpHandler>();

  register(method: "GET" | "POST", path: string, handler: ExtHttpHandler): void {
    const key = `${method} ${path}`;
    if (this.routes.has(key)) throw new Error(`ext http route "${key}" already registered`);
    this.routes.set(key, handler);
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const h = this.routes.get(`${req.method} ${url.pathname}`);
    return h ? h(req, res, url) : false;
  }
}

/** Narrow surface handed to every extension; gated members throw unless declared. */
export interface ExtApi {
  /** permission "submit" */
  submit(input: { text: string; user?: string; channel?: string; alias?: string }): { ticketId: string };
  /**
   * permission "trigger". 外部事件入过滤队列(规则→廉价模型→Router),不直接烧大模型:
   * 观察者型插件(仓库变更/群聊监控/CI 回调)的标准入口。key 去重:同 key 在 pending
   * 或(sameSince 之后已处置)直接吞掉——watchdog 式"同一进展点只报一次"。
   */
  trigger(input: { kind: string; text: string; source?: string; key?: string; sameSince?: string }): { triggerId: string; deduped: boolean };
  /**
   * permission "cron". Run `job` every `seconds`. Next-fire time persists in ext_cron,
   * so a daemon restart never double-fires within one period; overdue jobs run once at boot.
   */
  every(seconds: number, job: () => Promise<void>): void;
  /**
   * permission "channel". Register an IM transport (channel plugin). The returned ingest
   * pushes inbound messages into Router chat and answers back through `send`. The plugin
   * owns its own lifecycle: connect during setup, teardown via onStop.
   */
  channel(def: { name: string; send(target: string, text: string): Promise<void> }): (e: {
    target: string;
    user: string;
    text: string;
  }) => Promise<void>;
  /** permission "exec". Register a worker-type remote-compute provider (consumed as Router remote_exec). */
  exec(provider: ExecProvider): void;
  /**
   * permission "http". Mount a handler at `/v1/ext/<this-plugin>/<def.path>` on the daemon
   * port. Return true once the response is (or will be) written — SSE handlers keep `res`
   * open and still return true immediately.
   */
  http(def: { method: "GET" | "POST"; path: string; handler: ExtHttpHandler }): void;
  /** `provides()` exports of the plugins named in this entry's `requires`, keyed by name. */
  deps: Record<string, unknown>;
  /** Daemon-shutdown hook; hooks run in reverse order of registration. */
  onStop(fn: () => void | Promise<void>): void;
  log(msg: string): void;
  stateDir: string;
}

export type ExtSetup = (api: ExtApi, config: any) => void | Promise<void>;
export type ExtProvides = () => unknown | Promise<unknown>;

interface ExtEntry {
  /** Module path relative to daemon cwd (or absolute). Must default-export a setup fn. */
  module: string;
  name?: string;
  enabled?: boolean;
  config?: unknown;
  /** v2: extension names this entry depends on; drives load order and api.deps */
  requires?: string[];
  /** v2: declared capability whitelist; absent = v1 trio (submit/cron/channel) */
  permissions?: string[];
}

/**
 * Kernel surface the host needs for api.channel — @mastrapi/channel's ChannelManager
 * satisfies it structurally; typing it narrowly keeps ext free of a channel dependency.
 */
export interface ExtChannelBus {
  register(adapter: { name: string; send(target: string, text: string): Promise<void> }): void;
  ingest(adapterName: string, target: string, user: string, text: string): Promise<void>;
}

/** setTimeout caps at ~24.8d; re-arm chained for longer intervals. */
const MAX_MS = 2 ** 31 - 1;

function isoPlus(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

export class ExtensionHost {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly db: DatabaseSync;
  private readonly engine: Engine;
  private readonly stateDir: string;
  private readonly entries: ExtEntry[];
  private readonly channels: ExtChannelBus | undefined;
  private readonly execs: ExecRegistry | undefined;
  private readonly http: ExtHttpRegistry | undefined;
  private readonly services = new Map<string, unknown>();
  private readonly stopHooks: (() => void | Promise<void>)[] = [];
  private seq = 0;

  private constructor(opts: {
    stateDir: string;
    engine: Engine;
    entries: ExtEntry[];
    channels?: ExtChannelBus;
    execs?: ExecRegistry;
    http?: ExtHttpRegistry;
  }) {
    this.stateDir = opts.stateDir;
    this.engine = opts.engine;
    this.entries = opts.entries;
    this.channels = opts.channels;
    this.execs = opts.execs;
    this.http = opts.http;
    this.db = opts.engine.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS ext_cron(name TEXT PRIMARY KEY, next_ts TEXT NOT NULL)`);
  }

  /** Reads <stateDir>/extensions.json; undefined when absent or nothing enabled. */
  static fromConfig(opts: {
    stateDir: string;
    engine: Engine;
    channels?: ExtChannelBus;
    execs?: ExecRegistry;
    http?: ExtHttpRegistry;
  }): ExtensionHost | undefined {
    const file = join(opts.stateDir, "extensions.json");
    if (!existsSync(file)) return undefined;
    let entries: ExtEntry[];
    try {
      entries = JSON.parse(readFileSync(file, "utf8")) as ExtEntry[];
    } catch (e) {
      console.error(`extensions: bad ${file}:`, e);
      return undefined;
    }
    const live = entries.filter((x) => x.enabled && x.module);
    if (live.length === 0) return undefined;
    return new ExtensionHost({ ...opts, entries: live });
  }

  /**
   * Topological load. ensure() walks each entry's `requires` first; any failure (missing
   * dep, cycle, import/permission throw) fails only that subtree — dependents then fail
   * as "missing dependency" and the remaining entries still load.
   */
  async start(): Promise<void> {
    const byName = new Map<string, ExtEntry>();
    for (const entry of this.entries) byName.set(entry.name ?? entry.module, entry);
    const status = new Map<string, "loading" | "ok" | "fail">();

    const ensure = async (name: string): Promise<void> => {
      const st = status.get(name);
      if (st === "ok" || st === "fail") return;
      if (st === "loading") throw new Error(`dependency cycle at "${name}"`);
      const entry = byName.get(name);
      if (!entry) throw new Error(`unknown extension "${name}"`);
      status.set(name, "loading");
      try {
        for (const dep of entry.requires ?? []) {
          if (!byName.has(dep)) throw new Error(`missing dependency "${dep}"`);
          await ensure(dep);
        }
        await this.loadOne(name, entry);
        status.set(name, "ok");
      } catch (e) {
        status.set(name, "fail");
        throw e;
      }
    };

    for (const entry of this.entries) {
      const name = entry.name ?? entry.module;
      try {
        await ensure(name);
      } catch (e) {
        console.error(`ext ${name}: load failed:`, e);
      }
    }
  }

  private async loadOne(name: string, entry: ExtEntry): Promise<void> {
    // Plugin loading from a runtime registry: specifier comes from extensions.json, static import impossible.
    const mod = (await import(pathToFileURL(resolve(this.stateDir, "..", entry.module)).href)) as {
      default?: ExtSetup;
      provides?: ExtProvides;
    };
    if (typeof mod.default !== "function") throw new Error(`${entry.module} has no default setup export`);
    await mod.default(this.makeApi(name, entry), entry.config ?? {});
    if (typeof mod.provides === "function") this.services.set(name, await mod.provides());
    console.log(`ext ${name}: loaded`);
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    // Reverse order: later plugins may depend on earlier ones (e.g. channel bus consumers).
    for (const fn of this.stopHooks.reverse()) {
      try {
        void Promise.resolve(fn()).catch((e) => console.error("ext onStop hook failed:", e));
      } catch (e) {
        console.error("ext onStop hook failed:", e);
      }
    }
    this.stopHooks.length = 0;
  }

  private makeApi(name: string, entry: ExtEntry): ExtApi {
    const host = this;
    const granted = new Set(entry.permissions ?? DEFAULT_PERMISSIONS);
    const deny = (perm: string): never => {
      throw new Error(`permission "${perm}" not declared`);
    };
    return {
      submit(input) {
        if (!granted.has("submit")) deny("submit");
        const r = host.engine.submit({
          text: input.text,
          user: input.user ?? "cron",
          channel: input.channel ?? `cron:${name}`,
          alias: input.alias,
        });
        return { ticketId: r.ticketId };
      },
      trigger(input) {
        if (!granted.has("trigger")) deny("trigger");
        return host.engine.addTrigger({
          source: input.source ?? `plugin:${name}`,
          kind: input.kind,
          text: input.text,
          key: input.key,
          sameSince: input.sameSince,
        });
      },
      every(seconds, job) {
        if (!granted.has("cron")) deny("cron");
        const jobName = `${name}#${host.seq++}`;
        const arm = (): void => {
          const next = host.nextOf(jobName, seconds);
          const delay = Math.max(0, new Date(next).getTime() - Date.now());
          const t = setTimeout(() => void run(), Math.min(delay, MAX_MS));
          host.timers.set(jobName, t);
        };
        const run = async (): Promise<void> => {
          try {
            await job();
          } catch (e) {
            console.error(`ext ${jobName}: job failed:`, e);
          }
          host.db.prepare("UPDATE ext_cron SET next_ts=? WHERE name=?").run(isoPlus(seconds), jobName);
          arm();
        };
        const stored = host.db.prepare("SELECT next_ts FROM ext_cron WHERE name=?").get(jobName) as { next_ts: string } | undefined;
        if (!stored) {
          host.db.prepare("INSERT INTO ext_cron(name,next_ts) VALUES(?,?)").run(jobName, isoPlus(seconds));
          void run(); // overdue by construction: first ever occurrence fires at boot
        } else {
          arm(); // persisted next_ts governs; restart never re-fires within one period
        }
      },
      channel(def) {
        if (!granted.has("channel")) deny("channel");
        const bus = host.channels;
        if (!bus) throw new Error(`ext ${name}: channel bus unavailable (daemon bug)`);
        bus.register(def);
        return (e) => bus.ingest(def.name, e.target, e.user, e.text);
      },
      exec(provider) {
        if (!granted.has("exec")) deny("exec");
        if (!host.execs) throw new Error(`ext ${name}: exec registry unavailable (daemon bug)`);
        host.execs.register(provider);
        console.log(`ext ${name}: exec provider "${provider.name}" registered`);
      },
      http(def) {
        if (!granted.has("http")) deny("http");
        if (!host.http) throw new Error(`ext ${name}: http registry unavailable (daemon bug)`);
        const path = `/v1/ext/${name}/${def.path.replace(/^\/+/, "")}`;
        host.http.register(def.method, path, def.handler);
        console.log(`ext ${name}: http ${def.method} ${path} mounted`);
      },
      get deps(): Record<string, unknown> {
        // requires entries are guaranteed loaded (ok status) before setup runs, so services are settled.
        return Object.fromEntries((entry.requires ?? []).map((r) => [r, host.services.get(r)]));
      },
      onStop(fn) {
        host.stopHooks.push(fn);
      },
      log(msg) {
        console.log(`[ext:${name}] ${msg}`);
      },
      stateDir: host.stateDir,
    };
  }

  private nextOf(jobName: string, seconds: number): string {
    const row = this.db.prepare("SELECT next_ts FROM ext_cron WHERE name=?").get(jobName) as { next_ts: string } | undefined;
    if (!row) return isoPlus(seconds);
    return row.next_ts;
  }
}
