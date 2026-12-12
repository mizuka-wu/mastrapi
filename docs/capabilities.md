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

### 执行体接入（M11）

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 拉取面协议 | 中心永不主动连执行体：poll→claim→heartbeat→report 四端点；claim 单行 CAS 唯一成功者，心跳续租，410=弃做 | `exec-test.mjs` + `exec-live-test.mjs`（HTTP 活体） |
| 能力硬闸 | 任务声明 caps（未声明=最小集 `model.local`）⊆ 执行体 caps；不足 poll 看不到、claim 409，双 fail-closed | 同上 |
| 租约治理 | TTL + watchdog 回收：过期→requeued/`attempt++`、派遣记 `lease expired`、3 次弃单；迟到 report 409 + `exec.late_report` 留痕（旧结果不得覆盖新派发） | `exec-test.mjs` + `exec-live-test.mjs` |
| 两本账 | `basis=settled`（网关实测）/`reported_external`（外部自报，归因照票面）分列；unreported 缺列不并 0；`show`/`usage`/面板/审计全部按 basis 呈现 | `exec-live-test.mjs` + `audit-test.mjs` |
| 外跑活体演示 | 零依赖演示执行体：`tools/external-agent-demo.mjs`（`--cmd` 在外部机器真跑命令，缺省模拟计算；可选迟到回写自检） | `exec-live-test.mjs`（临时 MASTRAPI_HOME + 随机端口，CI 常跑） |
| ExecRegistry 名册（M11b） | `executors.json` 热读：名册存在且无人覆盖声明能力→提交即 `waiting_exec`+`exec.unavailable`；能力够的 poll 解锁（`exec.resumed`）；`busy`（max_parallel 满）/`disabled` claim 409；poll/claim 记 `exec_health`。名册非白名单：无文件=闸门关闭走当场校验 | `exec-test.mjs` §7、`executors.example.json` |

### 排障链 P0（M12，设计单 06）

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| 宿主裁决 | `decideNext` 纯函数判四停止条件（预算≥顶/收口完成/置信<阈值转人/继续）；`triage decide` CLI 暴露给 worker，**calls/tokens 取台账权威值不信模型自报** | `triage-test.mjs` L1 全分支+单调性 |
| 票级硬顶 | `submit --max-calls/--max-tokens`；网关转发前预检（与 M9 人级预算同位），达顶拒下一笔 429；票面账 settled+外报全计入 | `triage-test.mjs`（真 gw 桩 429） |
| 证据链铁律 | 报告=结构化 `report_json`；evidence 须 `type+ref` 齐备才进 findings，无证据 claim 写库处机械降级进 pending + `triage.demoted` 留痕；非 JSON 报告 `triage.report_unstructured` | 同上 |
| 人回合 | 反问必须给候选（空候选拒装载=不做开放式追问）、回执∈候选、超时按默认继续标 `assumed`（72h 默认，tick 回收）；面板票详情问答+候选按钮 | `triage-test.mjs` + 活体 ask/reply |
| worker 契约 | `kind=triage` 票的 prompt 注入四段排障契约（回路/报告 schema/降级/反问），运行形态仍单 pi 会话——workflow 语义在宿主执法不在编排 | `workerPrompt` + 活体 |

> 排障链边界（M12）：机制面已齐，**剩余是数据与运营**——L3 回归集需 ≥2 周真实故障票做基线（设计单要求的 10–20 条历史故障）；反问超 2 次的票内计数由 worker 自律+`triage.decide` 台账侧可稽核，硬拦在 02 终态硬闸；「要不要继续」的 Router 路由决策（人回执后派给谁）复用 02 派发面，未单做。

