# 快速接入

## 1. 跑起来（3 分钟）

```bash
git clone https://github.com/mizuka-wu/mastrapi && cd mastrapi
corepack enable && pnpm install

# 模型网关配置：tier 分层（router=主对话模型，aux=小模型），每个 provider 一个 key 即一个"归属"
cp docs/gw.example.json .mastrapi/gw.json   # 填你的 OpenAI 兼容端点
node packages/cli/src/main.ts start          # 或 pnpm daemon
```

- 面板：`http://127.0.0.1:3470`——任务流转、stage 耗时、token 台账、wiki、聊天都在这一页
- 试一试：`node packages/cli/src/main.ts chat "你好" --user alice --channel cli`
- 查账：`node packages/cli/src/main.ts usage`（`user × channel × purpose × class × transport` 五维聚合）

状态文件都在 `.mastrapi/`（sqlite + 工单目录），`stop`/重启后自动恢复在飞工单（日志 `recovered N`）。

> 要给别人访问（局域网/隧道）：启动前 `export MASTRAPI_TOKEN=<token>`——全部路由（含模型端点）立即要求 Bearer 或面板弹层输 token；MCP 侧同名 env 透传。不设=完全关闭。给**具体的人**发票：`.mastrapi/principals.json` 写 `{"<随机令牌>": {"user":"bob","scope":"chat","hard_cny":0.5,"soft_cny":0.3}}`（模板 `docs/principals.example.json`）——账记到 bob 头上、scope 卡访问面、日预算达顶网关拒单，改文件即时生效。其他治理 env：`MASTRAPI_GC_DAYS`（终态会话回收，默认 30）、`MASTRAPI_SLOTS`（并发，默认 4）、`MASTRAPI_MEM_FLOOR_MB`（L1 内存底线，默认 2048）。

> 主动性（默认开启）：外部事件走 `mastrapi trigger <文本> --kind k`（或 HTTP `POST /v1/trigger`、插件 `api.trigger`）进过滤队列，规则→廉价模型→Router 三级递减烧钱；工单卡死由 watchdog 自动报警。行为配置在 `<stateDir>/triage.json`（模板 `docs/triage.example.json`），`{"enabled": false}` 可整体关闭。

## 2. 接入方式（任选，可叠加）

### 面板（默认渠道，零配置）
面板聊天走的就是标准渠道面（`api.channel`）：入站 `POST /v1/ext/webapp/inbound`，回复与任务报告（恰好一次）经该 tab 的 SSE `GET /v1/ext/webapp/events?session=<id>` 回推。启用 webapp 插件即可（见下）。

### magpie / 任何 MCP 客户端
把 [docs/mcp.example.json](https://github.com/mizuka-wu/mastrapi/blob/main/docs/mcp.example.json) 片段贴进 magpie Library→MCP（或任意 `mcpServers` 配置），四工具：`submit_task` / `task_status` / `wiki_search` / `usage_query`（只读台账，chat scope 只见本人）。归属用 `MASTRAPI_MCP_USER`/`MASTRAPI_MCP_CHANNEL` 区分，台账直接分人。

### CLI / HTTP
```bash
node packages/cli/src/main.ts submit "重构 parser 并补测试" --user bob --channel cli
node packages/cli/src/main.ts submit "跑一下这个脚本" --user bob --channel cli --sandbox   # L1 VM
node packages/cli/src/main.ts ls            # 工单 + 阶段
node packages/cli/src/main.ts show tkt_xxx  # 时间线/归属/台账/报告
```

### 外跑执行体（拉取面，M11）
中心**永不主动连执行体**——机器/同事的 agent/远端 runtime 自己上来领活：

```bash
# 派一单"外跑"（不启本机 pi worker，停在 queued 等人领）
node packages/cli/src/main.ts submit "整理 CSV 并出图" --user demo --channel extern --exec external --caps model.remote,net

# 另一台机器上跑执行体（零依赖演示；换成你自己的 agent 也行）
node tools/external-agent-demo.mjs --url http://<daemon>:3470 \
  --executor my-runner --caps model.remote,net --work-ms 1200 --verify-late-report

node packages/cli/src/main.ts show tkt_xxx   # external/caps/attempts + ledger 按 basis 分列
```

协议四端点：`GET /v1/exec/poll?caps=`（空数组=正常）、`POST /v1/exec/claim`（409=被抢/能力不足）、`POST /v1/exec/heartbeat`（410=租约已回收，必须弃做）、`POST /v1/exec/report`（409=迟到，中心留 `exec.late_report` 域事件）。执行体自报 usage 落 `basis=reported_external`，与网关实测 `settled` **分列呈现，永不并账**；预算硬拦只认 `settled`。可用 `--cmd '命令'` 让活真的在外部机器上跑（stdout 进 report），缺省模拟计算。

### 自建渠道（QQ/飞书/Telegram/webhook…）
启用插件即用：`cp docs/extensions.example.json .mastrapi/extensions.json`，内含 `deepwiki / archive / console / feishu / qqbot / cfworker / webapp` 七个示例。自己写渠道参照 [`extensions/webapp.ts`](https://github.com/mizuka-wu/mastrapi/blob/main/extensions/webapp.ts)（约 90 行）：`api.channel({send})` 出站 + `api.http` 挂 webhook 入站；权限在注册表里声明，装载期硬闸。

## 3. 选配算力

::: tip L1 沙箱（quicksand）
装好 quicksand 与本地 Alpine virt 镜像后，`MASTRAPI_SANDBOX=1` 启动 daemon，`submit --sandbox` 即进真 VM（独立内核，9p 回传产物）。实测 4 并发单工单 5.2s、收工 qemu 归零。
:::

::: tip Cloudflare 远程算力（免费额度）
`cf/runner` 用 wrangler 部署（Code Mode，Dynamic Worker 无 eval），`.mastrapi/extensions.json` 启用 `cfworker` 后 Router 自动挂出 `remote_exec` 工具——便宜计算不派 worker。调试面：`mastrapi cf health|submit|status|get`。
:::

## 4. 托管仓库 + wiki + 多 agent 代码

```bash
node packages/cli/src/main.ts repo add myproj https://github.com/you/myproj.git
# 启用 deepwiki 插件后:定期 pull → 生成 wiki → FTS5 检索;Router 自动盘点注入
node packages/cli/src/main.ts submit "修一下 README 的错别字" --user bob --channel cli --repo myproj
# 工单自动在 worktrees/myproj/<ticket> 的 mastrapi/<ticket> 分支干活
node packages/cli/src/main.ts integrate myproj tkt_a tkt_b        # git-only stack
node packages/cli/src/main.ts integrate myproj tkt_a --but        # GitButler 逐条 land
```

## 5. 审计口径

每笔模型调用记：`user × channel × purpose(router|worker|wiki|aux) × model class × transport(gateway|local)` + cache 命中与成本估算；每次工具调用入工单审计。`usage` 聚合、面板可查、工单 `show` 可回放。重启不丢账（sqlite）。
