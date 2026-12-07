# 个人 Super-Agent 调研报告：pi + Mastra × magpie × DSH super-agent

日期：2026-12-06 · 仓库：mastrapi（绿地）
> 后续：完整设计已另行落盘 → [DESIGN.md](DESIGN.md)（含 quicksand/Cloudflare/GitButler/agent-git/deepwiki 插件/extension 架构/省 token 设计；本报告中"per-user magpie key 计量"方案已被裁定 A 取代，以 DESIGN.md §3 自建 ModelGW 为准）。

## 0. 需求汇总

| # | 需求 | 来源 |
| --- | --- | --- |
| R1 | Super-agent 形态：连续、高效（并行多任务）、主动（事件驱动）、持久（常驻+异常恢复），参考 DeepSeek Harness《Super-agent 设计探索》 | 原始 |
| R2 | 执行引擎基于 pi（earendil-works/pi），编排骨架考虑 Mastra | 原始 |
| R3 | 对接 magpie：模型、工具（MCP）、入口 | 原始 |
| R4 | Desktop 或页面：看到任务流转与耗时 | 原始 |
| R5 | 替代 OpenClaw 式多人使用场景 → 需要 token 用量统计、模型分类、按使用人/使用渠道划分，便于审计 | 补充 |

## 1. TL;DR 推荐架构

**pi 双形态会话做执行层 + 自研薄 Engine（移植 DSH 域模型）做编排层 + magpie 做模型网关与计量权威 + 自建 Web 面板做任务/用量视图；Mastra 作可选应用外壳（Studio 调试、schedules、@mastra/mcp），不做核心循环。**

```mermaid
flowchart TB
  subgraph entry["入口/渠道（Source 插件）"]
    IM[IM 渠道\nTelegram/飞书/…]
    MG[magpie 会话\n经 MCP server 提交任务]
    GIT[GitHub/Webhook/定时器]
  end
  subgraph engine["常驻守护进程（Bun/Node, launchd）"]
    ENG[薄 Engine\nTrigger→Eval→Decision→Ticket→Assignment\n事务性域事件 + Effects 持久副作用队列\nSQLite]
    RT[Router：常驻 pi 会话\nsteer/followUp 注入，评估候选、对外沟通]
    W1[Worker：pi AgentSession × N\n每 Ticket 独立会话+目录]
    BRIDGE[事件桥：pi events →\nusage ledger + span 导出]
  end
  subgraph magpie["magpie（桌面 app）"]
    GW[gateway 127.0.0.1:3425\n模型目录/路由组/配额/gateway key\n/v1/magpie/usage 增量台账]
    HUB[MCP hub\n/mcp/magpie/hub]
  end
  subgraph ui["观察面"]
    PANEL[自建 Web 面板\n执行/Trigger/用量/审计\nSSE 实时流转]
    STUDIO[Mastra Studio（可选）\nrun 级 trace 调试]
  end
  IM --> ENG
  GIT --> ENG
  MG --> ENG
  ENG --> RT
  ENG --> W1
  RT -->|models.json 自定义 provider| GW
  W1 -->|同左| GW
  W1 -->|MCP 工具| HUB
  ENG --> BRIDGE
  BRIDGE -->|每 user×channel 一把 key| GW
  BRIDGE --> PANEL
  ENG --> PANEL
  STUDIO -.span 导出.-> BRIDGE
```

要点：
- **Router/Worker 都是 pi 会话**。DSH 的关键交互——把通知/relay 注入"正在运行的主会话"、人随时 steer——只有 pi 的原生会话模型支持（`prompt()` steer/followUp 队列、`abort()`、常驻 `AgentSession`）。
- **域模型（Trigger/Thread/Eval/Ticket/Assignment）必须自研**，任何框架都不给；DSH 原型给了完整可移植的参考实现（MIT）。
- **计量：magpie gateway 是权威台账**，每 user×channel 一把 gateway key，配额/预算/归因免费获得；pi 事件里的 usage 做任务级细分。
- **UI 必须自建**（多人×渠道×模型的维度聚合不是 Mastra Studio 的预设），DSH Panel 的信息架构直接照抄。

