import type { Engine, TriggerQueueRow } from "@mastrapi/core";
import type { Router } from "./router.ts";

export interface TriageRule {
  /** 精确匹配 source(渠道/来源),省略=不限 */
  source?: string;
  /** 精确匹配 kind,省略=不限 */
  kind?: string;
  /** 文本正则(string 形态,兼容 JSON 配置),省略=不限 */
  match?: string;
  action: "accept" | "ignore";
}

export interface TriageOptions {
  /** 过滤调用走自家网关(计量入 ledger,purpose=filter) */
  gwBaseUrl: string;
  /** 廉价过滤模型 alias;不设=只有规则层,review 直接进 Router */
  filterAlias?: string;
  rules?: TriageRule[];
  pollMs?: number;
  /** watchdog 停顿阈值(ms);0/undefined=关 */
  stallMs?: number;
}

/** 首条命中规则生效:source/kind 精确,match 正则;全缺省 = 永不命中。 */
export function matchRule(rules: TriageRule[] | undefined, t: Pick<TriggerQueueRow, "source" | "kind" | "text">): TriageRule | undefined {
  for (const r of rules ?? []) {
    if (r.source && r.source !== t.source) continue;
    if (r.kind && r.kind !== t.kind) continue;
    if (r.match) {
      let re: RegExp;
      try {
        re = new RegExp(r.match);
      } catch {
        continue; // 坏正则规则视同不命中,不拖垮整轮
      }
      if (!re.test(t.text)) continue;
    }
    return r;
  }
  return undefined;
}

/**
 * M8 主动性闭环(DSH 两级过滤移植):外部事件先过 规则 → 廉价小模型 两道闸,
 * ignore 一条不进 Router(零大模型 token);accept/存疑才交 Router 决断。
 * 同轮跑 Watchdog:working 且 session 文件长时间停更的工单生成 stall 事件,
 * 走同一条管道但**免过滤**(卡死告警不允许被过滤器吞掉)。
 */
export class Triage {
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  private engine: Engine;
  private router: Router | undefined;
  private opts: TriageOptions;

  constructor(engine: Engine, router: Router | undefined, opts: TriageOptions) {
    this.engine = engine;
    this.router = router;
    this.opts = opts;
  }

  start(): void {
    this.timer ??= setInterval(() => void this.tick(), this.opts.pollMs ?? 5000);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 手动压一轮(测试/CLI 用)。 */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.watchdogTick();
      await this.pollPending();
    } finally {
      this.busy = false;
    }
  }

  private watchdogTick(): void {
    if (!(this.opts.stallMs && this.opts.stallMs > 0)) return;
    for (const s of this.engine.stalledAssignments(this.opts.stallMs)) {
      this.engine.addTrigger({
        source: "watchdog",
        kind: "watchdog",
        // key 含进展时间戳:session 文件一旦更新,同一停顿只报一次;真卡死才再报
        key: `stall:${s.id}:${s.progress_ts}`,
        sameSince: s.progress_ts,
        text: `工单 ${s.ticket_id}(${s.title})running 已约 ${Math.max(1, Math.round(s.stall_ms / 60_000))} 分钟无会话进展(最后活动 ${s.progress_ts})。请判断:派单诊断、继续等待,还是需要问人?`,
      });
    }
  }

  private async pollPending(): Promise<void> {
    for (const t of this.engine.pendingTriggers()) {
      if (t.kind === "watchdog") {
        await this.route(t, "watchdog");
        continue;
      }
      const rule = matchRule(this.opts.rules, t);
      if (rule) {
        if (rule.action === "ignore") {
          this.engine.triageTrigger(t.id, "ignored", `规则吞掉:${[rule.source, rule.kind, rule.match].filter(Boolean).join("/")}`, "rule");
          continue;
        }
        await this.route(t, "rule");
        continue;
      }
      if (this.opts.filterAlias) {
        const v = await this.modelFilter(t.text);
        if (v === null) {
          // 网关抖动:退回 pending 30s 后再来,事件不丢
          this.engine.retryTrigger(t.id, 30_000);
          continue;
        }
        if (!v) {
          this.engine.triageTrigger(t.id, "ignored", "过滤模型判为不值得注意", "model");
          continue;
        }
        await this.route(t, "model");
        continue;
      }
      await this.route(t, "review"); // 没有过滤层:存疑事件直接交 Router
    }
  }

  private async route(t: TriggerQueueRow, by: string): Promise<void> {
    if (!this.router) {
      this.engine.triageTrigger(t.id, "failed", "未配置 router alias,事件无处送审", "none");
      return;
    }
    try {
      const r = await this.router.chat(
        { session: "triggers", user: "system", channel: `trigger:${t.source}` },
        `[事件·${t.source}/${t.kind}] ${t.text}`,
      );
      this.engine.triageTrigger(t.id, "routed", r.reply, by, r.tickets[0]);
    } catch (e) {
      this.engine.triageTrigger(t.id, "failed", `送审失败:${String((e as Error)?.message ?? e)}`, by);
    }
  }

  /** YES=值得注意;NO=吞掉;null=调用失败(可重试)。极小 max_tokens,省到极致。 */
  private async modelFilter(text: string): Promise<boolean | null> {
    try {
      const res = await fetch(`${this.opts.gwBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-mastrap-attribution": JSON.stringify({ user: "system", channel: "triage", purpose: "filter" }),
        },
        body: JSON.stringify({
          model: this.opts.filterAlias,
          max_tokens: 6,
          temperature: 0,
          messages: [
            { role: "system", content: "你是个人数字员工的注意力过滤器。仅凭事件文本判断是否值得 Router 注意(可能有动作可做或需要通知人)。只输出一个词:YES 或 NO。" },
            { role: "user", content: text.slice(0, 600) },
          ],
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) return null;
      const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const c = String(j?.choices?.[0]?.message?.content ?? "");
      if (/\byes\b/i.test(c)) return true;
      if (/\bno\b/i.test(c)) return false;
      return null;
    } catch {
      return null;
    }
  }
}
