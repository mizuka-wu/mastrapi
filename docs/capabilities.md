# 能力清单与数字员工差距

> 判定标准：**已实现 = 有代码 + 有自动验收（CI 常跑）或活体实测**。设计文档写了但代码零命中的，一律进差距表——不给"设计齐了"面子。

## A. 已实现能力（全量）

### 任务主体

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 提交→决策→派单→执行→回报 主环 | Router（pi 常驻会话）承接自然语言，Engine sqlite 状态机管理工单 | 核心环测试（CI） |
| 崩溃恢复恰好一次 | 进程重启重放在飞工单，effect 幂等，日志 `recovered N` | 核心环测试 |
| 并发与排队 | slot 上限（默认 4），打满 BusyError 排队不丢单；长任务超时 | 核心环 + L1 压测 |
| stage 级耗时 | 每工单分阶段耗时 + token/成本小票 | ledger + 面板实测 |
| 三档算力 | L0 worktree / L1 qemu VM（pi-in-VM、9p 产物、Alpine 真内核、按工单冷启动 14s 全 ready）/ L2 CF Worker（Code Mode，sync + `?async=1` 轮询） | `cf-runner-test.mjs`、DESIGN §25 |

### 对话与渠道

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| Router 会话治理 | 最近 12 条逐字 + 确定性纪要折叠，prompt 硬上界零模型成本 | `router-fold-test.mjs` |
| 决策质量回归 | 假 gw 脚本化 4 场景：派单/澄清/远程算力/盘点直答 | `router-eval-test.mjs` |
| 标准渠道面 | inbound/send/事件流归内核，展示归渠道；渠道=插件 | `webapp-channel-test.mjs` |
| webapp 默认渠道 | 面板即渠道：同一条 `send()` 落回 tab SSE；禁用自动回退直连 | 同上 |
| QQ 官方机器人 | 含任务报告主动推送恰好一次 | `qqbot-mock-test.mjs` |
| 任意 webhook 渠道 | ext `http` 能力面：插件自有路由，webhook 型渠道可自建 | `ext-v2-test.mjs` |

### 主动性与守护（M8）

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 两级过滤 | 事件队列 `trigger_queue`：规则层（ignore **零模型调用**）→ 廉价模型 YES/NO（`purpose=filter` 入 ledger）→ Router 复核；失败退避不丢事件、key 去重 | `trigger-test.mjs`（7 场景） |
| Watchdog | running 工单以 session JSONL mtime 为进展证据，停顿超阈值（默认 20 分钟）生成告警事件**免过滤直审**；同一进展点只报一次 | 同上 |
| 事件三面入队 | `api.trigger` 原语（permission `trigger`，观察者插件入口）/ `POST /v1/trigger` / `mastrapi trigger` | 同上 + `ext-v2` 权限面 |
| 面板省账视图 | Trigger 事件流：处置/判决者/“ignore N 次零 Router token”统计 | 面板源码（state/page） |

### 计量 / 审计 / 安全

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| token 台账全自建 | user×channel×purpose×model_class×transport 五维归因，不依赖 magpie | 核心环断言 + 面板用量表 |
| 鉴权面 | `MASTRAPI_TOKEN` 一闸全路由（模型端点同闸防白嫖）；Bearer + httpOnly cookie + 面板弹层 | `auth-test.mjs` + 活体浏览器 |
| MCP 门面 | magpie 等 MCP 客户端反向接入，Bearer 透传 | `mcp-smoke-test.mjs` |
| 治理 | 终态会话 GC（默认 30 天，留产物）、L1 内存底线预检排队 | `gc-mem-test.mjs` |