## 2. 组件调研

### 2.1 pi（earendil-works/pi，pi.dev）— 执行引擎

`@earendil-works/pi-coding-agent` 最新 **1.8.0**。三层库：pi-ai（多 provider 统一流式调用+统一事件）→ pi-agent-core（工具循环）→ pi-coding-agent（产品/SDK）。

对本项目最重要的机制：

| 机制 | 事实 | 用处 |
| --- | --- | --- |
| SDK | `createAgentSession()` 进程内嵌；`session.prompt()`、`steer()`、`followUp()`、`abort()`、`waitForIdle()`；`session.subscribe(AgentSessionEvent)` | Router 常驻会话 + Worker 池直接内嵌进守护进程 |
| RPC 模式 | `pi --mode rpc`：JSONL stdin/stdout，长生命周期子进程；导出 `RpcClient` | 需要进程隔离时的 Worker 备选 |
| 事件流 | `agent_start/turn_start/message_start/message_end/turn_end/agent_end/agent_settled`、`tool_execution_start/update/end`（**end 带 `durationMs` 单调钟测量**）、`compaction_*`、`auto_retry_*`、`queue_update`；`message_update.usage` 携带 input/output/cacheRead/cacheWrite/totalTokens/cost | **耗时与 token 计量的第一数据源**；`agent_settled` 是"引擎不会再自动继续"的权威信号（DSH 里 report/waiting 的判定点） |
| 会话存储 | JSONL 文件，消息+事件构成**树**（branch/fork/compaction 摘要 entry，原始条目保留） | **回放级审计**：谁、何时、什么工具、什么参数、什么结果，全量可重放 |
| 扩展 | inline extension 可注册自定义工具/命令/事件 handler/`appendEntry()` 自定义会话条目 | 给 Router 注册 `orchestrator_eval_decide` 类工具（DSH 同款）；把 Ticket 状态写进会话条目做双写审计 |
| Provider | `models.json` 自定义 provider（api=anthropic-messages + baseUrl） | 指向 magpie gateway（社区插件 ohmygame 已验证此路线） |

缺口：无跨会话协调/任务域模型、无 web UI、subagent 靠扩展生态 → 全部由 Engine 层承担。

### 2.2 Mastra（@mastra/core 1.87.0，@mastra/observability 1.24.4）

关键事实（易踩坑的先说）：
- **Agent networks / `.network()` 已废弃**，官方推荐 supervisor agent 模式（`agent.stream()`/`generate()` 组合）。任何"网络编排"资料按废弃处理。
- 长驻套件已存在但多为 **beta**：durable agents（1.45.0+，agentic loop 跑在 workflow 内，PubSub 重连回放）、background tasks（1.29.0+，非阻塞长工具调用）、schedules/cron（1.50.0+，cron 触发 agent/workflow）、workflow suspend/resume（快照持久化）。
- 可观测性：每个 agent run/workflow step/tool call/model call 自动产 **span**→trace 层级时间线；span 结束自动抽取 duration/token/cost → **metrics**（聚合仪表盘）；logs 自动带 trace 关联；feedback 记录人工评价。存储：LibSQL（trace 可写）+ **DuckDB（metrics 必须 analytics 存储）**，可 composite 分流；OTel 兼容，可接 Langfuse/Datadog；`SensitiveDataFilter` 脱敏。
- `@mastra/mcp` 做 MCP client（可连 magpie hub）；Mastra server 提供 REST API 与 Studio UI。

定位判断：Mastra 给的是 **run 级**（一次请求生命周期）的流转/耗时/token 视图与存储；而 R4/R5 要的是**任务级**（Ticket 跨天存活、多人多渠道维度聚合）视图——Studio 画不出"这个 Ticket 现在等谁"。所以 Mastra 在本架构里是可选外壳：Studio 做深度调试、schedules 做"主动"触发器、@mastra/mcp 连 hub；核心循环不放它里面（beta 面漂移 + 与 pi 双 loop 重复）。

