import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { TicketRow } from "@mastrapi/core";
import { FeishuAdapter, type FeishuConfig } from "./feishu.ts";
import { ConsoleAdapter } from "./console.ts";

/** Outbound/inbound transport for one IM surface. Target ids are adapter-scoped (e.g. Feishu chat_id). */
export interface ChannelAdapter {
  readonly name: string;
  start(): void | Promise<void>;
  stop(): void;
  send(target: string, text: string): Promise<void>;
}

export interface ChannelsConfig {
  feishu?: FeishuConfig;
  console?: { enabled?: boolean };
}

/**
 * Bridges IM channels and the Router chat endpoint.
 * Inbound: adapter message -> POST /v1/chat (session = "<adapter>:<target>") -> reply back on the same thread.
 * Outbound: engine report for a ticket whose channel is "<adapter>:<target>" -> adapter.send (deduped via im_notify).
 */
export class ChannelManager {
  private readonly adapters = new Map<string, ChannelAdapter>();

  private readonly baseUrl: string;
  private readonly db: DatabaseSync;

  private constructor(baseUrl: string, db: DatabaseSync) {
    this.baseUrl = baseUrl;
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS im_notify(ticket_id TEXT PRIMARY KEY, sent_ts TEXT NOT NULL)`);
  }

  /** Reads <stateDir>/channels.json; returns undefined when absent/empty (daemon runs channel-less). */
  static fromConfig(opts: { stateDir: string; baseUrl: string; db: DatabaseSync }): ChannelManager | undefined {
    const file = join(opts.stateDir, "channels.json");
    if (!existsSync(file)) return undefined;
    let cfg: ChannelsConfig;
    try {
      cfg = JSON.parse(readFileSync(file, "utf8")) as ChannelsConfig;
    } catch (e) {
      console.error(`channels: bad ${file}:`, e);
      return undefined;
    }
    const mgr = new ChannelManager(opts.baseUrl, opts.db);
    if (cfg.console?.enabled) mgr.register(new ConsoleAdapter());
    if (cfg.feishu?.enabled && cfg.feishu.app_id && cfg.feishu.app_secret) {
      const fcfg = cfg.feishu;
      mgr.register(new FeishuAdapter(fcfg, (target, user, text) => mgr.ingest("feishu", target, user, text)));
    }
    if (mgr.adapters.size === 0) return undefined;
    return mgr;
  }

  register(adapter: ChannelAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  async start(): Promise<void> {
    for (const [name, adapter] of this.adapters) {
      try {
        await adapter.start();
        console.log(`channel ${name}: started`);
      } catch (e) {
        console.error(`channel ${name}: start failed:`, e);
      }
    }
  }

  stop(): void {
    for (const adapter of this.adapters.values()) {
      try {
        adapter.stop();
      } catch (e) {
        console.error(`channel ${adapter.name}: stop failed:`, e);
      }
    }
  }

  /** Inbound IM message -> Router chat -> answer back to the same chat. */
  async ingest(adapterName: string, target: string, user: string, text: string): Promise<void> {
    const adapter = this.adapters.get(adapterName);
    if (!adapter) return;
    const channel = `${adapterName}:${target}`;
    let reply: string;
    try {
      const res = await fetch(`${this.baseUrl}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: text, session: channel, user, channel }),
      });
      const data = (await res.json()) as { reply?: string; error?: string };
      reply = data.reply ?? data.error ?? `(网关无响应 ${res.status})`;
    } catch (e) {
      reply = `(对话通道故障: ${String(e)})`;
    }
    await adapter.send(target, reply).catch((e) => console.error(`channel ${adapterName} send:`, e));
  }

  /**
   * Task finished on an IM-originated ticket (channel = "adapter:target").
   * Exactly-once via im_notify claim; failed sends release the claim so a later event can retry.
   */
  notify(ticket: TicketRow): void {
    const sep = ticket.channel.indexOf(":");
    if (sep <= 0) return;
    const adapter = this.adapters.get(ticket.channel.slice(0, sep));
    if (!adapter) return;
    const target = ticket.channel.slice(sep + 1);
    const claim = this.db.prepare("INSERT OR IGNORE INTO im_notify(ticket_id,sent_ts) VALUES(?,?)").run(ticket.id, new Date().toISOString());
    if (claim.changes === 0) return;
    const text = `任务 ${ticket.id} → ${ticket.stage}\n${ticket.title}\n\n${(ticket.report ?? "").slice(0, 3500)}`;
    void adapter.send(target, text).catch((e) => {
      console.error(`channel notify ${ticket.id}:`, e);
      this.db.prepare("DELETE FROM im_notify WHERE ticket_id=?").run(ticket.id);
    });
  }
}
