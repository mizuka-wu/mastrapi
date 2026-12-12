# mastrapi

**省 token 的"数字员工"**：个人/小团队的多用户 agent 助手。Router/Worker 双层架构（DeepSeek Harness super-agent 同构），计量与审计**全自建**（用户 × 渠道 × 用途 × 模型分类 × 传输），能力全部走 extension 协议拼装——内核里没有一件专属代码。

- 代码：[github.com/mizuka-wu/mastrapi](https://github.com/mizuka-wu/mastrapi)（Node ≥ 23.6，pnpm，TypeScript 零构建直跑）
- 上手：[快速接入](quickstart.md) · 原理：[完整设计](DESIGN.md) · 选型依据：[调研报告](RESEARCH.md)

## 能力矩阵（已实现）

| 域 | 能力 | 使用面 |
|---|---|---|
| **核心环** | 工单 submit→worker→report、stage 级耗时、并发 slot、长任务超时、崩溃恢复（重放**恰好一次**） | CLI `submit`/`ls`/`show`、面板 |
| **Router 对话层** | Vercel AI SDK 对接多 provider（OpenAI 兼容），网关计量归因 `user×channel`，工具调用全量审计入台账 | CLI `chat`、面板聊天、MCP |
| **计量审计（自建）** | `user × channel × purpose × class × transport` 五维 + `basis` 两本账（`settled`/`reported_external` 分列）：calls/in/out/cache/cost；不依赖任何外部观测系统 | CLI `usage`、面板用量表 |
| **渠道层** | 标准渠道面（`api.channel` + ChannelManager）：console、QQ 官方 bot、**webapp 默认渠道**（面板即渠道，SSE 收发，报告恰好一次）；Telegram 等按同一面扩展 | `POST /v1/ext/webapp/inbound`、`GET .../events` |
| **extension v2** | `permissions` 硬闸 + `requires` 拓扑装载 + `provides` 服务注入 + `api.exec`（worker 型算力槽）+ `api.http`（插件自有路由/webhook 入站面） | `docs/extensions.example.json` |
| **三档算力** | L0 宿主直跑；L1 quicksand VM（真 Alpine 内核，9p 回传产物，**4 并发单工单 5.2s**、成本 ~0.001 元）；Cloudflare Workers 远程算力（`remote_exec` 工具，Code Mode 无 eval） | `submit --sandbox`、`remote_exec` |
| **执行体接入（M11）** | 拉取面 poll/claim/heartbeat/report（中心永不主动连执行体）；caps 硬闸 fail-closed；租约过期回收/`attempt++`/3 次弃单/迟到 report 409 留痕；两本账 `settled` vs `reported_external` 分列 | CLI `submit --exec external`、`executors.example.json`、`tools/external-agent-demo.mjs` |
| **多 agent 代码协调** | `repo add` 托管仓库 → 绑仓工单自动 `mastrapi/<ticket>` worktree（session/.agentdir 永不入库）；集成双通道：git-only stack 或 GitButler `but merge` 逐条 land | CLI `repo`/`integrate [--but] [--push]` |
| **托管仓库 + wiki** | deepwiki 插件 = cron + git 原语拼出：定期 clone/pull → wiki 生成派单 → FTS5 检索（`wiki_search`），**Router 盘点注入**（"有哪些项目"零 token 零工具直答） | CLI `wiki`、面板 wiki 页、`wiki_search` 工具 |
| **会话版本管理** | agent-git 归档插件：worker 会话 JSONL 树按工单入归档仓 | `extensions/archive.ts` |
| **控制面** | 内置面板：任务流转/stage 耗时/token 台账/工单详情回放/wiki 目录/聊天；崩溃恢复状态 `recovered N` | `http://127.0.0.1:3470` |
| **MCP 门面** | stdio MCP 服务器（submit_task/task_status/wiki_search/usage_query 四工具纯翻译层，受控扩展），magpie 等任何 MCP 客户端直配 | `docs/mcp.example.json` |
| **省 token 设计** | 小模型分层（router/aux tier）、prompt cache 命中入账（实测 87%）、盘点注入、便宜计算走 `remote_exec` 不派 worker、prompt 前缀稳定化 | 全局 |
| **安全面** | `MASTRAPI_TOKEN` 单闸覆盖全部路由（**模型端点同闸**，裸网关=烧钱口）；Bearer 供 CLI/MCP，面板/SSE 走 `POST /v1/auth` 换 httpOnly cookie（401 自动弹层）；零数据入口 HTML 豁免以承载弹层 | `tools/auth-test.mjs` |
| **多人自控（M9）** | `principals.json` 具名票：token→**已验证 user**（自报归因作废）、scope panel/chat/admin、日预算 hard 预检 429 + soft 每日报警、面板水位条 | `tools/quota-test.mjs`、`principals.example.json` |
| **长跑治理** | 终态工单会话目录按 `MASTRAPI_GC_DAYS`（默认 30）回收（产物保留）；L1 起 VM 前内存预检，不足排队不 OOM | `tools/gc-mem-test.mjs` |
| **质量回归** | Router 会话折叠（纪要+最近 12 条，零模型成本、prompt 硬上界）+ eval 集：假 gw 脚本化 4 场景守决策形态（派单/澄清/远程算力/盘点直答） | `tools/router-fold-test.mjs`、`tools/router-eval-test.mjs` |
| **主动性（M8）** | Trigger 事件队列 + 两级过滤（规则 ignore 零模型调用 → 廉价模型 YES/NO → Router 复核）+ Watchdog（session mtime 进展证据，停顿免过滤直审）；`triage.json` 声明式配置 | `tools/trigger-test.mjs`、`triage.example.json` |
| **工程质量** | CI 双 job：typecheck + 17 组真链测试（auth/quota/audit/ext-v2/webapp-channel/mcp-smoke/repofs/deepwiki-gate/router×2/gc-mem/trigger/cf-runner/exec×2/triage/核心环）+ smoke 哨兵；CF 免费额度可跑测试版 | GitHub Actions |

## 未做（明示）

- 更多 IM 渠道（Telegram 暂缓——`api.http` webhook 入站面已备）
- R2 制品 → 沙箱输入面（暂无消费者）；面板端小模型（选配）
- CF 任务已支持异步（`?async=1` + 轮询）；DO 排队仍无需——D1 状态持久，客户端轮询零成本

## 架构一页图

```
渠道层   console · QQ bot · webapp(SSE) · <任何插件渠道>   ← api.channel / api.http
   │ 归属 user×channel，入总线
Router   AI SDK 多 provider · 网关计量 · 工具审计 · wiki 盘点注入
   │ 分派                                  │ remote_exec(便宜计算)
Worker   pi agent 会话 × L0 宿主 / L1 quicksand VM      Cloudflare Worker(Code Mode)
   │ 产物/报告(恰好一次)                      │
核心环   工单状态机 · 并发 slot · 崩溃恢复 · stage 耗时 · 五维台账
仓库面   repos/<name> 全量 clone · worktrees/<repo>/<ticket> · mastrapi/<ticket> 分支
        integrate: git stack / GitButler but merge     deepwiki 插件: cron+git 拼装
```

## 进度

M1–M4 全部落地（核心环 / Router / 渠道 / extension 体系 / 沙箱 / wiki / MCP / GitButler / CF 插件 / webapp 渠道 / L1 压测）；M8–M11 主动/自控/审计/执行体接入同样落地。明细见 [README 状态清单](https://github.com/mizuka-wu/mastrapi#状态)。