### 2.3 DSH super-agent（deepseek-ai/dsh-superagent-prototype，MIT）— 架构蓝本

2026-10-31 DeepSeek Harness 团队发文《Super-agent 设计探索》并开源原型。原型是 DeepSeek Harness 的插件（监听 GitHub/飞书，一个仓库一个主动干活 agent），自称 research code，不可直接上产——**但域模型和工程规则完全可移植**。

设计文章层（文章≠原型实现）：
- 双层架构：Router 承接人类交互/全局上下文/分派，Worker 独立 Session 并发执行、不直接对人说话；人同时只能跟 3–5 个活跃 Session 是瓶颈论据。
- 事件驱动：外部消息=**Trigger**，两级过滤（程序 gate → 模型评估），已分派任务的 **Thread** 订阅事件**直通 Worker** 不再过 Router；Inline&Spill（窗口内直接放、超预算留窗口外按需读）、Chain of Recall（沿 Trigger/Thread/Session 引用链找回历史）；投机执行（先干活后汇报）；异步 ReAct（工具改 start()/stop()，前台不阻塞）。
- 计算/状态/环境解耦（云端 loop + 本地轻量 daemon，BYOM）；独立 **Watchdog** 外回路（模型判断 Worker 是否实质进展/偏航）。
- 实验（合成负载，~300 消息/20 工作请求 ×5）：Super-agent 任务完成时间 p50 12.4 min / p95 15.7 min，单 Session 方案 p95 29.5 min；Router 压力 1→40 Trigger/min 时 batch 1.0→2.8，单决定分摊推理 6.4s→1.6s。**p50/p95 任务完成时长就是现成的度量口径**（R4）。

原型实现层（docs/007-architecture 是代码索引），值得直接移植的模式：
- **域对象**：Trigger（环境事件，含 disposition）→ Thread（同一话题/PR 的连续 Trigger）→ Eval（批量评估，有 deadline）→ Decision（accept/stop/ignore/unavailable + 结构化 reason 码）→ Ticket（工作项，Mandate 记录准入依据 `via=addressed|followup|admission|bot`）→ Assignment（一次执行）→ Report（ready/progress/waiting/blocked/failed/dropped）。
- **Engine 单写者**：全部状态一台 SQLite；Engine 方法同步、一命令一事务；副作用只在 commit 后经 **Effects 持久队列**执行（kind/key 幂等、指数退避、`Later` 让位）；**Outbox** 保证同 Ticket 同会话消息有序发送、失败三次才升级为系统问题、drop 有记录。
- **两级准入**：Policy（allowlist、admission table、bot 列表、accept mode）程序判定 + 主会话模型评估（`orchestrator_eval*` 工具），非 auto 模式下主动 accept 只记 "would accept"——**审计友好**。
- **Ticket stage 状态机**（docs/003）：person(delivery/answer/review/blocked/failed) / working(queued) / idle / working，"第一个命中行"决定，面板标签即人话——R4 的"任务流转"就是这张表的可视化 + stage 变迁时间戳。
- 恢复语义：restart 恢复笔记（先查目录/git 再动手）、"消息被 step 读入历史才算 read"的精确投递、后台任务 30 分钟上限、worker 槽位并发（人的消息可多用一个槽）。
- **Panel**（docs/005）：三问（现在要我做什么？系统健康吗？一件事从 Trigger 到结果的历史？）+ 六 tab（Overview/Source/Trigger/Eval/Execution/Settings）+ 搜索——R4 面板的信息架构原样可抄。

### 2.4 magpie（yetone/magpie，桌面 app，本机 /Applications/magpie.app）

对"对接 magpie"有四个面（docs/integrating.md 权威）：

