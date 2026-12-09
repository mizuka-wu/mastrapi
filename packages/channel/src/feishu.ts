import * as lark from "@larksuiteoapi/node-sdk";
import type { ChannelAdapter } from "./index.ts";

export interface FeishuConfig {
  enabled?: boolean;
  app_id: string;
  app_secret: string;
  /** open_id -> audit username; unmapped senders fall back to default_user. */
  users?: Record<string, string>;
  default_user?: string;
}

/** Structural subset of the im.message.receive_v1 payload we consume. */
interface ReceivePayload {
  sender?: { sender_type?: string; sender_id?: { open_id?: string } };
  message?: { message_id: string; chat_id: string; message_type: string; content: string };
}

/**
 * Feishu long-connection adapter (WebSocket, no public callback URL needed).
 * App setup: 事件订阅方式选"长连接", subscribe im.message.receive_v1,
 * permissions im:message (read) + im:message:send_as_bot (send).
 */
export class FeishuAdapter implements ChannelAdapter {
  readonly name = "feishu";
  private readonly client: lark.Client;
  private ws: InstanceType<typeof lark.WSClient> | undefined;
  /** chat_id -> latest inbound message_id, so replies thread under it. */
  private readonly lastMsg = new Map<string, string>();

  private readonly cfg: FeishuConfig;
  private readonly onMessage: (target: string, user: string, text: string) => Promise<void>;

  constructor(cfg: FeishuConfig, onMessage: (target: string, user: string, text: string) => Promise<void>) {
    this.cfg = cfg;
    this.onMessage = onMessage;
    this.client = new lark.Client({ appId: cfg.app_id, appSecret: cfg.app_secret });
  }

  async start(): Promise<void> {
    const dispatcher = new lark.EventDispatcher({}).register({
      "im.message.receive_v1": (data) => {
        void this.receive(data).catch((e) => console.error("feishu receive:", e));
      },
    });
    this.ws = new lark.WSClient({ appId: this.cfg.app_id, appSecret: this.cfg.app_secret });
    await this.ws.start({ eventDispatcher: dispatcher });
  }

  stop(): void {
    this.ws?.close();
    this.ws = undefined;
  }

  private async receive(data: ReceivePayload): Promise<void> {
    if (data.sender?.sender_type !== "user") return;
    const msg = data.message;
    if (!msg || msg.message_type !== "text") return;
    let text = "";
    try {
      text = String(JSON.parse(msg.content)?.text ?? "");
    } catch {
      return;
    }
    text = text.replace(/@_user_\d+/g, "").trim();
    if (!text) return;
    this.lastMsg.set(msg.chat_id, msg.message_id);
    const openId = data.sender.sender_id?.open_id ?? "";
    const user = this.cfg.users?.[openId] ?? this.cfg.default_user ?? "im-user";
    await this.onMessage(msg.chat_id, user, text);
  }

  async send(target: string, text: string): Promise<void> {
    const content = JSON.stringify({ text: text.slice(0, 8000) });
    const mid = this.lastMsg.get(target);
    if (mid) {
      try {
        await this.client.im.message.reply({ path: { message_id: mid }, data: { msg_type: "text", content } });
        return;
      } catch (e) {
        console.error("feishu reply failed, falling back to chat send:", e);
      }
    }
    await this.client.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: target, msg_type: "text", content },
    });
  }
}
