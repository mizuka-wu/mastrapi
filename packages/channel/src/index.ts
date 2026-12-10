import type { DatabaseSync } from "node:sqlite";
import type { TicketRow } from "@mastrapi/core";

/** One IM surface's outbound contract. Target ids are adapter-scoped (e.g. Feishu chat_id). */
export interface ChannelAdapter {
  readonly name: string;
  send(target: string, text: string): Promise<void>;
}

/** Kernel-facing surface ExtensionHost needs — ChannelManager satisfies it structurally. */
export interface ChannelBus {
  register(adapter: ChannelAdapter): void;
  ingest(adapterName: string, target: string, user: string, text: string): Promise<void>;
}

/**
 * Bridges IM channels (registered by extension plugins) with the Router chat endpoint.
 * Inbound: plugin ingest -> POST /v1/chat (session = "<adapter>:<target>") -> reply back on the same thread.
 * Outbound: engine report for a ticket whose channel is "<adapter>:<target>" -> adapter.send
 * (deduped via the im_notify claim; a failed send releases the claim so a later event retries).
 * No adapters are built in: each transport is a self-contained extension (extensions/*.ts).
 */
export class ChannelManager implements ChannelBus {
  private readonly adapters = new Map<string, ChannelAdapter>();
  private readonly baseUrl: string;
  private readonly db: DatabaseSync;

  constructor(opts: { baseUrl: string; db: DatabaseSync }) {
    this.baseUrl = opts.baseUrl;
    this.db = opts.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS im_notify(ticket_id TEXT PRIMARY KEY, sent_ts TEXT NOT NULL)`);
  }

  register(adapter: ChannelAdapter): void {
    this.adapters.set(adapter.name, adapter);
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
      const data = (await res.json()) as { reply?: string; error?: string | { message?: string } };
      const errText = typeof data.error === "string" ? data.error : data.error ? JSON.stringify(data.error) : undefined;
      reply = data.reply ?? errText ?? `(网关无响应 ${res.status})`;
    } catch (e) {
      reply = `(对话通道故障: ${String(e)})`;
    }
    await adapter.send(target, reply).catch((e) => console.error(`channel ${adapterName} send:`, e));
  }

  /**
   * Task finished on an IM-originated ticket (channel = "<adapter>:<target>").
   * Exactly-once via im_notify claim; failed sends release the claim so a later event can retry.
   */
  notify(ticket: TicketRow): void {
    const sep = ticket.channel.indexOf(":");
    if (sep <= 0) return;
    const adapterName = ticket.channel.slice(0, sep);
    const adapter = this.adapters.get(adapterName);
    if (!adapter) return;
    const target = ticket.channel.slice(sep + 1);
    const text = `[任务 ${ticket.id} ${ticket.stage}] ${ticket.title}\n${ticket.report ?? ""}`.trim();
    const claim = this.db
      .prepare("INSERT OR IGNORE INTO im_notify(ticket_id,sent_ts) VALUES(?,?)")
      .run(ticket.id, new Date().toISOString());
    if (Number(claim.changes) === 0) return; // already delivered
    void adapter.send(target, text).catch((e) => {
      console.error(`channel ${adapterName} notify:`, e);
      this.db.prepare("DELETE FROM im_notify WHERE ticket_id=?").run(ticket.id); // release for a later retry
    });
  }
}