| 面 | 事实 | 本项目用法 |
| --- | --- | --- |
| **LLM gateway** | `127.0.0.1:3425`（port 见 `~/.config/magpie/settings.json`）；`/v1/chat/completions`(OpenAI)、`/v1/messages`(Anthropic)、`/v1beta/…`(Gemini)、`/v1/models` 目录；`X-Magpie-Session` 路由查询 | pi 的 `models.json` 注册 provider（api=anthropic-messages，baseUrl=gateway）→ **模型全部走 magpie**（选型/路由组/fallback 归 magpie） |
| **Usage/配额** | key 命名调用方：`Authorization: Bearer magpie-<app-id>` → Usage 页/请求日志/路由规则按名归因；**gateway key 可绑模型集/账户/预算**；`GET /v1/magpie/usage/requests?cursor=start` 稳定 id 增量台账（含各 agent 会话文件回读）；`POST /v1/magpie/usage/requests` 可回填自报用量（≤5000/次） | **每 user×channel 一把 gateway key** → magpie 免费做配额/预算/模型白名单/按 key 的 token 台账（R5 核心） |
| **模型目录** | `/v1/models`：`id`(provider/model 或路由组名)、`reasoning`+`supported_reasoning_levels`、`context_window`、`max_output_tokens`、`modalities`、`?kind=image,video,embedding,rerank` | **模型分类直接读目录**，本地只维护"角色 tier → 模型/路由组"映射（Router 用便宜档、Worker 用强档，映射本身入库可审计） |
| **MCP hub** | Library 里勾选的 MCP server 聚合成一个 Streamable HTTP server：`/mcp/magpie/hub`（按 agent 分发为 `/mcp/magpie/hub/<agent>`） | pi 的 MCP 扩展 / @mastra/mcp 连 hub → 工具与 magpie Library 同源 |

其他：magpie 已内置 **pi 适配器**（`internal/agent/agents.go` 有 `piLike(…, "pi", "Pi", …)`，含写 `models.json` provider、装 magpie 扩展的逻辑）→ magpie 已能把 pi 当 CLI agent 接模型；插件体系（provider 插件含 pi package、gateway 中间件 `onRequest/onEvent`）**不能**给 Agents 页加行、不能写别人配置——"Agents 页一行"需要给 magpie 提 PR（有流程，后期可做）。守护进程与 magpie 会话的交互走"我们的 daemon 暴露 MCP server"最稳。

### 2.5 OpenClaw（对标/被替代对象）

自托管 gateway daemon + 渠道插件（Telegram/WhatsApp/Discord/Slack/…，`dmPolicy: pairing|allowlist|open`、`allowFrom` 白名单）+ WS typed API + Control UI（127.0.0.1:18789）。用量能力：session 推导的 token/估算成本 + Anthropic/OpenAI Admin API 账单卡 + 会话 `/status`。
**差距（= R5 要补的）**：归因停留在 session 粒度，无 user×channel×模型分类的稳定计量维度、无预算/配额 enforcement、审计事件与用量不关联。这验证了自建的必要性，同时它的渠道插件形态（IM 入口、白名单）是 R1"连续"的 UX 基线。

## 3. 架构方案对比

