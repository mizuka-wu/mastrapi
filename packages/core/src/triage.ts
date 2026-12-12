/**
 * 排障回路(M12/§36)宿主侧裁决——`decideNext` 是纯函数:模型只供候选与证据,
 * 停不停由这里判(设计铁律:判定者不能是模型自评)。预算硬顶另有网关预检执法,
 * 这里是回路层的软收口。L1 全分支单测锁死。
 */

export interface TriageState {
  /** 立案时登记的关键症状总数 */
  symptoms_total: number;
  /** 已挂上有效证据的症状数 */
  symptoms_covered: number;
  /** 保留(未排除)的候选原因数 */
  retained: number;
  /** 已排除的候选原因数 */
  excluded: number;
  /** 排除时挂了证据的数量(≤excluded) */
  excluded_evidenced: number;
  /** 本票已发生的工具/证据调用次数 */
  calls: number;
  /** 本票已耗 token(in+out 合计) */
  tokens: number;
  /** 已用反问次数(≤2,由调用方保证) */
  clarifications?: number;
}

export interface TriageBudget {
  max_calls: number;
  max_tokens: number;
  /** 默认 0.6,可票级覆盖 */
  confidence_threshold?: number;
}

export type TriageAction = "continue" | "conclude" | "escalate";

export interface TriageDecision {
  action: TriageAction;
  reason: "budget" | "complete" | "low_confidence" | "working";
  confidence: number;
}

/** confidence = 0.6×症状覆盖 + 0.4×排他完成(保留=1 记满,其余按已挂证据/候选数)。 */
export function confidenceOf(s: TriageState): number {
  const cov = s.symptoms_total > 0 ? Math.min(1, s.symptoms_covered / s.symptoms_total) : 0;
  const pool = s.excluded + s.retained;
  const exc = pool > 0 ? Math.min(1, (s.excluded_evidenced + (s.retained === 1 ? 1 : 0)) / pool) : 0;
  return Number((0.6 * cov + 0.4 * exc).toFixed(3));
}

export function decideNext(s: TriageState, b: TriageBudget): TriageDecision {
  const confidence = confidenceOf(s);
  const thresh = b.confidence_threshold ?? 0.6;
  // 顺序即优先级:预算硬顶(达顶=尽,拒下一笔同款语义) > 收口完成 > 置信度过低转人 > 继续。
  if (s.calls >= b.max_calls || s.tokens >= b.max_tokens) return { action: "conclude", reason: "budget", confidence };
  const covered = s.symptoms_total > 0 && s.symptoms_covered >= s.symptoms_total;
  const exclusive = s.retained === 1 && s.excluded_evidenced >= s.excluded;
  if (covered && exclusive) return { action: "conclude", reason: "complete", confidence };
  if (confidence < thresh) return { action: "escalate", reason: "low_confidence", confidence };
  return { action: "continue", reason: "working", confidence };
}

/**
 * 证据链落库前的宿主铁律(§36.2):findings 里无有效证据的 claim **降级**进
 * pending_hypotheses,不进正文。返回清洗后的对象与降级数(降级要留痕)。
 */
export function sanitizeReport(report: Record<string, unknown>): { clean: Record<string, unknown>; demoted: number } {
  const findings = Array.isArray(report.findings) ? report.findings as Record<string, unknown>[] : [];
  const pending = Array.isArray(report.pending_hypotheses) ? [...report.pending_hypotheses] as Record<string, unknown>[] : [];
  const kept: Record<string, unknown>[] = [];
  let demoted = 0;
  for (const f of findings) {
    const ev = Array.isArray(f.evidence) ? f.evidence as Record<string, unknown>[] : [];
    const valid = ev.filter((e) => typeof e?.ref === "string" && e.ref.length > 0 && typeof e?.type === "string" && e.type.length > 0);
    if (valid.length > 0 && typeof f.claim === "string" && f.claim.length > 0) {
      kept.push({ ...f, evidence: valid });
    } else {
      demoted++;
      pending.push({ claim: String(f.claim ?? "(无题)"), missing: "证据缺失(需 type+ref 齐备的证据项)" });
    }
  }
  const symptoms = Array.isArray(report.symptoms) ? report.symptoms as Record<string, unknown>[] : [];
  return {
    clean: { ...report, symptoms, findings: kept, pending_hypotheses: pending },
    demoted,
  };
}