### 拓展与自动化

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| Extension Host v2 | 权限显式声明、依赖拓扑、崩溃隔离、原语 submit/cron/channel/http/exec/state/log | `ext-v2-test.mjs` |
| deepwiki 链 | cron 拉托管仓库 → sha 门（无新 commit 不重生成）→ FTS 三元组检索 → Router 盘点直答 | `deepwiki-gate-test.mjs` |
| agent-git 会话归档 | 会话树增量导出 git commit 归档仓 | 装载面 + 活体 |
| repofs 虚拟分支 | GitButler 同构 headless 集成面 | `repofs-test.mjs` |
| 面板 | 任务流转/用量汇总/wiki 检索/SSE 实时事件/token 弹层 | 浏览器实测 |

## B. 距离"数字员工"的真实差距

> 结论先行（2026-12-12 更新）：**主动性闭环已落地（M8）——"没人交代时它在巡检，ignore 一条不花钱"**。剩余身份级缺口收敛为两件：**预算执法**与 **per-user 凭证**。

### 高优先（数字员工身份级）

| # | 差距 | 现状 vs 目标 | 建议做法 |
| --- | --- | --- | --- |
| 1 | ~~主动找活闭环~~ **已落地（M8）** | trigger_queue + 两级过滤 + Watchdog 已上线（见 A 节）。残余仅是拼装活：群聊监控/CI 回调等**观察源插件**按需写（`api.trigger` 入口已备） | 观察源=普通 ext 插件，一例 30 行 |
| 2 | **预算与配额执行** | 现状：ledger 只**计量**，无**执法**——无 per-user 配额、无 soft/hard 预算、超支不拦 | ledger 上盖 quota 表：per user/channel 日预算 soft 告警（Router 提示）/ hard 拒单；ModelQueue 优先级（交互抢占后台） |
| 3 | **per-user 凭证** | 现状：单共享 `MASTRAPI_TOKEN`；user/channel 归因是**申报值**（渠道自报），非验证值 | token→user 映射表；渠道 inbound 携带的 userid 与凭证绑定校验；面板按人隔离视图 |

### 中优先（运维与省 token 深化）

| # | 差距 | 现状 vs 目标 |
| --- | --- | --- |
| 4 | 面板深化 | 现为单页（任务/用量/wiki/SSE）。缺：stage 时间线瀑布、Decision 理由链详情、Replay 渲染、Audit CSV 导出、p50/p95、预算水位 |
| 5 | 常驻运维 | 缺 launchd 服务安装、备份策略、magpie 降级演练脚本（"杀进程零丢单"机制已有，缺演练自动化） |
| 6 | 端点调度 | ModelGW 单 alias 单上游，**无 fallback/多端点调度/本地小模型 tier 路由**；闲置 compaction 未做；面板端 WebLLM/WebMCP（选配）未做 |
| 7 | 审计增强 | Decisions 流（含 ignore 与 "would accept"）与 policy 版本史未成表；CSV/JSON 导出未做 |

### 低优先（广度与收尾）

| # | 差距 | 说明 |
| --- | --- | --- |
| 8 | 渠道广度 | 飞书插件已写**无验收测试**；Telegram 按裁定暂缓；微信类未探 |
| 9 | GitButler 实战流 | repofs headless 集成面已测；"多 agent 并行→stack 出 PR"端到端实战未演练 |
| 10 | session-vault 兜底 | agit 归档已上线；离线镜像（无 git remote 场景）未做 |
| 11 | magpie 对账 | ledger vs magpie 账单 diff 表（设计为可选） |
| 12 | 注入防护 | 多人/开放场景的行业难题；先小圈子使用 |

## C. 建议路线图（按差距编号）

1. ~~M8 主动性~~ ✅ **已完成 2026-12-12**：trigger_queue + 两级过滤 + watchdog（`trigger-test.mjs` CI）。
2. **M9 自控**：quota/budget 执法 + ModelQueue 优先级 + per-user token —— 多人开放的前置条件。
3. **M10 面板二期**：Execution 瀑布 + Audit 导出 + 预算水位（数据都在 ledger，纯前端工作量）。
4. 之后按使用反馈穿插：观察源插件（群聊监控/CI→trigger）、端点调度、渠道补测、GitButler 实战。
