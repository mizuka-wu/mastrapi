import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import type { Engine } from "@mastrapi/core";

/** Narrow surface handed to every extension: task submission + crash-safe cron + channels + logging. */
export interface ExtApi {
  submit(input: { text: string; user?: string; channel?: string; alias?: string }): { ticketId: string };
  /**
   * Run `job` every `seconds`. Next-fire time persists in ext_cron, so a daemon
   * restart never double-fires within one period; overdue jobs run once at boot.
   */
  every(seconds: number, job: () => Promise<void>): void;
  /**
   * Register an IM transport (channel plugin). The returned ingest pushes inbound
   * messages into Router chat and answers back through `send`. The plugin owns its
   * own lifecycle: connect during setup, teardown via onStop.
   */
  channel(def: { name: string; send(target: string, text: string): Promise<void> }): (e: {
    target: string;
    user: string;
    text: string;
  }) => Promise<void>;
  /** Daemon-shutdown hook; hooks run in reverse order of registration. */
  onStop(fn: () => void | Promise<void>): void;
  log(msg: string): void;
  stateDir: string;
}

export type ExtSetup = (api: ExtApi, config: any) => void | Promise<void>;

interface ExtEntry {
  /** Module path relative to daemon cwd (or absolute). Must default-export a setup fn. */
  module: string;
  name?: string;
  enabled?: boolean;
  config?: unknown;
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
  private readonly stopHooks: (() => void | Promise<void>)[] = [];
  private seq = 0;

  private constructor(opts: { stateDir: string; engine: Engine; entries: ExtEntry[]; channels?: ExtChannelBus }) {
    this.stateDir = opts.stateDir;
    this.engine = opts.engine;
    this.entries = opts.entries;
    this.channels = opts.channels;
    this.db = opts.engine.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS ext_cron(name TEXT PRIMARY KEY, next_ts TEXT NOT NULL)`);
  }

  /** Reads <stateDir>/extensions.json; undefined when absent or nothing enabled. */
  static fromConfig(opts: { stateDir: string; engine: Engine; channels?: ExtChannelBus }): ExtensionHost | undefined {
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

  async start(): Promise<void> {
    for (const entry of this.entries) {
      const name = entry.name ?? entry.module;
      const api = this.makeApi(name, entry);
      try {
        // Plugin loading from a runtime registry: specifier comes from extensions.json, static import impossible.
        const mod = (await import(pathToFileURL(resolve(this.stateDir, "..", entry.module)).href)) as { default?: ExtSetup };
        if (typeof mod.default !== "function") throw new Error(`${entry.module} has no default setup export`);
        await mod.default(api, entry.config ?? {});
        console.log(`ext ${name}: loaded`);
      } catch (e) {
        console.error(`ext ${name}: load failed:`, e);
      }
    }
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
    return {
      submit(input) {
        const r = host.engine.submit({
          text: input.text,
          user: input.user ?? "cron",
          channel: input.channel ?? `cron:${name}`,
          alias: input.alias,
        });
        return { ticketId: r.ticketId };
      },
      every(seconds, job) {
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
        const bus = host.channels;
        if (!bus) throw new Error(`ext ${name}: channel bus unavailable (daemon bug)`);
        bus.register(def);
        return (e) => bus.ingest(def.name, e.target, e.user, e.text);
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