| 维度 | A：Mastra 为核心 | B：纯 pi + 全自建 | C（推荐）：pi 执行 + 自研薄 Engine + magpie 计量 + Mastra 外壳 |
| --- | --- | --- | --- |
| Router 形态 | durable agent（loop in workflow，beta）；对"运行中会话注入 steer"的表达别扭 | 常驻 pi 会话，DSH 原生同构 ✅ | 同 B ✅ |
| 任务域模型 | 仍要自写（框架无 Ticket/Trigger） | 自写 | 自写（移植 DSH，工作量已探明） |
| 流转/耗时 UI | Studio 免费送 run 级 trace ✅；任务级仍自建 | 全自建 | 自建任务级面板 + Studio 免费 run 级 ✅ |
| token 计量 | Mastra 自动 span 抽取 token/cost ✅，但 user/channel 维度非预设 | 自己从 pi usage 聚合 | magpie gateway key 台账（权威、带配额）+ pi usage 任务级细分 ✅✅ |
| 事件驱动/主动 | schedules/cron（beta）✅ | 自写 poll/timer（DSH passes 模式，2s 一轮，很薄） | 自写 passes；需要 cron 语义时借 Mastra schedules |
| 主要风险 | beta API 漂移；与 pi 双 agent loop 重叠；networks 废弃史 | 观察面从零 | 边界纪律：Mastra 只做外壳，防核心漂移进去 |
| 结论 | 不选：买 beta 换来的是最不关键的部分 | 可行但重复造观察面板 | 各层用各自最硬的件 |

Bun/Node 单守护进程（launchd 常驻）+ SQLite 单文件（WAL）即可；DSH 证明这套规模不需要任何分布式设施。

## 4. 计量与审计设计（R4+R5 核心）

### 4.1 归因链（每个数据点都能回答"谁、从哪、在哪个任务、用什么模型"）

```
User（绑定表：渠道账号→user，allowlist 即 DSH Policy）
  → Trigger(source, channel, sender, thread)
    → Decision(via, reason 码, policyVersion)
      → Ticket(origin user/channel) → Assignment → pi session(JSONL)
模型调用：per-user×channel gateway key + X-Magpie-Session=<ticket 关联 id>
```

### 4.2 三层数据源

| 层 | 来源 | 粒度 | 用途 |
| --- | --- | --- | --- |
| 权威台账 | magpie `GET /v1/magpie/usage/requests?cursor=start`（稳定 id、可增量、含 vendor 原始 id） | 每次模型调用：tokens/cost/模型/agent | 对账、计费口径、预算 vs 实际；POST 回填可补自报 |
| 任务级细分 | pi 事件：`message_update.usage`（input/output/cache/cost）+ `tool_execution_end.durationMs` + `agent_settled` | 每 turn/每工具 | 按 ticket/assignment 聚合 token 与耗时；p50/p95（DSH 实验口径） |
| 回放审计 | pi session JSONL 树 + Engine 域事件表（`trigger.received/eval.started/decision.recorded/ticket.*/assignment.*` 全带时间戳） | 全量 | 重放"系统当时为什么这么做"；Policy 评估留 "would accept" 记录 |

三表用 `ticket_id / assignment_id / session_id / gateway request id` 互相关联；stage 变迁落 `stage_history` 表（谁结束等待、等了多久），面板时间线与耗时报表都从它出。

### 4.3 key 方案（配额与隔离免费拿）

- 每 `user×channel` 一把 magpie gateway key（如 `msapi-<user>-<tg>`），绑该用户允许的模型集与预算 → magpie Usage 页天然出 user/channel 维度；daemon 把 key→(user,channel) 映射入库，向 pi 会话按 Ticket 归属注入。
- 模型分类 = magpie `/v1/models` 目录（reasoning/context/modalities/kind/路由组）+ 本地"角色 tier→模型"映射（router/eval/worker/aux 各一档，映射变更走有版本号的 settings 记录，可审计）。
- 用户额度自视图：daemon 聚合 gateway cursor + pi usage，出 user×channel×model×day 报表；超预算在 Engine Policy 里拒启新 Ticket（gateway 预算兜底在途调用）。

### 4.4 面板信息架构（DSH panel 三问 + Usage 扩展）

1. **Overview**：等我的（按人分）、系统健康、24h 活动量、worker 负载、24h 成本。
2. **Execution**：stage 过滤（Open/Queued/Working/Waiting/Ended…）、Ticket 详情 = Trigger→Decision→Assignment 链 + stage 时间线 + 用量小票。
3. **Trigger/Eval**：过滤计数、Decisions 与理由（审计主入口）。
4. **Usage**：user×channel×模型 tier×日期 的 token/成本/任务数/p50-p95；预算水位。
5. **Settings**：用户/渠道绑定、Policy、tier 映射、密钥。
实现：单进程内 HTTP+SSE（事件即 Engine DomainEvents + pi 事件转发），前端一个 SvelteKit/Next 静态页；**desktop** 后续 Tauri 套壳即可（先页面，桌面不是瓶颈）。Mastra Studio 本地另起，作 run 级深调试（可选 OTel/span 导出）。

