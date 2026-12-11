# mastrapi

**省 token 的"数字员工"**：个人/小团队的多用户 agent 助手。Router/Worker 双层架构（DeepSeek Harness super-agent 同构），计量与审计**全自建**（用户 × 渠道 × 用途 × 模型分类 × 传输），能力全部走 extension 协议拼装——内核里没有一件专属代码。

- 代码：[github.com/mizuka-wu/mastrapi](https://github.com/mizuka-wu/mastrapi)（Node ≥ 23.6，pnpm，TypeScript 零构建直跑）
- 上手：[快速接入](quickstart.md) · 原理：[完整设计](DESIGN.md) · 选型依据：[调研报告](RESEARCH.md)

## 能力矩阵（已实现）

| 域 | 能力 | 使用面 |
|---|---|---|
| **核心环** | 工单 submit→worker→report、stage 级耗时、并发 slot、长任务超时、崩溃恢复（重放**恰好一次**） | CLI `submit`/`ls`/`show`、面板 |
| **Router 对话层** | Vercel AI SDK 对接多 provider（OpenAI 兼容），网关计量归因 `user×channel`，工具调用全量审计入台账 | CLI `chat`、面板聊天、MCP |
| **计量审计（自建）** | `user × channel × purpose × class × transport` 五维聚合：calls/in/out/cache/cost；不依赖任何外部观测系统 | CLI `usage`、面板用量表 |
| **渠道层** | 标准渠道面（`api.channel` + ChannelManager）：console、QQ 官方 bot、**webapp 默认渠道**（面板即渠道，SSE 收发，报告恰好一次）；Telegram 等按同一面扩展 | `POST /v1/ext/webapp/inbound`、`GET .../events` |
| **extension v2** | `permissions` 硬闸 + `requires` 拓扑装载 + `provides` 服务注入 + `api.exec`（worker 型算力槽）+ `api.http`（插件自有路由/webhook 入站面） | `docs/extensions.example.json` |
| **三档算力** | L0 宿主直跑；L1 quicksand VM（真 Alpine 内核，9p 回传产物，**4 并发单工单 5.2s**、成本 ~0.001 元）；Cloudflare Workers 远程算力（`remote_exec` 工具，Code Mode 无 eval） | `submit --sandbox`、`remote_exec` |
| **多 agent 代码协调** | `repo add` 托管仓库 → 绑仓工单自动 `mastrapi/<ticket>` worktree（session/.agentdir 永不入库）；集成双通道：git-only stack 或 GitButler `but merge` 逐条 land | CLI `repo`/`integrate [--but] [--push]` |
| **托管仓库 + wiki** | deepwiki 插件 = cron + git 原语拼出：定期 clone/pull → wiki 生成派单 → FTS5 检索（`wiki_search`），**Router 盘点注入**（"有哪些项目"零 token 零工具直答） | CLI `wiki`、面板 wiki 页、`wiki_search` 工具 |
| **会话版本管理** | agent-git 归档插件：worker 会话 JSONL 树按工单入归档仓 | `extensions/archive.ts` |
| **控制面** | 内置面板：任务流转/stage 耗时/token 台账/工单详情回放/wiki 目录/聊天；崩溃恢复状态 `recovered N` | `http://127.0.0.1:3470` |
| **MCP 门面** | stdio MCP 服务器（chat/submit/show 三工具纯翻译层），magpie 等任何 MCP 客户端直配 | `docs/mcp.example.json` |
| **省 token 设计** | 小模型分层（router/aux tier）、prompt cache 命中入账（实测 87%）、盘点注入、便宜计算走 `remote_exec` 不派 worker、prompt 前缀稳定化 | 全局 |
| **工程质量** | CI 双 job：typecheck + 5 组真链测试（ext-v2/webapp-channel/mcp-smoke/cf-runner/核心环）+ smoke 哨兵；CF 免费额度可跑测试版 | GitHub Actions |

## 未做（明示）

- 更多 IM 渠道（Telegram 暂缓——`api.http` webhook 入站面已备）
- CF runner 异步队列（DO 排队；免费额度下同步 20s 内够用，最低优先）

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

M1–M4 全部落地（核心环 / Router / 渠道 / extension 体系 / 沙箱 / wiki / MCP / GitButler / CF 插件 / webapp 渠道 / L1 压测）。明细见 [README 状态清单](https://github.com/mizuka-wu/mastrapi#状态)。