> 拉取面边界（M11b，2026-12-12）：拉取面 + 两本账 + 呈现面 + **ExecRegistry 名册**均已落地——`executors.json` 热读（caps 覆盖判定/disabled 排除/`max_parallel` 满→claim 409 busy）、名册存在且无人覆盖声明能力时提交即转 `waiting_exec` + `exec.unavailable`，能力匹配的 poll 自动解锁（`exec.resumed`），poll/claim 记 `exec_health`。名册**不是白名单**：无名册文件时闸门关闭，ad-hoc 执行体仍按当场校验（fail-closed）通行。**剩余未实现**：owner 授权硬闸（与 permissions 统一）、健康过期降级（last_seen 超窗视为不可用）。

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
| 具名凭证（M9） | `principals.json`：token→已验证 user；scope 三级（panel/chat/admin）卡访问面；归因以票面为准、自报 header 作废；legacy 共享票存量零变化 | `quota-test.mjs` |
| 预算执法（M9） | hard：网关转发前预检，达顶拒下一笔 429（零模型流量）；soft：ledger 收口处每日一条 `budget.soft` 域事件；面板水位条 | `quota-test.mjs` |
| 审计导出（M10） | `/panel/audit?ticket=`：一票全记录（票/派遣/时间线/账/域事件）JSON 整包或 JSONL 流；无关主体事件不混入由查询收口保证 | `audit-test.mjs` |
| MCP 门面 | magpie 等 MCP 客户端反向接入，Bearer 透传 | `mcp-smoke-test.mjs` |
| 治理 | 终态会话 GC（默认 30 天，留产物）、L1 内存底线预检排队 | `gc-mem-test.mjs` |

### 拓展与自动化

| 能力 | 说明 | 证据 |
| --- | --- | --- |
| Extension Host v2 | 权限显式声明、依赖拓扑、崩溃隔离、原语 submit/cron/channel/http/exec/state/log | `ext-v2-test.mjs` |
| deepwiki 链 | cron 拉托管仓库 → sha 门（无新 commit 不重生成）→ FTS 三元组检索 → Router 盘点直答 | `deepwiki-gate-test.mjs` |
| agent-git 会话归档 | 会话树增量导出 git commit 归档仓 | 装载面 + 活体 |
| repofs 虚拟分支 | GitButler 同构 headless 集成面 | `repofs-test.mjs` |
| 面板 | 任务流转/用量汇总/wiki 检索/SSE 实时事件/token 弹层/预算水位/成本趋势/阶段瀑布/审计包导出 | 浏览器实测 |

## B. 距离"数字员工"的真实差距

> 结论先行（2026-12-12 三次更新）：**三大身份级差距合拢（M8/M9）+ 面板二期落地（M10 审计导出/瀑布/趋势）**。机制面已齐；方向转入设计单 8 张（GitHub issues，label `design`）——执行体接入、身份权限、场景链（排障 P0）。

### 高优先（数字员工身份级）

| # | 差距 | 现状 |
| --- | --- | --- |
| 1 | ~~主动找活闭环~~ ✅ M8 | trigger_queue + 两级过滤 + Watchdog；残余=观察源插件按需拼装（`api.trigger` 入口已备） |
| 2 | ~~预算与配额执行~~ ✅ M9 | hard 预检 429 / soft 每日一条 / 面板水位。挂账：ModelQueue 优先级（交互抢占后台）——单用户下 slot+BusyError 排队已够用 |
| 3 | ~~per-user 凭证~~ ✅ M9 | `principals.json` 具名票=已验证归因 + scope 访问面。挂账：票的生成/吊销 CLI 助手（现在直接编辑文件） |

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

1. ~~M8 主动性~~ ✅ **已完成**：trigger_queue + 两级过滤 + watchdog。
2. ~~M9 自控~~ ✅ **已完成**：principals.json 具名票（已验证归因+scope）+ hard/soft 预算执法。
3. ~~M10 面板二期~~ ✅ **已完成 2026-12-12**：阶段瀑布 + 审计包导出（JSON/JSONL）+ 近 7 日成本趋势（`audit-test.mjs` CI）。
4. 之后按使用反馈穿插：ModelQueue 优先级、观察源插件（群聊监控/CI→trigger）、launchd 常驻、端点调度 fallback、渠道补测、GitButler 实战。
5. **设计单 8 张已开 GitHub issues（label `design`）**：01 总纲（骨架宪法/能力矩阵/不可自改清单/测试五分层）、02 执行体接入（统一工具面/租约/两本账）、03 身份与权限（OAuth2/身份表/检索期隔离/泄漏面）、04 外部对接（magpie 分发/issue 双向同步/对账）、05 数据源场景链、06 排障回路（P0 首发场景）、07 开发助手（破坏性四档）、08 自我进化（重放验证/回滚）。每张附「维护者状态对照」标注与现物差距。**2026-12-12 全部出完并关闭：DESIGN §31–§38。**