## 5. 风险清单

| 风险 | 缓解 |
| --- | --- |
| 多用户安全：prompt 注入、跨 user 上下文泄漏、Worker 以本人 OS 权限跑命令 | DSH Policy 全套（allowlist/admission/Mandate）；每 user 目录隔离；Worker 工具白名单+blocked commands；敏感动作走 person/review stage |
| magpie 单点：gateway 挂了 = 全部模型调用失败 | daemon 探活（`/api/hello`）；降级只读/排队不丢 Trigger；用量 cursor 断点续传 |
| Mastra beta 漂移（durable/schedules）、networks 已废弃 | 核心不依赖 Mastra；外壳集成面窄（span 导出 + mcp client） |
| pi API 快演进 | 锁 `@earendil-works/pi-coding-agent` 精确版本；只用 SDK/RPC 文档面 |
| DSH 原型是 research code | 只移植域模型/规则/面板 IA，代码重写（其文档 MIT，含完整语义规格） |
| 审计数据体量（JSONL+usage） | 保留策略（域事件永久、原始事件 90 天滚动、台账不删）；状态目录自动备份（magpie 自己就这么干） |
| macOS 常驻 | launchd plist + 单实例锁（DSH 的 state dir lock 模式）；crash 后 assignment 恢复笔记 |

## 6. MVP 路径（建议里程碑，各步可验收）

1. **M1 执行层**：Bun 工程，pi SDK 嵌 Worker（每 Ticket 一 AgentSession+目录），provider 指向 magpie gateway；CLI 提交任务 → 出结果 + 事件落 SQLite。验收：一条任务从提交到 report，token/耗时可按 ticket 查询。
2. **M2 薄 Engine**：域表（trigger/thread/ticket/assignment/stage_history/effects）+ Engine 单写者事务 + Effects 队列 + 两级过滤（规则 gate + Router pi 会话 assessor 工具）。验收：模拟 3 渠道 300 消息脚本，ignore/accept 正确、重启不丢副作用。
3. **M3 计量**：user/channel 绑定表 + per-key 注入 + gateway usage cursor 同步 + tier 映射；Usage 页（先 SQLite 直查表格）。验收：按 user×channel×天 的报表与 magpie Usage 页对得上。
4. **M4 面板**：SSE 时间线 + stage 看板 + Ticket 详情 + 预算水位。验收：三问 10 秒内可答。
5. **M5 增强**：magpie MCP server 入口（从 magpie 会话提交/查询任务）、渠道插件（先一个 IM）、Mastra Studio 桥、Watchdog 会话、投机执行。

## 7. 关键参考

- pi：<https://github.com/earendil-works/pi>（docs/sdk.md、rpc.md、json.md、how-pi-works.md）；pi.dev
- DSH 文章：微信公众号《Super-agent 设计探索：迈向更自主的 Agent 系统》（2026-10-31）；摘要 <https://www.ithome.com/1/020/615.htm>
- DSH 原型：<https://github.com/deepseek-ai/dsh-superagent-prototype>（docs/003-execution、005-panel、007-architecture 必读）
- Mastra：<https://mastra.ai/docs/observability/overview>、long-running-agents（durable/background/schedules）、agents/networks（废弃公告）
- magpie：<https://github.com/yetone/magpie>（docs/integrating.md、docs/reference.md）、usemagpie.ai/docs（mcp-hub、library、plugins）
- OpenClaw：<https://docs.openclaw.ai>（architecture、usage-tracking、control-ui）
