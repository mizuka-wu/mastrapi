import type { IncomingMessage } from "node:http";

/**
 * 已验证凭证身份(M9):鉴权闸解析 Bearer/cookie 后挂到 request 上。
 * 归因(user)与访问(auth)从本轮起**同源**——持票人只能以票面身份记账,
 * 自报 header 只在无凭证(legacy 共享 token)或渠道面(IM 平台已验证 id)生效。
 */
export interface Principal {
  /** 记账/归因用的稳定身份名 */
  user: string;
  /** 日硬预算(元):达到即网关拒单 429 */
  hardCny?: number;
  /** 日软告警(元):越过当日报警一次(domain event `budget.soft`) */
  softCny?: number;
  /** true=MASTRAPI_TOKEN 共享票:有权但不覆盖自报归因(存量零变化) */
  legacy?: boolean;
  /** 访问面用途:panel=可看;chat=可对话/派单;admin=可改配置 */
  scope: "panel" | "chat" | "admin";
}

const SYM = "__mastrapiPrincipal";

export function setPrincipal(req: IncomingMessage, p: Principal): void {
  (req as IncomingMessage & { [SYM]?: Principal })[SYM] = p;
}

export function principalOf(req: IncomingMessage): Principal | undefined {
  return (req as IncomingMessage & { [SYM]?: Principal })[SYM];
}
