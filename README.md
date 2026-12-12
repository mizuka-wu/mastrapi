# mastrapi

[![ci](https://github.com/mizuka-wu/mastrapi/actions/workflows/ci.yml/badge.svg)](https://github.com/mizuka-wu/mastrapi/actions/workflows/ci.yml)

个人数字员工 / super-agent 底座：**pi**（worker 执行内核）+ **Mastra**（Router 对话层，M3a）+ 自建 **ModelGW**（token 计量与路由），参考 DeepSeek Harness 的 Super-agent 双层架构（Router/Worker + 事件驱动 + Effects 持久副作用 + 看门狗）。

目标：省 token 的多渠道任务代理，全程可审计——谁（user）、从哪（channel）、干了什么（ticket/session 树）、花了多少（token 台账）、耗时多久（stage 时间线）。

## 架构（M1 已实现部分）

```
chat(CLI/panel/IM…) ─► Router(Mastra Agent，模型也走自家网关 purpose=router)
   tools: submit_task / task_status —— 只分派，不执行
        │
submit(CLI/IM/webhook…) ─► Engine(单写者事务状态机)
   ticket: open→queued→working→ready/failed→ended
   Effects 表：崩溃后副作用恰好一次重放
        │ launch_worker
        ▼
   Supervisor ── pi RPC 子进程（每 assignment 一个：独立 cwd + session 目录 + 归因 env）
        │                         │
        │                         ▼
        │                  ModelGW :3470 /v1/chat/completions
        │                  Vercel AI SDK provider 注册表
        │                  （openai-compatible：magpie/ollama/LM Studio/OpenAI；anthropic…）
        │                  X-Mastrap-Attribution → usage_ledger 每行落库
        ▼                  （provider/model/class/transport/tokens/latency）
   domain_events + stage_history（审计与耗时回放）
   /panel 控制页：任务流转 + 逐段耗时 + token 台账 + SSE 实时事件
```

- `packages/core`：Engine、域表（trigger/ticket/assignment/stage_history/effects/usage_ledger/domain_events）、wiki 检索索引（FTS5 三元组，`engine.wiki`），`node:sqlite`
- `packages/modelgw`：OpenAI 兼容网关，内部走 **Vercel AI SDK**（`ai` + `@ai-sdk/openai-compatible` / `@ai-sdk/anthropic`）。alias→provider 注册表，wire↔SDK 双向转换（含 tools/tool_calls/流式 usage），计量唯一收口。上游是谁无所谓——magpie 只是众多 provider 之一
- `packages/kernel`：pi 子进程池（slot 并发、超时、归因注入、agentdir 物化）+ **L1 沙箱执行**：`--sandbox` 任务在 [microsoft/quicksand](https://github.com/microsoft/quicksand) 硬件隔离 VM 里跑 pi（HVF 加速，热启动 ~0.3s；deny_all 网络仅端口转发到自家网关；工单目录 9p 挂载——session/产物直接落宿主，resume/归档/计量与宿主 worker 完全同构）
- `packages/router`：Router 对话层（**Mastra Agent** + tools 分派 Engine；会话历史存 `router_message` 表；`@mastra/core` posthog 遥测默认关闭）
- `packages/ext`：extension 装载体系（`extensions.json` 注册表 + 运行时动态装载；插件只拿窄接口 `ExtApi`——`submit` 派单/`every` 崩溃安全 cron/`channel` 渠道注册/`exec` worker 算力注册/`http` 自有路由(`/v1/ext/<插件>/…`，webhook 型渠道的入站面)/`onStop` 关停钩子/`log`；**v2 声明面**：`permissions` 能力白名单硬闸（未声明即抛，缺省=v1 三件套兼容）、`requires` 依赖拓扑装载 + `provides` 服务注入（`api.deps`）、依赖缺失/成环只失败受影响子树；内置插件（含渠道）：`extensions/deepwiki.ts`（cron+git：定期 clone/pull → worker 生成中文 wiki）、`extensions/archive.ts`（agent-git 会话归档：ticket/Router 对话/域事件/用量/pi 会话树按游标增量导出，git commit 成审计历史，可配 remote 推送）、`extensions/console.ts`/`feishu.ts`/`qqbot.ts`（渠道插件，见下）、`extensions/webapp.ts`（默认 webapp 渠道，见下）、`extensions/cfworker.ts`（worker 型算力，见下））
- `packages/channel`：IM 渠道内核 = 纯总线（适配器注册表 + 回推路由；渠道即插件——console/飞书/QQ 机器人等协议全在 `extensions/*.ts` 经 `api.channel` 注册；ticket 渠道形如 `<adapter>:<target>`，完成报告经 `im_notify` 恰好一次回推原会话）
- `packages/cli`：`mastrapi start|stop|submit [--sandbox|--repo|--exec external]|chat|ls|show|usage|wiki`
- `packages/mcp`：MCP 门面（stdio）——瘦面四工具 `submit_task`/`task_status`/`wiki_search`/`usage_query`，全部转发 daemon HTTP；其余能力走 CLI（工具面瘦身，省每轮 schema token）
- `packages/repofs`：git 原语（R9）——托管仓库注册表 + 每工单 `mastrapi/<ticket>` worktree（物理并发）+ 双通道集成：git-only stack（`integrate`，冲突如实停留）/ GitButler 桥接（`--but`：`but apply`+`but merge` 逐条 land 主干）
- `packages/webview`：`/panel` 控制页（自包含单页 + SSE 事件流，零外部资源）
- `cf/runner`：Cloudflare runner（L2 轻量算力，选配）——模型写的 JS 进一次性 Dynamic Worker 沙箱（零网络），`caps.fetchAllowed/store` RPC 回 loader 执行（host 清单 + R2 制品），D1 任务状态；`mastrapi cf` 直连

文档站：[mizuka-wu.github.io/mastrapi](https://mizuka-wu.github.io/mastrapi/)（能力矩阵 + 快速接入）· 设计细节见 [docs/DESIGN.md](docs/DESIGN.md)，调研见 [docs/RESEARCH.md](docs/RESEARCH.md)。

## 快速开始

要求：Node ≥ 23.6（用 `node:sqlite` 与原生 TS 运行），pnpm。

```bash
pnpm install
mkdir -p .mastrapi && cp docs/gw.example.json .mastrapi/gw.json   # 按需改成你的上游
node packages/cli/src/main.ts start        # daemon：网关 :3470 + Engine + Supervisor
# 另开终端
node packages/cli/src/main.ts chat "帮我写一个带类型注解的 LRU 缓存，要有测试" --session s1   # Router 对话→自动分派任务
node packages/cli/src/main.ts submit "写一个带类型注解的 LRU 缓存并自测" --user me --channel cli --alias worker
node packages/cli/src/main.ts submit "不可信任务：跑这段脚本" --user me --channel cli --sandbox   # L1：quicksand 硬件隔离 VM（需 MASTRAPI_SANDBOX=1）
node packages/cli/src/main.ts submit "外跑：整理 CSV 并出图" --user me --channel cli --exec external --caps model.remote,net
node tools/external-agent-demo.mjs --caps model.remote,net   # 另一终端＝外部执行体,自己 poll/claim/心跳/回写
node packages/cli/src/main.ts ls
node packages/cli/src/main.ts show tkt_xxx   # stage 时间线 + 逐段耗时 + token 汇总 + 报告
node packages/cli/src/main.ts usage          # user×channel×purpose×class×transport×basis 台账（settled/reported_external 分列）
```

上游模型别名在 `gw.json` 配置（示例默认指向 magpie 本地网关 `127.0.0.1:3425/v1`；本地 ollama/LM Studio 用 `transport:"local"` 别名，计量记 `cost=0`）。

## 状态

- [x] **M1** 无界面核心环：submit→worker→report、token 台账、stage 耗时、崩溃恢复（重放恰好一次）、并发 slot、长任务超时
- [x] **M2a** 控制页 `/panel`（任务流转/逐段耗时/token/SSE 实时）、ModelGW 换装 Vercel AI SDK 多 provider、GitHub Actions CI（typecheck + 无网上游 smoke）
- [x] **M2b** pi 会话续跑（崩溃后 `--session` 恢复原会话树继续干，非裸重放）、daemon 退出回收全部 pi 子进程、定价表（`cost_per_1k_in/out` → ledger 实测 cost 精确对账）
- [x] **M3b 渠道（渠道即插件）**：`cp docs/extensions.example.json .mastrapi/extensions.json` 填 `app_id/app_secret` 即接入——首选 **QQ 机器人**（`extensions/qqbot.ts`：官方 OpenAPI v2 私聊+群@，网关 WebSocket 心跳/断线重连/Invalid Session 重鉴权，60min 内挂 `msg_id` 被动回复，支持沙箱域与 mock 域）；飞书长连接同构可用（`extensions/feishu.ts`）；入站消息→Router 对话→回复到原会话；后台任务完成自动回推；用量按 `<adapter>:<target>` 会话粒度入账；协议验收见 `tools/qqbot-mock-test.mjs`（回环 mock 网关+REST，CI 常跑）
- [x] **M3a** Router 对话层：`POST /v1/chat` + `mastrapi chat` + panel 聊天框；Mastra Agent（`@mastra/core`）挂 `submit_task`/`task_status` 工具分派 Engine（只分派不执行）；Router 自身模型调用走自家网关（`purpose=router` 入台账）；会话历史 `router_message` 表可审计
- [x] **M3c extension 体系**：`cp docs/extensions.example.json .mastrapi/extensions.json` 启用即用；插件 = default-export `setup(api,config)`，窄接口 `ExtApi`（`submit`/`every`/`log`/`stateDir`）；cron 下次触发时刻持久化在 `ext_cron` 表——重启不重复触发、逾期补跑一次；内置 `extensions/deepwiki.ts`（clone/pull + wiki 生成派单，渠道 `cron:deepwiki` 审计）与 `extensions/archive.ts`（agent-git 会话归档，见 DESIGN §17）
- [x] **M3e 沙箱执行**：`MASTRAPI_SANDBOX=1` + `submit --sandbox` 即走 VM(一次性构建镜像:`pip install 'quick-sandbox[alpine]'` + node 镜像装 pi 同版本 + save);实测 9.7s ready,uname 为 guest Linux,文件经 9p 落宿主,ledger 归因不变,daemon 重启无 QEMU 残留
- [x] **M4 wiki 检索**：deepwiki 产物自动进 FTS5 三元组索引（中文子串可查，插件写完即搜得到）；三面消费——HTTP `/v1/wiki/search|tree|page`、CLI `mastrapi wiki <关键词>`、**Router 工具 `wiki_search`**（"哪个项目做过 X"零 token 回答，实测不再误派 worker）；面板新增 Wiki Tab（搜索/命中高亮/点击阅读）
- [x] **MCP 门面**：`node packages/mcp/src/main.ts` 即 stdio MCP 服务器（magpie/任何 MCP 客户端 command 直配）；瘦面四工具 submit_task/task_status/wiki_search/usage_query（usage_query 只读，chat scope 只见本人），归属默认 `mcp@mcp` 可覆盖，`sandbox:true`→L1；`tools/mcp-smoke-test.mjs` 回环验收进 CI
- [x] **R9 GitButler 集成面**：`mastrapi repo add <name> <url>` 注册托管仓库 → `submit --repo` 的工单直接在 `mastrapi/<ticket>` worktree 里干活（成功自动收口提交，session/.agentdir 永不入库），多工单物理并发；落地两条路：`integrate <repo> <tkt…> [--push]`（git-only stack，冲突停在最后成功点）或 `--but`（GitButler `but merge` 逐条 land 主干推 origin，实测双工单落 `origin/main`）
- [x] **R5 CF runner(选配)**:`cf/runner` 部署到 Workers(免费额度可跑)--Code Mode 官方形态(Dynamic Workers + capability RPC,无 eval),D1 状态 + R2 制品回传,`mastrapi cf health|submit|status|get` 直连;`tools/cf-runner-test.mjs` 全链验收进 CI
- [x] **ext v2 拓展面**：`permissions` 权限声明（硬闸拒绝）+ `requires` 依赖拓扑装载 + `provides` 服务注入（`api.deps`）+ `api.exec` worker 型算力槽——Cloudflare runner 由 `extensions/cfworker.ts` 挂成远程算力插件（CF 降为插件而非内核路由层，DESIGN §23），Router 经 `remote_exec` 工具直接消费（便宜计算不派 worker）；验收 `tools/ext-v2-test.mjs`（拓扑/注入/越权拒绝/失败子树/remote_exec 全链/cfworker×stub-runner 协议，CI 常跑）
- [x] **webapp 默认渠道（面板即渠道）**：控制页走与 QQ/飞书完全相同的标准渠道面——入站 `POST /v1/ext/webapp/inbound`（归属 `webuser`×`web:<tab>`），Router 回复与任务报告(`im_notify` 恰好一次)同经 `send()` 落回该 tab 的 SSE(`GET /v1/ext/webapp/events`)；插件禁用时页面自动回退 `/v1/chat` 直连；配套新增 ext `http` 能力面（插件自有路由，webhook 型渠道通用）；验收 `tools/webapp-channel-test.mjs`（SSE 全链/恰好一次/入站校验/权限闸，CI 常跑）
- [x] **L1 压测 + Router wiki 盘点注入**：`--sandbox` 工单 3 并发 **14s 全 ready**、4 并发打满 slot 单工单 **5.2s**（VM 并行冷启动、收工 qemu 归零、guest 真 Alpine 内核、产物 9p 落宿主、归属台账准确、单工单成本 0.001 元）——按工单冷启动够用，无需 VM 池；Router INSTRUCTIONS 注入 wiki 目录盘点，"有哪些托管项目"零 token 零工具直答（DESIGN §25）
- [x] **鉴权面（多人/远程前提）**：`MASTRAPI_TOKEN` 一闸盖住全部路由（模型端点同闸，仅 health 豁免）；Bearer 供 CLI/MCP，面板与 SSE 走 `POST /v1/auth` 换 httpOnly cookie（401 自动弹层）；MCP 门面透传。未设 token = 完全关闭，存量零变化；验收 `tools/auth-test.mjs`
- [x] **Router 会话折叠 + eval 集**：最近 12 条逐字、更早折成确定性纪要（零模型调用，prompt 有硬上界）；假 gw 脚本化 4 场景（派单/澄清/remote_exec/盘点直答）守决策质量；验收 `tools/router-fold-test.mjs`、`tools/router-eval-test.mjs`
- [x] **长跑治理**：`MASTRAPI_GC_DAYS`（默认 30）启动清终态超期会话目录（产物保留，会话已由 archive 入仓）；L1 内存预检（宿主 free 低于 `MASTRAPI_MEM_FLOOR_MB`=2048 排队不起 VM）；验收 `tools/gc-mem-test.mjs`
- [x] **CF 异步任务**：runner `?async=1`（waitUntil 续跑，D1 持久状态）+ cfworker `mode:"async"` 轮询——长任务不吊 HTTP 连接；stub 双态进 ext-v2 验收
- [x] **M8 主动性（DSH 最后拼图）**：`trigger_queue` + 两级过滤（规则零成本 ignore → 廉价模型 YES/NO → Router 复核）+ Watchdog（session mtime 进展证据，停顿免过滤直审，同进展点去重）；`api.trigger`/`POST /v1/trigger`/CLI 三面入队，面板可见省账统计；验收 `tools/trigger-test.mjs`
- [x] **M9 自控（多人前提）**：`principals.json` 具名票（token→已验证 user + scope panel/chat/admin + 日预算）；归因以票面为准（自报作废）；hard 预算网关预检 429、soft 越线每日一条域事件；面板预算水位。`MASTRAPI_TOKEN` 共享票=legacy 零变化；验收 `tools/quota-test.mjs`
- [x] **M10 面板二期**：审计包导出 `/panel/audit?ticket=`（JSON 整包 / JSONL 一行一记录：票+派遣+阶段时间线+账+域事件全记录）；票详情阶段耗时瀑布条；近 7 日 user×日 成本趋势格；验收 `tools/audit-test.mjs`
- [x] **M11 执行体接入（拉取面 + 两本账 + 活体演示）**：`submit --exec external --caps a,b` 不预建 assignment、不启本机 pi worker，外部执行体经 `GET /v1/exec/poll` → `POST /v1/exec/claim|heartbeat|report` 自领（中心永不主动连执行体）；能力未声明按最小集 fail-closed，claim 单行 CAS 唯一，租约过期 watchdog 回收 `attempt++`（3 次弃单），迟到 report 409 + `exec.late_report` 留痕；自报账 `basis=reported_external` 与网关实测 `settled` 分列（`show`/`usage`/面板/审计，unreported 单列不并 0）。演示执行体 `tools/external-agent-demo.mjs`；验收 `tools/exec-test.mjs`（engine 状态机）+ `tools/exec-live-test.mjs`（真 daemon + 外部执行体进程走 HTTP 全链，CI）
- [x] **M12 排障链 P0（设计单 06）**：`decideNext` 宿主纯函数判四停止条件（预算≥顶/收口完成/置信转人/继续），`triage decide` CLI 的 calls/tokens 取台账权威值不信模型自报；票级硬顶 `--max-calls/--max-tokens` 网关预检 429（与 M9 同位）；`report_json` 证据链铁律（无 evidence 的 claim 写库处机械降级进 pending+`triage.demoted`）；人回合反问必须给候选、回执∈候选、超时 assumed、面板候选按钮。验收 `tools/triage-test.mjs`
- [ ] **M3c+** 更多渠道（Telegram 按裁定暂缓）、R2→沙箱输入面（暂无消费者）、面板端小模型（选配）、观察源插件按需拼装（群聊监控/CI 回调→trigger）、ModelQueue 优先级（交互抢占后台）——pi-in-VM 已随 L1 实现（VM 内即完整 pi agent）

## License

未定（个人项目）。
