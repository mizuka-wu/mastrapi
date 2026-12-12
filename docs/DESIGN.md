# mastrapi 完整设计 v0.1

日期：2026-12-06 · 前置阅读：[RESEARCH.md](RESEARCH.md)
本设计在调研结论（方案 C）基础上，纳入四项新增能力与两条用户裁定：

- 新增：Cloudflare Workers 额外算力、microsoft/quicksand 本地 VM 沙箱、cron 定期拉取托管仓库并生成 deepwiki（供项目快速查找）、agent-git 会话版本管理 + GitButler 虚拟分支协调多 agent 代码。
- **裁定 A：用量统计必须全自建**，不依赖 magpie 的 key/台账做归因——magpie 只作模型传输通道（其 usage API 至多作对账参考）。
- **裁定 B：整体采用 DSH 式 extension 架构**——核心不感知具体渠道与业务；平台只提供 primitives（trigger、cron、git、sandbox、worker、计量、面板插槽），功能（如 deepwiki）是**用这些 primitives 拼出来的插件**。
- **裁定 C：产品主轴 = 省 token 的数字员工**——高频低智路径零成本（内置本地小模型）、端点级调度防侵蚀、工具面瘦身；控制面板可用浏览器内小模型（WebLLM）+ WebMCP 提供零 token 页面级 AI。见 §12。

## 0. 需求清单

| # | 需求 | 覆盖组件（§） |
| --- | --- | --- |
| R1 | Super-agent：连续、并行高效、主动、持久（DSH 双层/事件驱动/两级过滤/直通/投机执行/Watchdog） | §1 Core |
| R2 | 执行引擎 = pi（Router 常驻会话 + Worker 会话） | §1/§2 |
| R3 | 任务流转/耗时可视化面板 | §8 |
| R4 | token 用量统计、模型分类、按人/渠道归因 | §3（自建 ModelGW） |
| R5 | 任务审计（事件、回放、决策理由、预算） | §3.4 |
| R6 | extension 拓展架构（DSH 同构，deepwiki=拼装插件） | §2 |
| R7 | 沙箱执行：本地 VM（quicksand）+ 远端算力（Cloudflare） | §4 |
| R8 | cron 托管仓库 → 更新 → deepwiki 生成 → 项目快速查找 | §5 |
| R9 | 多 agent git 协调：GitButler 虚拟分支 | §6 |
| R10 | 会话版本管理：agent-git 理念 | §7 |
| R11 | 省 token 数字员工：内置小模型、端点调度、工具面瘦身、面板端 WebLLM/WebMCP | §12 |

## 1. 总体架构

```mermaid
flowchart TB
  subgraph EXT["入口与业务 = 扩展包（R6）"]
    MG["magpie MCP 入口"]
    IM["im-bridge / feishu / github<br/>（DSH dsh-* 同构）"]
    RS["repo-sync（cron+git）"]
    WG["wiki-gen（deepwiki 插件）"]
    WD["watchdog"]
  end
  subgraph CORE["mastrapi daemon（Bun 常驻，launchd）"]
    ENG["Engine 域状态机<br/>Trigger→Eval→Decision→Ticket→Assignment<br/>stage timing / Effects / Outbox / Policy"]
    SCH["调度器：passes 事件循环 + cron<br/>+ 心跳 + 预算检查"]
    KRN["pi 会话内核：Router 常驻会话 +<br/>Worker 会话池（并发槽/租约/空闲回收）"]
    GW["ModelGW 自建模型代理（R4）<br/>OpenAI/Anthropic/Gemini 兼容<br/>→ 归因 ledger + tier/配额 → magpie"]
    XR["扩展注册表：manifest/权限/生命周期"]
  end
  subgraph ENV["执行环境分级（R7）"]
    H["L0 本地目录（信任）"]
    Q["L1 Quicksand VM sidecar<br/>（Python，半信任）"]
    C["L2 Cloudflare Containers /<br/>Dynamic Worker（不受信/爆发）"]
  end
  subgraph ST["存储（全自持）"]
    DB[("SQLite：域表+usage ledger+<br/>schedule+repo 台账+wiki 索引")]
    SV[("session-vault git（R10）")]
    RC[("仓库镜像缓存 bare+worktree（R8）")]
  end
  MAG["magpie gateway（仅模型传输）"] --> LLM["各模型"]
  PANEL["面板：stage 看板/时间线/Usage/扩展 Tab（§8）"]
  EXT --> XR
  XR --> SCH
  RS --> SCH
  RS --> RC
  WG --> RC
  WG --> DB
  MG & IM --> ENG
  SCH --> ENG
  ENG --> KRN
  KRN --> GW --> MAG --> LLM
  KRN --> H & Q & C
  ENG --> DB
  KRN --> SV
  RC --> SV
  DB --> PANEL
  WD -.-> KRN
```

### 1.1 设计原则

1. **核心零业务**：Engine 不知道工单/GitHub/飞书/deepwiki；一切经 Trigger/Report/Effect 契约（DSH 原样）。
2. **功能=拼装**：平台 primitive 只有七类——`trigger.register`、`schedule.cron/heartbeat`、`git.clone/pull/mirror`、`sandbox.exec`、`worker.dispatch`、`usage.emit`、`panel.tab/tool/mcp`。deepwiki 插件不含任何特权，用它写的 API 别的扩展也能写。
3. **计量自持**：系统内所有模型调用（pi 会话、扩展 worker、deepwiki 生成器、甚至外部服务如 deepwiki-open）一律经 **ModelGW** 出口；ledger、tier、配额、预算全在本地。magpie 掉身份只影响传输可用性，不影响计量完整性。
4. **单进程单写者**：Engine 唯一写 SQLite；扩展走 effect/租约边界；崩溃重启幂等（DSH 恢复语义）。
5. **执行环境三档**（L0/L1/L2）由 Ticket 的 Mandate 声明，Policy 仲裁，不可越档。

### 1.2 代码布局（Bun monorepo）

```
mastrapi/
  packages/
    core/        # Engine：域表、状态机、Policy、Effects、Outbox、事件流
    kernel/      # pi 会话内核（createAgentSession、事件→域、passes、cron）
    modelgw/     # 模型代理 + ledger + tier/配额
    sandbox/     # L1 quicksand python sidecar + JSON-RPC 桥；L2 CF 客户端
    repofs/      # git primitives：bare 镜像、worktree、GitButler 集成
    search/      # wiki/仓库 embedding 索引（sqlite-vec）
    panel/       # SvelteKit + SSE，tab 注册
    sdk/         # 扩展 SDK：manifest、capability、类型
  ext/           # 一方扩展：im-bridge、feishu、github、repo-sync、
                 # wiki-gen、search、watchdog、magpie-entry(MCP)
  services/      # 可选三方：deepwiki-open(compose)、quicksand(uv)
```

## 2. Extension 系统（R6，DSH 同构）

### 2.1 两种形态

| 形态 | 载体 | 例 | 边界 |
| --- | --- | --- | --- |
| 进程内扩展 | npm workspace 包，`main(ctx: ExtensionContext)` | repo-sync、wiki-gen、feishu | TS 强类型 capability，权限 manifest 声明；仍是受信代码（DSH 的"插件=受信代码"立场沿用），但**只能经 capability 触达外部**，不开裸 fs/net |
| Sidecar 扩展 | 独立进程（Python/Node/容器），HTTP/JSON-RPC + 令牌 | quicksand 桥、deepwiki-open、CF 适配 | 内核只当外部服务探活；崩溃不影响核心 |

### 2.2 Manifest 与 capability

```jsonc
// ext/wiki-gen/manifest.jsonc
{
  "id": "wiki-gen", "version": "0.1",
  "requires": ["schedule", "git", "worker", "usage", "panel", "mcp"],
  "config": { "reposFrom": "repo-sync", "tier": "worker.default" }
}
```

`ExtensionContext` 提供的全部原语（内核唯一对外面）：

| capability | 提供 | 落点 |
| --- | --- | --- |
| `trigger.register(source)` | 注册 TriggerSource，投喂消息（渠道插件用） | Engine |
| `schedule.cron(expr, handler)` / `heartbeat(ms, handler)` | 持久化定时任务（重启续跑、错过补偿策略可配） | §1 调度器 |
| `git.mirror(repo)` / `git.pull(repo)` / `git.worktree(...)` | 托管仓库镜像与检出（凭据由内核持，扩展拿路径不拿 token） | repofs |
| `sandbox.exec(env, cmd, opts)` | 在 Mandate 允许档位跑命令（L0/L1/L2） | §4 |
| `worker.dispatch(spec)` → `Ticket` | 起一个 pi Worker 会话干一件事（经 Router/Policy，可标 `autonomous` 免评估） | Engine |
| `usage.emit(record)` | 上报**经 ModelGW 之外**发生的调用（回填，默认拒收无 gw_request_id 的记录） | ledger |
| `panel.tab(route, component)` / `panel.tool(...)` / `mcp.server(...)` | 加面板 Tab、加 Router 可 @ 的工具、暴露 MCP 工具 | §8/§3 |
| `kv` / `bus.on(domainEvent)` | 扩展私有状态（前缀隔离）、订阅域事件 | SQLite |

配置分层沿用 DSH：用户设置（`settings.jsonc`）、扩展设置（manifest `config`）、机器级绑定（source→渠道账号、用户表、密钥）三层；Policy 变更全走有版本号的 `settings.changed` 事件（审计）。

### 2.3 生命周期与故障隔离

- 启动顺序：core 表迁移 → ModelGW 监听 → 扩展按依赖启动；sidecar 探活失败 = 标记 degraded，不停摆核心。
- 扩展 handler 抛错/超时只影响其自身任务；schedule 任务失败进重试退避（同 Effects 队列语义）。
- 扩展不得直接 import `core` 内部模块（lint 规则 `no-restricted-imports` 强制），只依赖 `sdk` 类型。

## 3. 计量与审计（R4/R5，全自建）

### 3.1 ModelGW：唯一模型出口

进程内 HTTP 服务（同机端口，仅本机监听），兼容 OpenAI `/v1/chat/completions`（+`/v1/responses`）、Anthropic `/v1/messages`（+`count_tokens`），转发到 magpie gateway（或直连 provider 兜底 key）：

```
请求侧：解析 header: X-Mastrap-Attribution = {user, channel, ticket?, assignment?, purpose}
        （pi 会话由内核按 AgentSession provider 配置注入；sidecar 用各自 key 映射默认归属）
        → 查 tier 映射（逻辑档→实际模型/路由组）→ 配额预检（soft/hard）
        → 转发 magpie（透传流式 SSE）→ 从流尾 usage 帧提取 token
响应侧：落 ledger 一行
```

要点：
- token 数字**以 provider 响应的 usage 为准**（不信任 pi 自报；pi 事件 usage 用作交叉校验，差异>5% 报警）。
- 流式中断/重试也入账（重试记 `retry_of` 关联）；缓存读/写分开记。
- magpie 不可达：按 Policy 降级直连兜底 key 或排队拒绝，Ledger 记 `transport=fallback|rejected`——计量完整性与 magpie 无关（裁定 A 的落点）。
- sidecar/三方服务（quicksand 内的 agent、deepwiki-open）各发一把 gw key，无 attribution header 时以 key→默认归属，仍进同一 ledger。

### 3.2 ledger 与派生报表

`usage_ledger(id, ts, gw_request_id, user, channel, purpose, ticket?, assignment?, session_id?, provider, model_id, model_class, in, out, cache_r, cache_w, cost_micro, transport, status, latency_ms, retry_of?)`

- 派生：`v_usage_user_channel_day`、`v_usage_ticket`（任务成本）、`v_latency`（p50/p95，DSH 口径）；物化视图定时增量。
- 预算：用户×月、渠道×月、Ticket×任务三档，soft=提醒（Router notice），hard=ModelGW 拒绝 + Policy 拒起新 Ticket。
- magpie 可选对账：若其 usage API 可用，每日拉一次与 ledger 对比出 diff 报表（仅供置信，不参与归因，裁定 A）。

### 3.3 模型分类

本地 `model_catalog`（从 magpie `/v1/models` 定期同步 + 手工补充直连模型）：`model_id, display, provider, reasoning, ctx_window, modalities, kind, capability_tags[], cost_class(s/m/l/xl)`；tier 映射 `router/eval/worker/aux` → `{mode: manual|auto, candidates[], fallback}`。auto=按任务特征（上下文长、推理标签、模态）在候选内选最便宜满足者，选择理由写进 ledger（`tier_reason`）。

### 3.4 审计三层（修订版）

| 层 | 内容 | 载体 |
| --- | --- | --- |
| 域事件流 | `trigger.received / eval.* / decision.recorded(via,reason,policyVersion) / ticket.* / assignment.* / policy.changed` | SQLite append-only |
| 用量台账 | §3.2 每次调用 | SQLite |
| 会话回放 | pi JSONL 树 + session-vault git 快照（§7） | 文件系统 + git |

三表以 `ticket_id/assignment_id/session_id/gw_request_id` 互查；stage_history 时间戳供面板时间线与耗时报表；原始事件 90 天滚动、域事件与 ledger 永久。

## 4. 执行环境三档（R7）

| 档 | 载体 | 用于 | 隔离与网络 | 实现要点 |
| --- | --- | --- | --- | --- |
| L0 本地 | 每 Ticket 一目录（git worktree） | 自己的日常任务（信任） | 目录边界 + 工具白名单 | pi filesystem 限定 cwd；命令黑名单（DSH prepare/blocked commands 思路） |
| L1 本地 VM | **quicksand**（QEMU microVM，MIT） | 半信任：他人代跑、实验性命令、装包构建 | VM 级隔离；默认 `MOUNTS_ONLY`，可 `FULL`；9p 挂载 worktree；checkpoint/revert | **Python API**→`sandboxd` sidecar（uv 管理，JSON-RPC）：`create/exec(流式)/mount/snapshot/destroy`；预置镜像 `AgentSandbox`（python/uv/build-essential）；macOS Apple Silicon 用捆绑 QEMU；并发 VM 数受内存约束（512M~2G/台），内核侧再做一层 VM 池排队 |
| L2 远端 | **Cloudflare**：Containers/Sandbox SDK + Dynamic Worker/Code Mode | 不受信代码、重构建、突发并发、面向公网的 webhook 端点 | Container=microVM 级 Linux；Dynamic Worker=V8 隔离+方法级能力注入（不继承绑定凭据，可 `globalOutbound:null` 断网） | Workers 上部署 `mastrapi-runner`：任务队列（R2 制品+D1 状态）；Code Mode 让模型写 JS 只调注入方法（如 `listPRs()`），token 不出宿主 Worker；产物回传走 R2；审计冷存也归档到 R2 |

Worker 环境选择在 Assignment spec 里 `env: l0|l1|l2` + 资源声明（image/mem/net），Policy 校验上限（谁能用 L1/L2、每月 CF 预算）。Worker 会话本体（pi AgentSession）永远跑在 daemon 内；L1/L2 改变的是**工具执行落点**——给 pi 注入 `sandbox_exec/sandbox_files` 工具替代本地 bash/read/write，会话状态与计量不受影响。

CF 侧成本/延迟注意：跨洋 RTT 使 L2 只适合批量/异步类操作；daemon 侧以"租约+轮询"对账，L2 任务默认只接 Report-ready 级回调。

## 5. 托管仓库 + deepwiki 插件（R8，primitives 拼装的示范）

### 5.1 repo-sync 扩展（cron + git）

```
schedule.cron("17 3 * * *", async () => {
  for (const r of settings.managedRepos) {          // [{url, branch, watchPaths?}]
    const m = await ctx.git.mirror(r.url);           // bare 镜像缓存，增量 fetch
    const head = await ctx.git.head(m);
    if (head !== store.get(`head:${r.url}`)) {
      store.set(`head:${r.url}`, head);
      ctx.bus.emit('repo.updated', { repo: r.url, head, prev });   // → wiki-gen 订阅
    }
  }
});
```

凭据（deploy key/PAT）存内核 keystore，扩展只拿镜像路径。托管仓库清单本身也是机器级配置（审计）。

### 5.2 wiki-gen 扩展（deepwiki 生成 = 拼出来的插件）

两种后端，默认前者（自持、计量原生、可增量）：

1. **内置生成器**：订阅 `repo.updated` → `worker.dispatch({ purpose:'wiki', env:'l1', mandate: 只读镜像+写 wiki 输出目录 })`。worker 流水线（本身就是 pi 会话，按步骤产物落盘）：
   - 结构分析：文件树/依赖图/入口点抽取（程序化，零 token）；
   - 模块摘要：按目录分批 → eval tier 模型逐批摘要（经 ModelGW，计入该 repo 的 `purpose=wiki` 账）；
   - 页面合成：overview/架构/关键流程 mermaid + **codemap 行号导航**；
   - 增量：以 `prev..head` diff 圈定受影响页面重生成（全量重建仅作季度任务）。
   - 产物：`wiki/<repo>/<sha>/` markdown 集 + 元数据（页面↔源文件↔行号），写 DB 表 `wiki_pages`。
2. **deepwiki-open 后端（可选）**：compose 起服务，把它的 provider base 指到 ModelGW（gw key=默认归属 `purpose=wiki`），保留其 UI；diff 检测仍由 repo-sync 驱动，调其 API 重建。注意：deepwiki-open 有历史 CVE 报告，只允许本机监听、不出网。

### 5.3 项目快速查找

- `search` 扩展建 sqlite-vec 索引：wiki_pages（摘要+正文分块）+ repo 元数据 + README；embedding 走 ModelGW `aux` tier（或本地 ollama 直连，记 `transport=local`）。
- 暴露面：①面板搜索页；②MCP 工具 `search_repos/find_project`（任何 Worker 会话可直接"我们哪个项目做过 X"）；③Router 评估消息时可引用（"这个需求在 projA 有现成模块"）。
- 该扩展链即 R6 的验收样例：**core 里不存在任何 deepwiki 专属代码**。

## 6. 多 agent 代码协调：GitButler 虚拟分支（R9）

现状核实：GitButler 已转型"Version control for your agents"（0.23.5，2026-11），有 **CLI 二进制** + Desktop，宣称对 agent 场景"60% faster、80% fewer tool calls"；开源仓库 gitbutlerapp/gitbutler。虚拟分支=同一工作目录内把改动集按分支归属拆分，依赖分支可堆叠。

设计决策（重要，避免误用）：

1. **并发执行仍用 worktree**：多 Worker 同时在同仓库写代码，物理隔离（每 Assignment 一 worktree，DSH 已验证）不可少——虚拟分支是**单工作目录**的逻辑机制，不能当并发隔离用。
2. **GitButler 用在集成面**：
   - 每个 Ticket 的 worktree 分支命名 `mastrapi/<ticket>/<slug>`；完成后由 **integrator worker**（或人）在主工作区用 gitbutler 把这些虚拟分支堆叠、互验（stack 依赖：B 基于 A 时先叠 A）、逐个出 PR/合并——解决"多 agent 产出如何有序落地"而不是"如何并行写"。
   - Worker 侧也提供 `gb` CLI 工具（面板/Router 可指示"把这个改动挪到分支 X、拆分支"），符合用户"不同 agent 的代码用虚拟分支管理"的意图：逻辑归属由 GB 分支承载，物理并发由 worktree 承载。
3. **实现形态**：`repofs` 封装 `but` CLI（`--json` 输出优先）；daemon 串行包裹同仓库操作，读面统一 `but status --json`。
4. **已验证（M0）**：0.23.0+ 起 but 可在任意 git 仓库直接工作（无 setup、单分支时不碰 workspace ref）；无 TTY 全流程通过（§13）。残余风险仅多进程并发锁，由串行化消解。

## 7. 会话版本管理：agit 主轴 + session-vault 兜底（R10）

现状核实（2026-12-07 已验证）：AgentGit（Einsia/agent-git，Rust CLI `agit` + hub）= "每次 turn 一个 commit、每个会话一个分支"。**README 只宣传 Claude Code/Codex/agy/OpenCode/Cursor，但 CLI registered runtimes 实测含 pi（还有 OpenClaw/Hermes/WorkBuddy/gemini-cli/claude-desktop）**——`agit import <id> --from pi --link-only` 采纳成功；`agit setup` 可为 pi 目录开启自动捕获。完整版本需 hub 登录。

设计：

1. **session-vault（自持主干）**：内核把 pi 会话 JSONL（本就是 entries 树：id+parentId）镜像进一个 git 仓库：
   - 布局：`sessions/<session-id>/` 每 checkpoint 一次 commit（消息树文件 + `meta.json`：ticket/user/channel/head-entry）；分支=会话线，fork=树分叉的分支导出；
   - 触发：assignment 关键节点（report 提交、blocked、终态）+ `schedule.heartbeat` 兜底；git 历史本身即审计（谁在何时把会话推进到哪），与域事件表互相引用；
   - 回放：`mastrapi replay <ticket>` 重建任意 checkpoint 的会话上下文（pi 原生支持从 JSONL 载入）。
2. **agit 前置为主轴（M0 已验 pi 原生）**：`agit import <id> --from pi` 直接采纳；`agit setup`+`agit on` 给内核 Worker 目录开自动捕获（turn commit 进 `~/.agit/store`，本地自持）；`agit commit/push/share` 承担版本与分享，发布前跑 agit 自带密钥扫描。**session-vault 降级为可选项**：仅当需要完全脱离 hub 的 git 镜像审计时启用（heartbeat 定期把 JSONL 快照进 git，实现同 §1）。
3. 姿态：R10 语义（可版本、可恢复、可分享）由 agit 直接供给且捕获数据先落本地 store，不依赖 magpie/第三方模型服务；hub 仅承担版本库与分享的云端角色，可后置登录。

## 8. 面板（R3）

单个 SvelteKit SPA + SSE（域事件流直推），桌面=Tauri 二期壳。Tab = core 固定 4 个 + 扩展注册（§2.2 `panel.tab`）：

| Tab | 内容 | 数据源 |
| --- | --- | --- |
| Overview | 等我的（按人分）、健康（调度器/ModelGW/sidecar/CF）、24h 活动、Worker 负载、预算水位 | 域表+ledger |
| Execution | stage 过滤看板；Ticket 详情=Trigger→Decision(理由)→Assignment 链、**stage 时间线瀑布**、token/成本小票、Replay 按钮（渲染 JSONL 树） | 域表+ledger+vault |
| Usage | user×channel×model_class×日：token/成本/任务数/p50-p95；tier 命中率；预算进度；diff 对账表（若开 magpie 对账） | ledger 物化视图 |
| Audit | Decisions 流（含 ignore 与"would accept"）、policy/settings 版本史、导出 CSV/JSON | 域事件+ledger |
| └ 扩展 | search 页（§5.3）、wiki 浏览器（codemap 跳转）、repo-sync 状态 | 扩展 |

开发调试另挂 Mastra Studio（可选，run 级 span），不进产品面板。

## 9. 功能覆盖清单（能满足多少）

| 需求 | 覆盖 | 由谁满足 | 缺口/条件 |
| --- | --- | --- | --- |
| R1 super-agent 四特征 | ✅ 完整 | Engine+Router/Worker+两级过滤+直通+投机执行+Watchdog（DSH 语义全移植） | 无 |
| R2 pi 执行 | ✅ 完整 | pi SDK 内嵌；事件/usage 原生 | 锁版本 |
| R3 流转/耗时可视化 | ✅ 完整 | 自建面板（任务级+聚合）；run 级借 Studio | 面板前端工作量 |
| R4 token 统计/模型分类/人渠道归因 | ✅ 完整（**全自建**，裁定 A） | ModelGW ledger+tier+配额；magpie 仅传输，对账可选 | 断言：凡不经 ModelGW 的调用 = 计量盲区（须收口） |
| R5 审计 | ✅ 完整 | 域事件+ledger+vault 三层，可回放 | 存储保留策略要执行 |
| R6 extension 架构 | ✅ 完整 | capability SDK+manifest+权限+sidecar；deepwiki=拼装样例 | 第三方不受信扩展不在本期 |
| R7 沙箱 | ✅ 大部分 | L0 worktree / L1 quicksand VM / L2 CF | L1 并发受内存限；L2 需 CF 账号、跨洋延迟→只走异步 |
| R8 仓库定时更新+deepwiki+快速查找 | ✅ 完整 | repo-sync+wiki-gen+search（sqlite-vec） | wiki 质量需抽检期 |
| R9 | 多 agent git 协调 | ✅ 完整 | worktree 并发 + `but` headless 虚拟分支集成堆叠（M0 已验 §13） | 残余：多 but 进程并发→daemon 串行 |
| R10 | 会话版本管理 | ✅ 完整 | **agit 原生捕获 pi**（M0 已验）：turn commit/branch/fork/share；session-vault 作离线镜像可选 | 完整版本需 hub 登录（link-only 离线可用） |
| R11 省 token 数字员工（裁定 C） | ✅ 设计齐（§12） | 本地小模型 tier+端点调度+工具面瘦身+缓存纪律+面板端 WebLLM | 本地模型质量下限；WebLLM 属 P2 |
| 附：magpie 生态接入 | ✅ | MCP hub 反向、Library 同源 | magpie 常驻，有降级 |
| 附：多人开放 | ⚠️ 机制全在 | Policy/admission/预算/隔离 | 注入防护行业难题，先小圈子 |
| R12 骨架宪法（设计单 01） | ✅ 完整 | §31：四句话骨架+能力矩阵+不可自改九类+测试五分层 | 矩阵 ◐ 两簇归单 02/05/06/07/08 |

结论（M0 后修订，§31 补 R12 骨架宪法 ✅）：11+2 项目标 **12 项完整、1 项大部分**（多人开放，属运营问题非机制缺口），主体无 ⚠️。

## 10. 里程碑

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| M0 验证（1-2 天） | V-GB（gitbutler headless）、V-AGIT（agit import pi JSONL）、quicksand macOS VM+9p、pi×ModelGW 最小会话、本地小模型端点（llama.cpp/MLX）吞吐实测 | ✅ 已完成 2026-12-07：5/5 过，见 §13 |
| M1 内核（1 周） | core 域表/状态机/Effects + kernel 会话池 + **ModelGW**（OpenAI 兼容+ledger+本地端点路由）+ CLI | 任务提交→report；token/耗时按 ticket 汇总 |
| M2 扩展与原语（1 周） | sdk capability + cron/passes + repo-sync + L0 + 两级过滤（eval 走本地小模型） | 300 消息压测 ignore/accept；repo.updated 可见 |
| M3 面板与计量（1 周） | 4 Tab+SSE+Usage 物化视图+预算 soft/hard+成本小票 | 三问 10 秒；ledger vs provider 账单误差 <5% |
| M4 deepwiki 链（1 周） | wiki-gen + search 索引 + search 面(HTTP/CLI/Router 工具) + wiki Tab | ✅ 2026-12-10（§19）："哪个项目做过 X"经 Router wiki_search 命中、零派单、零额外 token |
| M5 沙箱与协作（1-2 周） | quicksand sidecar+sandbox_exec；CF runner（选配）；GitButler 集成流；session-vault/agit-bridge | L1 断网可跑、checkpoint 回滚；stack 出 PR |
| M6 常驻运维 | launchd、备份、保留策略、Watchdog、magpie 降级演练 | 杀进程重启零丢单 |
| M7 省 token 深化 | ModelQueue 优先级/抢占（§12.2）、闲置 compaction、面板 WebLLM+WebMCP（P2） | 单任务均价环比降；交互延迟不被后台侵蚀 |

## 11. 风险清单（增补后）

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| 计量旁路（调用不走 ModelGW） | 高 | 自检枚举 provider 配置；pi usage 对账报警；sidecar key 强制 |
| 本地小模型质量下限（router/eval 误判） | 中 | 决策带 `model+tier_reason` 入审计；抽样复核；效果差则该 tier 升档，账上可见 |
| GitButler 同仓库多进程并发锁 | 低 | headless 已验（§13）；repofs 由 daemon 串行包裹，读面统一 `but status --json` |
| agit 完整版本依赖 hub（登录/外发） | 低 | `--link-only` 离线；`~/.agit/store` 本地自持；session-vault 镜像可选保留 |
| quicksand VM 内存压力 | 低 | boot 11s→按需冷启动即可（64G 下 VM 数充裕）；重活推 L2 |
| CF 成本与延迟 | 中 | L2 白名单+月预算；异步对账；L0/L1 可全替代 |
| deepwiki-open CVE | 低 | 默认内置生成器；若用仅本机监听 |
| magpie 单点 | 中 | ModelGW 兜底直连/本地端点；排队不丢 Trigger |
| 进程内扩展越权 | 中 | capability lint+manifest 审计；本期只装一方 |
| 多用户注入/越权 | 高 | Policy/Mandate/目录隔离；先小圈子 |
| Mastra beta 漂移 | 低 | 已离关键路径 |

## 12. 省 token 设计（R11）与 linger 参照

linger（simplexai-labs，本地个人 agent + 自研 PolyStrata MoE 分层推理）与本项目定位不同：它省 token 靠"全本地免费算力"，我们靠"层级归零 + 调度 + 瘦身"。**不整体采用**（服务端 Go+PostgreSQL+River 全家桶、自研引擎都不引入），但其 harness 工程细节是同源问题的成熟答案，逐项借用如下；旁证：其 Computer Daemon 的 Runtime adapters 里就有 **Pi RPC**（与 Codex/Claude/Antigravity 并列），pi RPC 面稳定性再添一例。

### 12.1 内置小模型端点（"免费 token 面"）

ModelGW 增加 `transport=local`：llama.cpp / MLX / LM Studio / Ollama / PolyStrata 均暴露 localhost OpenAI 兼容 API。tier 默认映射改为 `router/eval/aux → 本地小模型（0 成本）`，worker 仍走远端强模型；ledger 照记 token/延迟（cost=0），Usage 页区分 local/remote 两条成本曲线。magpie 掉线时本地端点即兜底（§11）。

### 12.2 ModelQueue：端点级优先级调度（借 linger model-scheduling）

每端点一个队列（本地端点通常单槽，更要排队）：

```
优先级：审批/人工交互 > 聊天/Router 应答（routine 按时到点优先于长任务）
        > 会话工作（直通 worker 跟进）> 任务/文档 > compaction > 后台（memory/wiki/embedding）
```

- 后台调用可被换出（yieldable、不记失败、稍后原 attempt 重排）；审批与人工交互永不打断——**交互延迟永不被 wiki 批量侵蚀**（M7 验收）。
- 自适应并发（简化版）：本地端点先探单槽，静默后台探针波逐步上探（linger 的 1.3x/1.8x 水位+限速回退+失败退避 5min→30min 直接抄参数）；远端端点用固定档位即可。
- 计量口径按"实际并发时段"计，长 prompt 不误判为端点繁忙（速度按每千新 prompt token 比较）。

### 12.3 结构性省 token

| 措施 | 来源 | 落点 |
| --- | --- | --- |
| 后台活（memory/wiki/embedding/摘要）一律 one-shot generate，不建常驻会话上下文 | linger background calls | wiki-gen/watchdog |
| 闲置会话触发 pi compaction（最低优先级、有新工即取消） | linger compaction 档 | kernel |
| **工具面瘦身：CLI 优于 MCP schema**——平台能力主要经 `mastrapi` CLI（分层 --help 按需学习、单一定义生成 help/--schema/权限清单），MCP 只留 submit/query/search 三个门面工具；省每轮注入的 schema token（linger teamhub 155 命令模式；GitButler 亦称 -80% tool calls） | linger CLI 层 | kernel/扩展 |
| 写操作带 operation id，重试返回已存结果（不重复副作用，也省重试 token） | teamhub retries | Effects |
| 事件先落库后发送、重连重放（= 我们的 Effects/Outbox，语义一致，互证） | linger event ledger | core |
| Worker 工作区只读分区：`memory/`、`wiki/` 挂载只读（防误写+防上下文污染） | linger workspace | repofs 挂载 |
| 缓存纪律：prompt 前缀稳定（tier 配置注入在尾部）、cache_hit 率进 Usage 页 | pi cache 语义 | kernel |
| 每任务成本价签 `v_cost_per_ticket`；目标：eval/router≈0、worker 单档降、wiki 走夜间本地窗口 | — | panel |
| Guardrail"先规则后 LLM 复核、低风险豁免"（与两级过滤同构，linger 再证一次） | linger Guardrail | Policy |

### 12.4 控制页面内的 AI：WebLLM + WebMCP（P2）

- **WebLLM（WebGPU）**：面板内置 1-3B 浏览器小模型，做纯只读页面级便利——"等我的"清单摘要、搜索本地重排、Ticket 初筛分类、自然语言→过滤器表达式。零服务器 token、零隐私外流；模型未下载/WebGPU 不可用时该功能整体隐藏，不降级到远端（保持"零成本"承诺纯净）。
- **WebMCP**：面板把自身工具（列 Ticket、查 ledger、触发重试）以 WebMCP 约定注册，供浏览器系 agent（magpie 浏览器会话、chrome-devtools 类）直接调用；浏览器支持未落地前用 postMessage 小桥自实现同一约定（[INFERENCE] WebMCP 规范仍在演进）。
- 边界：页面内模型**只读**；任何改域状态的动作仍走 Engine API——审计完整性不让步。

### 12.5 明确不采

PolyStrata/Strata 推理引擎（magpie+本地端点已覆盖）、TeamHub 式中心服务端（DSH 域模型已定）、LiveKit 语音栈（本期无语音需求）、"Another Me"多端房间模型（渠道层按 DSH Source 插件做）。

---

## 13. M0 验证结果（2026-12-07 实测；M3 Max/64G；magpie 0.1.5807 在跑）

| 验证 | 结果 | 证据 |
| --- | --- | --- |
| V-GB gitbutler headless | ✅ 过 | `curl gitbutler.com/install.sh` 装 but 0.23.5；无 TTY 新仓库：`but status` / `but commit -b feat-1|feat-2`（自动切 `gitbutler/workspace` 并建两个 stack）/ `but status --json` 全通。附加发现：but 输出内建"AGENT ACTION REQUIRED"引导 + `but skill install` 注入 SKILL.md（对工具面瘦身/§12.3 有利） |
| V-AGIT agit×pi | ✅ 好于预期 | `agit import --from` 报错回显 registered runtimes 含 **pi**（README/llms.txt 未宣传）；`agit import <pi-session-id> --from pi --link-only` 采纳成功；`agit status` 显示 runtime=pi 的本地采纳记录。完整版本（turn commit/push）需 hub 登录，link-only 离线可用 |
| quicksand macOS VM | ✅ 过 | AlpineSandbox boot **11.1s**（捆绑 QEMU，无 Docker、无 root）；`execute` exit code 正确；**9p 挂载 host↔guest 双向读写通过**；alpine 镜像无 python（生产镜像用 AgentSandbox：python3.12/uv/build-essential） |
| pi×OpenAI 兼容端点 | ✅ 过（双表面） | CLI：`pi -p --mode json` provider=magpie，3.1s 返回 PONG，事件含 usage（input 1441/output 28/reasoning 25），session JSONL 落盘 `agent-dir/sessions/<cwd-slug>/`；SDK：`ModelRuntime.create()+createAgentSession` in-process 1.8s "SDK-PONG" + usage。自定义端点经 `models.json`，`PI_CODING_AGENT_DIR` 可做项目级隔离（不污染 `~/.pi`） |
| 本地小模型吞吐 | ✅ 过 | Qwen2.5-1.5B q4_k_m（986MB，M3 Max，llama.cpp 1.1.1 单槽）：短请求 TTFT 203ms；**eval 形态（~480 in-token 分类）总耗时 145ms、TTFT 138ms、decode 290 tok/s**；4 并发 wall 606ms=串行排队（证实单槽行为）。pi 直连该端点端到端通过（"LOCAL-AGENT-OK"），`transport=local` 集成面闭环 |

### 13.1 设计影响

- R9 升 ✅：`but` headless 可用，GitButler 从"虚拟分支集成层候选"转为确定件；残余风险=同仓库多 but 进程并发（daemon 串行包裹）。
- R10 重排：**agit 前置为主轴**（原生捕获 pi 会话、`agit on` 目录级自动存、turn commit/branch/fork/share 语义即 §7 想要的），session-vault 降级为"不依赖 hub 的 git 镜像"可选项；`~/.agit/store` 本地在纸面审计前始终自持。
- §12.3 CLI 优先再添一证：but 的 skill 注入模式可作为 mastrapi CLI 的 agent-facing 形态参照。
- quicksand 11s boot 意味着 L1 可"按 Ticket 冷启动"而不必常驻 VM 池；VM 池退化为性能优化项。
- §12 tier 成本模型实锤：router/eval/aux 走本地 1.5B 后单次决策 ~0.15s、0 token 成本，"两级过滤的模型评估"这一最频繁环节直接归零；4 并发实测证实 §12.2 单槽探测+优先级队列是必须而非可选。
- M0 工件保留在 `.m0/`（pi-test 工程、bench、qs_test、模型文件），M1 直接复用。

---

## 14. M3a Router 对话层（2026-12-09 落地）

- **边界**：Router 只对话与分派，永不执行——工具面仅 `submit_task`/`task_status`，真实工作全部落到 Engine→pi worker。Mastra 只吃"对话路由"这一格，Workflow/网络/持久执行等编排能力暂不启用（Engine 已实现 DSH 四支柱，不做二次编排）。
- **模型回路**：Router 的模型 = `createOpenAICompatible(baseURL=自家网关/v1)` + alias `router`。对话自身消耗与 worker 消耗在同一台账同口径计量（`purpose=router`），"省 token"目标可全程对账。
- **版本事实**：`@mastra/core@1.87` peer 为 `ai@7`，网关同款大版本 → provider 实例直接传 `new Agent({ model })`，无适配层。内置 posthog 遥测默认开启，须经 `disable-telemetry.ts` 副作用模块（先于 `@mastra/core` 求值）关闭。
- **状态**：会话历史 `router_message(session_id,seq,role,content,ts)` 与域表同库同事务面——审计与未来 agent-git 归档是同一份数据；崩溃后历史天然存活（daemon 无状态于内存）。
- **入口**：`POST /v1/chat {session?,message,user?,channel?}`；CLI `mastrapi chat`；panel 聊天框。IM 渠道适配（M3b）即在此入口后挂协议转换器，Router 零改动。

---

## 15. M3b 渠道层（2026-12-10 落地）

- **形态（渠道即插件,2026-12-10 改判）**：`packages/channel` 的 ChannelManager 退化为纯总线——`register/ingest/notify` + `im_notify` 幂等占位,零内置适配器、零 channels.json。协议实现(console/feishu/qqbot)全在 `extensions/*.ts`,经 `api.channel({name,send})` 注册拿回 `ingest({target,user,text})`,生命周期(连接/重连/断开)归插件自己(daemon 退出走 `api.onStop` 逆序钩子)。裁定依据:渠道=协议转换器,与 deepwiki 同属"primitives 拼装"的 DSH 插件哲学;展示是渠道的事,内核只要有标准收发面。入站仍走本进程 `POST /v1/chat`——渠道与 Router 之间只有一根 HTTP 内环。
- **归属即字符串**：ticket.channel 采用 `"<adapter>:<target>"`(如 `feishu:oc_xxx`)。零 schema 改动,审计粒度直达会话级:用量台账、panel 表、notify 路由都从这一个字段派生。Router 会话 id 同值(`feishu:oc_xxx`),多轮记忆天然按聊天窗口隔离。
- **飞书选型**:WebSocket 长连接(`@larksuiteoapi/node-sdk` WSClient)——家庭/内网 daemon 无公网回调地址即可收事件;回复优先 `im.message.reply` 挂回原消息,无上下文时退化为 `im.message.create(chat_id)`。open_id→用户名映射表放渠道配置,审计用户名与 IM 账号解耦。
- **回推恰好一次**:`deliver_report` effect 触发 `notify()` → `im_notify(ticket_id PRIMARY KEY)` INSERT OR IGNORE 先占位再发送;发送失败删占位,后续事件可重试。崩溃重放 report 时占位仍在,不会重复轰炸 IM。
- **QQ 机器人**(首选渠道):官方 OpenAPI v2——token(`bots.qq.com/app/getAppAccessToken`,提前 5min 刷新、401 弃缓存重试)、网关 WS(Hello→心跳/Identify(intents=1<<25, shard [0,1])→READY;op7 重连/op9 Invalid Session 清 token 重鉴权;指数退避 1s→60s)、私聊 `c2c:<user_openid>`/群@ `group:<group_openid>`。出站 55min 窗口内挂 `msg_id`+递增 `msg_seq` 被动回复、长文 1800 字切块,超窗转主动端点。`token_url/api_base/ws_url` 全部可覆写→CI 用回环 mock(`tools/qqbot-mock-test.mjs`:手写 RFC6455 最小子集服务器)跑完整协议链,无需真实账号。
- **边界**:入站仅 text 消息、只认 sender_type=user、剥 @ 提及;富文本/图片留待扩展。extensions.json 缺失或全禁用 → daemon 无渠道运行(CI 即此路径)。`@larksuiteoapi/node-sdk` 挪为仓库根 devDep——extensions/ 下模块按 node 解析规则从根 node_modules 取运行时依赖,渠道插件本体零内核 import(仅 type-only)。

---

## 16. M3c extension 装载体系（2026-12-10 落地）

- **哲学**（同 DSH）:系统能力=可组合积木,cron/git/派单都是内核原语,插件自己拼装——`extensions/deepwiki.ts` 没有任何"deepwiki 内核",它就是 `api.every` + `git clone` + `api.submit` 的 60 行组合。
- **装载**:`<stateDir>/extensions.json` 注册表 → daemon 启动逐个 `import()`(运行时选择路径,静态导入不可能),default export `setup(api,config)`。加载失败只 log,不拖垮 daemon。
- **窄接口**:`ExtApi = { submit, every, channel, onStop, log, stateDir }`。插件拿不到引擎内部句柄——所有副作用都必须过 Engine 正门(台账/stage/审计天然全覆盖),这是"数字员工也要打卡"的强制点;`channel` 把渠道插件接到 ChannelManager 总线(结构类型 ExtChannelBus,ext 包不依赖 channel 包),`onStop` 注册 daemon 退出钩子(逆序执行)。
- **崩溃安全 cron**:`ext_cron(name PK, next_ts)` 每次触发后写下次时刻;重启读回,未到期不触发(不重复),逾期补跑一次。timer 超 24.8d 分链重挂。job 抛错记录后照常排下次,不热循环。
- **归属**:插件派单默认 `user=cron, channel=cron:<插件名>`——cron 消耗/任务在 panel 与 IM 渠道同一套归属体系里,无需特判。

## 17. agent-git 会话归档(archive 插件,2026-12-10)

- 插件形态验证:归档完全不做进内核——它就是 `every` + `node:sqlite`(readOnly) + `git` 的拼装,与内核唯一耦合是主库表结构(只读)。归档器崩溃/写坏对 daemon 零影响。
- 布局:`archive/{tickets/<id>.json(含 stage_history),router/<session>.jsonl,events/day-*.jsonl,usage/day-*.jsonl,sessions/<tkt>/*.jsonl}`;pi 会话树原样入档,git 历史=可回放审计历史,`git log` 天然形成不可自欺的时间线。
- 游标:`archive-cursor.json{event_rowid,usage_rowid,ts}` 单调推进;ticket 按 updated_ts 重写快照(改一次提一次 diff),对话按 (session,seq) 幂等合并,会话树按文件大小变化复制。

## 18. M3e 沙箱执行层(quicksand,2026-12-10)

- **形态**:L0=宿主直跑(现状,可信任务);L1=quicksand VM(不可信任务)。`ticket.env_tier` 已有字段变路由键,supervisor 一处分支。
- **协议零复刻**:pi `RpcClient` 固定 `spawn("node",[cliPath,...args])`——把 `cliPath` 指向 `sandbox-launcher.mjs` 透明 stdio 包装器,launcher 再 spawn python 驱动,JSONL RPC 直进 VM 内 `rpc-entry`。宿主侧 onEvent/promptAndWait/set_model 全部原样可用,崩溃续跑(`--session`)同样穿过。
- **VM 姿势**:`NetworkPolicy.deny_all()`(默认)+ `Forward(Guest(3470),Host(3470))`——worker 唯一网络出口是自家 ModelGW(计量的唯一收口保持成立);工单目录 9p 挂 `/work`,session/`.agentdir`/产物都在其中,宿主侧 resume 与 agent-git 归档零改动。guest agentdir 由同一生成器写 `10.0.2.101` baseUrl 变体。
- **镜像即依赖锁定**:node:23-slim + `npm i -g pi@<与宿主同版本>` + git → quicksand `save`(如 `mastrapi-worker-v3`);运行期 VM 永不装包,升级=重建 save。
- **生命周期**:driver SIGTERM→cancel→`finally sandbox.stop()`,launcher 转发信号;daemon shutdown 经 RpcClient.stop 杀 launcher,链路无孤儿(实测 pgrep qemu 空)。
- **上游坑**:`NetworkPolicy.public()` 在 macOS(quick-sandbox 0.17.0/net 0.1.0)下被自家 fake-IP 拦(`blocked private/reserved IP`)——建像期临时用 `Egress.allow(domains, cidrs=["198.18.0.0/15","PUBLIC"])` 绕过;运行期 deny_all 不受影响。
- **边界**:L1 无 pi RPC 之外的入站;VM 内存/CPU 配额来自 config;9p IO 略慢于本地(virtio 级,可接受);`sessions` 归档对 VM 产物同样有效(文件本就落宿主)。

---

## 19. M4 wiki 检索链（2026-12-10 落地）

- **动机**：deepwiki 插件只会"生成"，产物没人查就是死档案。M4 补"查找"半边：`哪个项目做过 X` 这类问题应当**零 token 成本**回答，而不是动辄派 worker 重读仓库。
- **索引（core/WikiIndex）**：`wiki_meta(repo,path PK,title,size,mtime)` + FTS5 `wiki_doc(tokenize='trigram')`。三元组分词让**中文子串**可 MATCH；1-2 字短词自动切 LIKE 打分退路（title×3+body 封顶，语料百级文件代价可忽略）。增量按 mtime+size、**每次查询前 stat 扫描**——插件写完文件立刻可搜，无需 cron 也无需通知，索引即查即得。
- **知识面**：一切经 `<stateDir>/wiki/` 目录约定——deepwiki 是第一个生产者，任何插件/人往里丢 .md 都自动进索引。目录=接口。
- **三面消费**：HTTP `GET /v1/wiki/search|tree|page`（page 做仓库根收敛防 `../` 穿越）；CLI `mastrapi wiki <q> [--repo]` / `--page repo/path.md`；**Router 工具 `wiki_search`**——INSTRUCTIONS 明令"托管项目问题走 wiki_search，wiki 能答就不许 submit_task"。实测问"哪个项目做过登录限流"：模型先英文 AND 查空→自动换中文短词重试→命中 demo 并主动排除关键词撞车的 quicksand，`tickets=[]`。
- **面板 Wiki Tab**：搜索框+命中列表（FTS `[]` 高亮）+点击阅读原页面；启动即显示已收录仓库与页数。
- **取舍**：bm25 短文档占优（quicksand 一句"与登录限流无关"也会命中——正确行为，相关性≠重要性，交给 Router 判读）；search 索引常驻主库（同进程写、CLI 走 HTTP 只读，无多写者竞态）；MCP 门面工具（M6）届时直接复用 engine.wiki。

---

## 20. MCP 门面（2026-12-10 落地）

- **形态**：`packages/mcp/src/main.ts` = stdio MCP 服务器（`@modelcontextprotocol/sdk`+zod4，Node 原生跑 .ts 零构建）。纯翻译层：工具全部转发 daemon HTTP——不 import 内核，daemon 挂了报 isError 而非崩客户端。
- **瘦面裁定**（§12.3）：最初恰好三个门面工具 `submit_task`/`task_status`/`wiki_search`，平台其余能力一律走 `mastrapi` CLI（分层 --help 按需学习，不占每轮 schema token）。§32.1 改为**受控扩展 + 登记清单**：现已加 `usage_query`（只读，chat scope 只见本人），加件须同步 §32.1 表。
- **归属**：默认 `user=mcp, channel=mcp`，args 可逐次覆盖（审计上 MCP 来客与 IM/CLI 同一套归属体系，无需特判）；`sandbox:true`→`envTier=l1`。
- **验收**：`tools/mcp-smoke-test.mjs` 回环 mock daemon + 真 spawn，走完整 JSON-RPC（initialize→tools/list→三工具 call：中文查询透传、默认归属、sandbox 映射、透传覆盖）。CI 常跑。
- **接入**：`docs/mcp.example.json` 片段，magpie Library→MCP 直配。

---

## 21. R9 落地：repofs + GitButler 集成面（2026-12-10）

- **裁定兑现**（§6）：物理并发=worktree,逻辑归属=分支,集成面双通道。`ticket.repo`(ALTER 迁移)→ supervisor 一处分支:绑仓工单 cwd=`worktrees/<repo>/<ticket>`,分支 `mastrapi/<ticket>`;成功收口 `add -A -- . :(exclude)session :(exclude).agentdir`(运行时目录永不入库,info/exclude 对 linked worktree 跨版本不可靠,改 pathspec 硬排除);失败路径**故意留脏**供续跑/人检查。
- **仓库拓扑**:`repo add` 全量 clone 至 `repos/<name>`(兼 but 工作区,仓库级身份 `mastrapi@mastrapi.local` 入 local config——but merge 的 merge commit 吃这份);`repos.json` 注册表。worktree 重入=复用(macOS tmpdir 软链让 porcelain 路径比对失配,改 `rev-parse --is-inside-work-tree` 探本体+prune 重试)。
- **git-only stack**(CI/默认):`mastrapi/stack-<repo>` 按序 `merge --no-ff`;冲突→`merge --abort` 该条,栈停在最后成功点,如实报 `conflict`;`--push` 才动 origin。
- **but 桥**(实测 0.23.5):`but apply <branch>`→`but merge <branch> --yes` 逐条 land 主干并推 origin——人逐条放行语义,失败即停不回滚(已推不可逆,输出里给出 revert 指引)。`but merge` 语法注意:目标是 base 分支,无 `--to`。
- **验收**:`tools/repofs-test.mjs`(临时 origin 回环:add/收口/重入/exclude/stack/push/冲突停留/未注册报错,CI 常跑);but 桥本地实测双工单 `origin/main` 含两 feat。
- **边界**:worktree GC 未做(工单量小,`git worktree prune` 手动);stack 冲突自动解决(ours/theirs 策略)不做——集成是人/Router 的决策点;PR 流程走 `but pr new`/`gh`,mastrapi 只把分支摆好。

---

## 22. R5 部分落地:CF runner(Code Mode,2026-12-10)

- **形态**(CF 官方 Code Mode,2026-12 稳定 API):主 Worker=loader,导出 `Runner extends WorkerEntrypoint` capability 类(`fetchAllowed`/`store`,props 携 taskId/capHosts,沙箱永不可见);每任务 `env.LOADER.load({env:{CAPS:stub}, globalOutbound:null, limits:{cpuMs:5000}})` 起一次性 Dynamic Worker,模型代码=模块内 `class Code extends WorkerEntrypoint` 的 run 体。无字符串 eval:workerd 编译模块(主 Worker eval 被禁,`new Function` 路线已毙)。
- **能力面=RPC 回调**:沙箱 `caps.fetchAllowed/store` 每次调用回到 loader 执行——host 清单、UA 补丁(GitHub 拒 workerd 默认 UA)、R2 前缀写、尺寸上限全在主机侧;制品 `tasks/<id>/<name>`,HTTP GET 回读。D1 `task` 行:running→done/failed,logs/result JSON。
- **API**:POST /tasks(同步执行返回全量)/GET /tasks/:id(含 artifacts 清单)/GET …/artifacts/:name/GET /health;Bearer 定长比较。CLI `mastrapi cf health|submit|status|get`。
- **坑**:①模块只许导出 class/Handler 命名入口(导出 const 直接启动失败);②R2 `list()` 新 runtime 返回 `objects[].key`(旧 `keys[].name` 废);③wrangler dev 沙箱错误页是 HTML,客户端按 JSON 解析会怪——测试以 CLI 子命令断言。
- **验收**:`tools/cf-runner-test.mjs`(wrangler dev + CLI 真进程,7 断言,CI 常跑;api.github.com/zen 实测可达)。
- **未做**:异步队列(DO 排队,免费额度下同步够用,优先级最低)、R2→沙箱输入面。~~pi-in-VM~~ **已实现**——§18 的 L1 VM 内跑的就是完整 pi agent(rpc-entry),与 CF runner(纯代码算力)互补。消费面已按 §23 裁定插件化:`extensions/cfworker.ts`。

---

## 23. ext v2：声明式拓展面 + worker 型算力（2026-12-10 落地）

- **裁定（用户）**：Cloudflare runner 不进内核路由层——它就是一种沙箱/算力能力，与 L1 平级，**降为 worker 型插件**。内核里 CF 专属代码清零（`mastrapi cf` 子命令保留为纯调试面，直连 runner URL，不经 daemon）；机器消费路径唯一：`extensions/cfworker.ts` 经 `api.exec` 注册 provider → Router `remote_exec` 工具。
- **permissions（硬闸）**：entry 上 `permissions: [...]` 白名单；闸住 `submit/cron/channel/exec` 四个面，越权调用直接抛 `permission "x" not declared`（setup 期抛出=该插件装载失败）。**缺省=v1 三件套**（submit/cron/channel），存量 extensions.json 零改动可跑；`exec` 属新面必须显式声明。`log/stateDir/onStop/deps` 不闸。
- **requires + provides（DI）**：entry `requires: [name]` 决定拓扑装载序；插件可导出 `provides()`，宿主在装载成功后存入服务表，依赖方经 `api.deps.<name>` 取用。失败语义按子树收敛：缺依赖/依赖成环/自身抛错→仅该 entry 及其下游失败，其余照常装载（daemon 不因插件炸）。
- **execProvider**：`ExecRegistry`（内核侧只有这本账——register/get/list，无名 get=首个注册者作默认）。Router 侧 `createRouterTools(...,execs)` 仅在注册表非空时挂出 `remote_exec` 工具（INSTRUCTIONS 同步追加"便宜计算走 remote_exec 不派 worker"一条）；结果统一映射 `{output(JSON string)|logs|error}`，服务端差异（CF 的 `{id,status,logs,result}`）封死在插件里。
- **cfworker 插件**：`GET /health`、`POST /tasks {code,args}` bearer=RUNNER_TOKEN；装载时探活打日志，运行期失败映射为 `{ok:false,error}`（不抛）。token 是插件 config，不进 gw 计量——runner 本身零模型调用。
- **验收**（`tools/ext-v2-test.mjs`，CI 常跑）：拓扑倒序装载+注入 `dep:pong`、缺依赖/成环失败子树、空 permissions 下 submit/cron 双拒而 log 可用、声明放行、stub provider→remote_exec 直调结果/审计/未知 provider 报错、真 cfworker×stub runner（worker.ts 契约）health/run/401/权限拒绝四态。

---

## 24. webapp 默认渠道 + ext http 面（2026-12-11 落地）

- **裁定**：控制页自己就是第一个"默认渠道"，且必须走标准渠道面（api.channel + ChannelManager），不开私有后门——入站 `POST /v1/ext/webapp/inbound {session,text}` → `ingest`（归属 `webuser`×`web:<tab>`，工单渠道 `web:<tab>`）；出站对话回复与 `im_notify` 任务报告同走 `send()` → 该 session 的 SSE(`GET /v1/ext/webapp/events?session=`)。页面按 tab 生成 sessionStorage id，报告恰好一次语义与 IM 完全一致。
- **api.http（v2 新面，权限 `http`）**：插件把 GET/POST 处理器挂到 `/v1/ext/<插件名>/<path>`——webhook 型渠道（Telegram callback、未来的第三方回推）都吃这一口；SSE 处理器写完头即返回 true，长连接归插件自己管（keepalive + req close 清理 + onStop 收尾）。
- **面板降级路径**：EventSource hello 未到/inbound 非 202 → 自动回落 `/v1/chat` 直连（example 注册表全禁用时面板对话仍可用，CI smoke 形态即如此）。
- **上游坑（已修+固化）**：admin 路由链 `panelRouter || extHttp.handle || adminRouter`——链中混入 async 段后裸 `||` 会拿 Promise 恒真短路掉后段（实测 `/v1/chat`、`/v1/wiki/*` 全变 404，页面回显 `[object Object]`）；必须逐段 await。CI smoke 的 `POST /v1/chat {} → 400` 探针即该回归的哨兵。ChannelManager 的 error 回显同时加固（对象错误 stringify，不再回显 `[object Object]`）。
- **验收**（`tools/webapp-channel-test.mjs`，CI 常跑）：真插件×真 ChannelManager×真 HTTP——SSE hello/inbound→回复帧归属断言、notify 报告帧+恰好一次、入站三类 400、未声明 http 权限装载失败路由不存在；浏览器实测面板 `web> 喵喵` 字符串帧。

## 25. L1 常驻并发压测 + Router wiki 盘点注入（2026-12-11）

- **L1 压测（本机实测，两波）**：第一波 3 个 `--sandbox` 工单并发 → **14s 全部 ready**（峰值 `pgrep qemu`=3，收工归 0）；第二波 **4 并发打满 slot** → 单工单 open→ready **5.2s**（VM 并行冷启动互不拖慢），单工单 `in=6798 out=291 cache=5888 cost=0.001`——VM 复用让边际成本几乎只剩任务本体。每 VM 均真 Alpine virt 内核(6.18.67 aarch64),`bench<N>.md` 经 9p 直落宿主工单目录,台账归属 `load@bench`（usage 聚合行 `load×bench×worker×l×gateway` 正确）——"按工单冷启动 VM"策略在 slot 饱和下无需 VM 池,内存峰值 ~N×1.5G。§18 的 VM 池退化判断成立。
- **Router wiki 盘点注入（待办"摘要注入"兑现）**：`wiki.tree()` 的目录盘点(仓库×页数)动态拼进 Router INSTRUCTIONS——"目前收录了哪些项目"这类问题**零 token 直答、零工具调用**(实测 toolCalls=[]),顺带砍掉盘点型 `wiki_search`。目录空则整行不注入,Router 语义不变。

## 26. deepwiki sha 门（架构审核第一轮修复，2026-12-11）
- **漏洞**：deepwiki 每周期无条件派单——仓库无变化也全量重读生成 wiki，稳定仓库白烧 token（违背 R11 自身原则）。
- **修复**：pull 前后 `rev-parse HEAD` 比对，未动且 `overview.md` 存在 → 跳过派单（日志留痕）；wiki 产物缺失照派兜底（防产物被误删后静默失守）。验收 `tools/deepwiki-gate-test.mjs`（真 git file:// 远端四态，CI 常跑）。

## 27. 审核队列 B–E+G 落地（2026-12-11 第二轮）

- **B 鉴权面**：`MASTRAPI_TOKEN`（未设=完全关闭，存量零变化）。`makeAuthGate` 挂在 createGwServer 最外层——**模型端点同闸**（网关裸奔=白嫖烧钱），仅 `/admin/health` 与**面板零数据 HTML**（`/panel*`，token 弹层的宿主）豁免；一切数据 API/SSE 均在闸内（否则弹层永不开）。Bearer 头（CLI/MCP/程序）或 `POST /v1/auth` 换 httpOnly SameSite=Strict cookie（面板与 SSE：EventSource 不能带 header，cookie 是唯一同形通路）。页面 bootstrap `/v1/auth/check`+401 弹层输 token。MCP 门面透传 `MASTRAPI_TOKEN`。验收 `tools/auth-test.mjs`（闸关放行/闸开全拦/Bearer/cookie/模型端点/health 与面板 HTML 豁免，CI）+ 活体（隔离实例 curl 六连+浏览器弹层）。注意：**归因(user×channel)是责任，鉴权(token)是访问**，两层正交。
- **C Router 会话折叠**：`foldHistory`——最近 12 条逐字，更早折成一条确定性纪要（角色+前 60 字，总长 1400 保近舍远），零模型调用；窗口 30→60 而 prompt 规模有硬上界。验收 `tools/router-fold-test.mjs`（纯函数边界+假 gw 全链断言 system 居首/纪要在二/老消息无原文）。
- **D Router eval 集**：`tools/router-eval-test.mjs`——假 gw 按脚本回答，4 场景断言决策形态：派单（tool_call→真落单→回执轮）、模糊输入（零工具澄清）、remote_exec（provider 收到 code/args、不产生工单）、盘点直答（system 含目录注入、零工具）。改 INSTRUCTIONS 不再是盲飞。
- **E 长跑治理**：`engine.gcWorkerSessions(days)` 启动时清终态(ready/failed/ended)超期 `workers/<id>/session`（会话已由 archive 入仓，产物保留；`MASTRAPI_GC_DAYS` 默认 30，0=关）；Supervisor L1 **内存预检**（宿主 free < floor(`MASTRAPI_MEM_FLOOR_MB`=2048) → BusyError 排队，语义同 slot 满，绝不 OOM 起 VM）。验收 `tools/gc-mem-test.mjs`。
- **G CF 异步任务**：runner `POST /tasks?async=1` →202 `{id,status:running}`，执行续在 `ctx.waitUntil`（状态本持久于 D1）；cfworker 插件 `mode:"async"` 轮询 `GET /tasks/:id`（D1 串列映射回 output/logs；预算 `poll_timeout_s`∧`timeoutMs+30s`）。长任务不再吊 HTTP 连接。stub runner 双态进 ext-v2 验收。**未做**：R2→沙箱输入面（无消费者，继续挂账）。

## 28. M8 主动性：Trigger 两级过滤 + Watchdog（2026-12-12 落地）

DSH 语义的最后一块移植：**没人交代时它也在干活，且 ignore 一条不花大模型钱**。

- **trigger_queue（Engine 域表）**：外部事件唯一入口。`api.trigger`（ext 原语，permission `trigger`，观察者型插件标准入口）/ `POST /v1/trigger` / CLI `mastrapi trigger`。key 去重两义：同 key 尚在 pending → 吞；`sameSince` 之后已处置 → 吞（=watchdog"同一进展点只报一次"）。瞬时失败 `next_ts` 退避回 pending，**事件不丢**。
- **两级过滤（Triage，packages/router）**：规则层（source/kind 精确 + 文本正则，首条命中即裁）→ 廉价模型层（`filter_alias` 走自家网关，`purpose=filter` 入 ledger，max_tokens=6 YES/NO）→ Router 复核（session `triggers`）。**规则 ignore = 零模型调用**（测试硬断言 captured==0）。无 filter_alias 时退化为规则层+Router 复核，永远可用。配置 `<stateDir>/triage.json`（见 docs/triage.example.json），默认开。
- **Watchdog**：同轮巡检 `stalledAssignments`——running 工单以 **session JSONL mtime 为进展证据**（agent 每轮写会话树，停更=可疑），阈值 `stall_minutes`（默认 20）。事件 kind=watchdog **免过滤直审**（卡死告警不允许被过滤器吞），Router 拿 task_status 判断诊断/等待/问人。
- 面板新增 Trigger 事件流表：处置/判决者/省账统计（"ignore N 次零 Router token"），主动性第一次可见可审计。
- **未做（明示）**：观察源插件（群聊监控、CI webhook→trigger 胶水）按需拼装；预算执法/per-user 凭证属 M9 不在本轮。验收 `tools/trigger-test.mjs`（7 场景，CI 常跑）。

## 29. M9 自控：具名凭证 + 预算执法（2026-12-12 落地）

多人开放的两块前置地基：**归因从申报值变验证值**、**花钱从有账到能拦**。

- **principals.json（stateDir）**：`{ "<token>": {user, scope?, hard_cny?, soft_cny?} }`。key 即令牌;与 `MASTRAPI_TOKEN` 共存（legacy 共享票=user local/admin/**不覆盖自报归因**,存量零变化）。每请求现读=改票不重启。
- **已验证归因**：具名票过闸后 `Principal` 挂 request;模型端点归因、chat/submit 的 user、webapp 入站归属全部**以票面为准**，自报 header 作废。审计上第一次可以说"这条账就是这个人的"。
- **scope 卡访问面**：panel(1)<chat(2)<admin(3)，路径分面板类/其余;只读访客票碰模型端点=403,一分钱都烧不出。
- **hard 预算（执法）**：网关转发**前**预检 `dayCost(user) >= hard_cny` → 429（OpenAI 错误形态,不进 ledger=零模型流量）。预检语义=达顶后拒下一笔,进行中的一笔不可撤销,最多越顶一笔——明确写死,不装"实时熔断"。
- **soft 预算（报警）**：ledger 是全部模型成本唯一收口,挂账后查软线;`budget.soft` 域事件**每人每天恰一条**（domain_events 自身即去重状态,零新表）,面板水位同步。
- **面板**：预算水位条（红=越 hard、黄=越 soft、绿=安全,soft 刻度线内嵌）。
- **未做（明示）**：跨进程持久 soft 状态重启后当日可重发一条（可接受）;ModelQueue 优先级/抢占（交互优先于后台）仍是挂账;票的生成/吊销 CLI 助手未做（直接编辑文件）。验收 `tools/quota-test.mjs`（5 组,CI 常跑）。

## 30. M10 面板二期：审计导出 + 阶段瀑布 + 成本趋势（2026-12-12 落地）

审计需求的最原始形态就是"一票拿得走、看得懂、可复核"。

- **auditBundle（core）**：一票全记录=票行+派遣+stage_history+该票全部 ledger+域事件（subject 收口：`ticket:<id>`∪其全部 `assignment:<id>`∪来源 `trigger:<id>`——无关事件按构造不混入，不是过滤掉的）。
- **导出面 `/panel/audit?ticket=&format=json|jsonl`**：json=整包存档（pretty, attachment 下载名）;jsonl=一行一记录（export 头+ticket/assignment/stage/ledger/event 五类 kind）喂 grep/jq。GET-only、panel rank（与面板可见面对齐：能看到面板=能导该票）。
- **阶段瀑布**：票详情 stage_history 相邻 ts 差=阶段驻留，横条按 max 归一;阶段着色 working 绿/failed 红/终态蓝。
- **成本趋势**：ledger 按 user×本地日 GROUP BY（7 日窗，与水位同一日界语义），面板格图底色深浅=当日占比。
- **验收 `tools/audit-test.mjs`**（CI）：bundle 收口（含"budget.soft 不混入"负向）、trend 窗口右界、400/404 面、jsonl 种类齐、state 带 trend+detail。
- **未做（明示）**：跨票批量导出（zip）、archive 的 acl（03 号设计单泄漏面覆盖）、audit 包的签名/防篡改（本地信任域内不需要）。

## 31. 总纲：系统骨架、能力矩阵、不可自改清单、测试分层（设计单 01，2026-12-12）

### 31.1 骨架四句话（定死）

1. **trigger 源 → 队列**：六类入口（对话渠道 / cron / watchdog / webhook `/v1/trigger` / 插件 `api.trigger` / CLI）全部落 `trigger_queue`，两级过滤只决定"进不进 Router"，不决定"消不消失"——ignore 也留痕计数。
2. **ticket = 唯一执行单元**：Router 派发的一切工作（含子委派 assignment）都以 ticket 存在；无 ticket 的模型调用只允许发生在 Router/过滤/摘要这类"决策与省账"用途（purpose 区分）。
3. **执行档不是执行体**：L0 本机 pi / L1 VM / L2 CF 是"算力在哪跑"的三档，异构执行体（同事的 agent、远端 runtime、人）归设计单 02 的 ExecRegistry+拉取面扩列，骨架不改。
4. **Policy 与上下文过滤只作用于人这一侧**：鉴权/scope/预算/ACL 约束的是"谁能看什么、谁能发起什么"；执行体侧只有沙箱能力边界（permissions 目录/网络），没有"看得懂就绕过"的软约束。执行体对策略文件是**无权限**，不是"被劝告"。

### 31.2 能力矩阵（六场景 × primitive）

| 场景 | trigger入队 | 票执行 | 身份归因 | 计量预算 | 知识检索 | 审计导出 | 副作用 | 人在回路 | 重放回归 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 排障（P0） | ✅ §28 | ✅ core | ✅ §29 | ✅ §3/§29 | ◐ 无外部源/ACL（05） | ✅ §30 | ✅ §27E | ✗ 反问/中断（06） | ✗（08） |
| 需求分析 | ✅ | ✅ | ✅ | ✅ | ◐ 同 | ✅ | ✅ | ◐ Router 文字澄清已有，结构化候选缺（06） | ✗ |
| 开发助手 | ✅ | ✅ L0-L2 | ✅ | ✅ | ◐ ripgrep 可用、符号索引未判（07） | ✅ | ✅ repofs/§21 | ✗ 四档审批（07） | ✗ |
| 知识问答 | ✅ | ✅ | ✅ | ✅ | ✅ FTS（◐ 外部源 05） | ✅ | ✅ | ✅ 直答即回 | n/a |
| 巡检主动运维 | ✅ §28 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ◐ 单向通知已有（budget.soft 同款），回执缺（02） | ✗ |
| 自我进化 | ✅ 可入队 | ✅ | ✅ | ✅ | ✅ | ✅ 重放原料 | ✅ | ✗ diff 审批（08） | ✗（08） |

判定依据全部指向落地段；◐ 集中在两簇：**输入侧**（外部源+ACL，单 05/03）与**中断/验证侧**（waiting_human、重放，单 02/06/07/08）。执行与计量骨架无格缺——与"机制面已齐、缺场景拼装"的路线判断一致。

### 31.3 不可自改清单（九类）

| 类 | 边界 | 违规后果 | 硬拦方式 |
| --- | --- | --- | --- |
| 策略 | Policy 判定式、`permissions`、`triage.json` 及其装载/判定代码 | 自我豁免审查与过滤，省账与主动性设计失效 | CI path filter + worker 目录黑名单 |
| 守卫 | admission 排队、SLOTS、超时、stall 巡检、租约回收代码 | 失控并发/僵尸任务无人管 | 同上 |
| 审计 | `domain_events` 写路径、`auditBundle`、stage_history 追加 | 记录可被抹=审计不存在 | 同上；审计面只加不改（append-only） |
| 台账 | `recordLedger` 唯一收口、`usage_ledger` 表结构 | 归因/预算数字失真，对账失去基准 | 同上 |
| 鉴权 | `makeAuthGate`、principals 解析、scope 判定 | 越权直达全表面 | 同上 |
| Effects | 表结构与 runner 语义（幂等键/重试） | 副作用重复或丢失 | 同上 |
| 迁移脚本 | schema 版本化与迁移文件 | 数据面不可逆损坏 | 同上 + 迁移只允许人跑 |
| CI 配置 | `.github/workflows/**` | 删哨兵=无监管 | 同上 |
| 本清单 | §31.3 本节 + CI allowlist 数据文件 | 清单自身被放宽 | allowlist 含本文件路径 |

执行机制（现状→终态）：现阶段 self-evolution 候选 commit 必须带 bot author 标记，CI 对九类路径做 allowlist 校验（命中→fail，阻塞合并=**L1 级**）；终态由 02 的 ExecRegistry 能力硬闸接管（任务未声明能力按最小集 fail-closed）。禁忌写成文本不算防线，路径断言才算（单 08 §4 的三层次原则在此落定）。

### 31.4 测试五分层落位

- **L1 契约（CI 阻塞）**：新增判定式（停止条件、口径换算、租约状态机、ACL 求交）必须抽纯函数并在既有测试脚本内断言；typecheck 是底线。
- **L2 集成（CI 阻塞）**：现 16 组真链测试即 L2 全集；新场景链以"再加一组真链脚本"为合入标准。
- **L3 真实模型回归（不阻塞，看趋势）**：建集前提=面板有 ≥2 周真实票。选例：从 ticket 按 purpose×stage 终态分层抽 20–30 条，人写 pass 判据（引用证据行号/预算上限/是否正确反问）；`router-eval-test` 同型脚本跑真 gw，周节奏出通过率与单例成本曲线。
- **L4 场景人验**：每场景链一份 checklist，结果记在该设计单 issue（人跑，非脚本）。
- **L5 哨兵**：smoke.yml 守"还活着"；域事件哨兵（budget.soft、watchdog 停滞、迟到 report 被拒）在面板事件流出红行——不阻塞、但没人看会响。

§9 需求表据此加一行：R12 骨架宪法 §31 ✅；其余行不变。

## 32. 执行体接入：统一工具面、注册表、拉取租约、两本账（设计单 02，2026-12-12）

### 32.1 统一工具面（四种实现一个签名）

```
ToolCall { tool, args, idempotency_key, ticket?, principal }
       → { outcome: done | error | interrupted | waiting_human,
           data?, error?, usage?, artifacts? }
```

| kind | 实现 | 幂等 | 中断语义 |
| --- | --- | --- | --- |
| atomic | 宿主函数（CLI 提升件） | idempotency_key 由 Effects 去重 | 已提交副作用不可撤回，只能补偿 |
| agent | pi session（票） | ticket 即幂等单元 | abort 会话，树保留可 fork |
| workflow | Mastra workflow steps | step 级 key | step 边界停，checkpoint 可续 |
| human | 通知+回执 | 回执一次有效 | 不可中断，只可过期（默认 72h→升级 owner） |

MCP 工具面从「恰好三个冻结」改为**受控扩展 + 登记清单**（清单落 `packages/mcp/src/main.ts` 的 `registerTool` 注册表，加件须同步本表与 `tools/mcp-smoke-test.mjs` 的 tools/list 断言）：
- 已有：`submit_task`、`task_status`、`wiki_search`
- 提升：`usage_query`（只读，scope=chat；替代 CLI 面给人用）
- 保持私有：`repo_add` / `repo_integrate`（写面副作用，CLI/admin only）；Router 内部件

### 32.2 ExecRegistry（名册不是调度器）

`executors.json`：`{ id, kind: local|vm|cf|remote|human, caps: [...], owner, health_last_seen, max_parallel, cost_basis }`。能力词表封闭：`fs.read / fs.write / exec / net / git / model.remote / model.local / human`。

硬闸 = 三重交集：任务声明 caps（**未声明按最小集，fail-closed**）⊆ provider.caps，且 provider healthy（last_seen < 2×心跳窗），且 owner 允许（permissions）。任一不满足 → 不派发，票转 `waiting_exec`（新 stage，见 32.5），watchdog 出 `exec.unavailable` 事件——不静默丢弃、不降级放行。

### 32.3 拉取面协议（中心永不主动连执行体）

| 端点 | 语义 | 失败表达 |
| --- | --- | --- |
| `GET /v1/exec/poll?caps=` | 返回可领任务摘要（无 assignment 或租约已过期） | 空数组=正常，无副作用 |
| `POST /v1/exec/claim` | 单行 CAS（`BEGIN IMMEDIATE`）：抢到发 `{lease_id, expires_at}` | **409「已被占用」**（唯一成功者语义，CI 用例锁死） |
| `POST /v1/exec/heartbeat` | `{lease_id}` 续期 +15min | 410=租约已回收，领有者必须弃做 |
| `POST /v1/exec/report` | 回写 outcome/usage | **409=迟到**：lease_id ≠ 现行租约 → 丢弃并出 `exec.late_report` 域事件（已重新派发的票被旧结果覆盖=事故，必须留痕） |

租约状态机：`issued →(heartbeat)* → expired|consumed`；回收归 watchdog：过期 → 任务 requeued、`attempt++`；attempt>3 → failed + 通知 owner。回收与 claim 在同一事务族（IMMEDIATE）内互斥。

### 32.4 两本账

`usage_ledger` 加 `basis` 列：`settled`（经网关实测，现状全部）| `reported_external`（report 携带的自报 usage，归因照票面、真实性标 external）。`unreported` 不落行——票终态 done 且无账行即查询期派生。

呈现铁律：**任何汇总按 basis 分列，unreported 单独计数，永不并 0**。执法：hard/soft 预算只认 `settled`（可验证的钱）；仅 reported 的执行体，面板水位条加"外报估算"后缀，不做硬拦。

### 32.5 waiting_human / waiting_exec

stage 序列扩为 `open → queued → working → waiting_exec | waiting_human → ready | failed`。human executor 的通知走责任人现渠道 `send()`，回执=IM 回复或面板按钮 → 即 `report`。超时 72h 升级 owner（域事件 `human.timeout`）。06 排障链的反问、07 审批档全部挂这两个状态，不再各造中断机制。

### 32.6 活体演示：外跑任务全链（2026-12-12 落地）

两层验收：`tools/exec-test.mjs` 是 engine 级状态机（CAS/心跳/回收/attempt/两本账），`tools/exec-live-test.mjs` 是**活体**——真 daemon（临时 `MASTRAPI_HOME` + 随机端口）+ 真 CLI + 真外部执行体进程，全程走 HTTP `/v1/exec/*`。

三步演示（可照抄）：

```bash
# 1) 派对外跑单：不预建 assignment、不启本机 pi worker
node packages/cli/src/main.ts submit "整理 CSV 并出图" --exec external --caps model.remote,net --user demo
# 2) 外部执行体上来领活（零依赖演示脚本 = §32.3 四条协议的最小实现）
node tools/external-agent-demo.mjs --caps model.remote,net --work-ms 1200 --verify-late-report
# 3) 读回：stage ready · external/caps/attempts · ledger 按 basis 分列
node packages/cli/src/main.ts show tkt_xxx
```

`external-agent-demo.mjs` 只做四件事：poll（`caps` 不够=空数组，正常）→ claim（409=被抢/能力不足）→ heartbeat（410=租约已回收，弃做）→ report（409=迟到，中心留 `exec.late_report`）。`--cmd '命令'` 让活真的在外部机器上跑（stdout 进 report），缺省模拟计算；`--verify-late-report` 收口后再回写一次自检 409。

活体断言（CI 常跑）：caps 双 fail-closed（HTTP 面）、claim 唯一、心跳续租、过期回收→`queued`+`attempt=1`、心跳 410、迟到 409+域事件、`/panel/state` 与 `/panel/audit` 读到 `external:<executor>` 派遣与 `reported_external` 账行、`/v1/usage` 汇总含 `basis`。端到端约 5s（不含 daemon 启动）。呈现面同步收口：`show`/`usage`/面板详情/面板汇总全部按 basis 分列，外报成本标明"外报估算"，不与 settled 混算（§32.4 铁律）。

## 33. 身份与权限：OAuth2、统一身份表、渠道身份转换、检索期隔离（设计单 03，2026-12-12）

### 33.1 认证（只做认证不做授权）

- 接公司 IdP：authorization_code + PKCE，本平台**纯资源服务器**；不自建授权服务器（结论：否）。
- `MASTRAPI_TOKEN`（机器票，principals）与 OAuth session（人票）并存，各服务一类主体；人的请求一律走 session，机器走票。票面 user 与 OAuth `sub` 映射到同一 person（见下）。

### 33.2 统一身份表（identity ↔ person 多对一）

```sql
person(id, display, role)                      -- 委托人；owner 特权一人
identity(provider, external_id, person_id,     -- provider: oauth|feishu|github|qq|panel
         claimed_at, revoked_at)               -- (provider,external_id) 唯一
```

认领：未映射 identity 首次出现 → 降权（见 33.5）+ 面板生成一次性 code → 本人在 IM/面板输入 → 绑定 + `identity.claim` 域事件。解绑=置 `revoked_at`（不删行）+ `identity.revoke` 事件。M9 `principals.json` 的 user 字段改为 person.id（存量票零变化，映射表兜底）。

### 33.3 凭据分级

系统级（长期，keystore 文件 0600，供 cron/插件/长任务；票 principal 仍记发起人）与用户级（OAuth 短期 token，仅在线授权动作——如以本人身份评论 issue）严格分表存储；长任务禁止携带用户级 token（防 401 半途而废）。

### 33.4 渠道契约扩展（插件无状态翻译）

`api.channel = { name, send, resolveSender?(ev)→{provider, external_id}, resolveTarget?(ref)→{kind:'dm'|'group', id}, capabilities:['dm'|'group'|'media'] }`——`name`/`send` 缺失装载即失败（现状不变）。插件只做翻译，**映射关系全部归中心 identity 表**。webapp/qqbot 补 resolveSender（qqbot 的 user_openid → `qq` provider）。

### 33.5 授权单点 + 隔离

- 鉴权分散（票/OAuth session/IM 翻译），**授权收敛 `Policy.decide(principal, action, resource)` 一处**；三个入口只产出 principal。
- skill/MCP：白名单为主（`permissions.allow`），黑名单仅紧急止损（临时 deny + 到期时间）。
- 检索期隔离：`wiki_pages` 加 `acl`（JSON：person ids 或 `"public"`），检索 SQL 里 `WHERE acl='public' OR acl contains principal.person`——一份索引不做 per-person 复制；跨源=**ACL 求交**（源 ACL ∩ person 权限）。记忆按 person namespace 分文件（例外，天然分区）。
- **输出侧隔离**：票加 `visibility: owner|public`（默认 owner）。群聊（resolveTarget.kind=group）发起的票：完整报告只回发起人私聊+面板；群内仅发一句状态摘要，除非显式 public。
- 未映射 identity：panel 不可见、wiki 只见 public、可 submit 但票标 `principal=unclaimed:<identity>`（降权而非放行）。

### 33.6 泄漏面清单（逐条配负向用例）

| 出口 | 对策 | 负向用例（L2） |
| --- | --- | --- |
| archive 导出 | 按 person 过滤会话树 | B 导出包内无 A 的会话 |
| `/panel/state`、`/panel/audit` | panel scope 全量；chat scope 只见本人票 | chat 票拉 audit → 403/只见本人 |
| MCP `wiki_search` | acl 谓词进检索 SQL | A 私有页不出现在 B 结果 |
| Router 上下文注入 | 只注入 principal 本人票与本人记忆 namespace | A 的票标题不进 B 的 Router prompt |
| L3 回归集快照 | 脱敏后才允许进 git（含输出脱敏） | 快照 grep 无 principal 明文 |
| 趋势/水位聚合 | 跨 user 聚合=panel scope only | chat scope 拉 trend → 403 |
| IM send | 输出侧隔离规则（33.5） | 群聊票产物不出现在群消息 |

## 34. 外部对接：magpie 资源分发边界、issue 双向同步（设计单 04，2026-12-12）

### 34.1 magpie 插件三件事与职责分界

magpie 下发只管「**有哪些资源**」：① 写 provider 配置（gw.json alias 段）② 落 skills ③ 合并 MCP 配置（**合并非覆盖**：按 name 键 upsert，未知条目保留）。mastrapi 管「**谁能用**」（permissions/policy，不进 magpie 配置面）。

**skills 目录归属（裁定）**：mastrapi 独占写入；自进化改文件用**写新文件+rename**（硬链接必断，不做原地写）——因此 magpie 侧不得硬链接引用可变 skills，改经 MCP 查询或只读快照目录（下发时 copy，mastrapi 改写后由插件重新下发）。真相源=mastrapi 仓（ADR-05 私有 registry），magpie 永远是从属副本。

### 34.2 模型出口拓扑（两档=两份配置）

个人档 `mastrapi → magpie → 各家`，企业档 `mastrapi → 公司 AI Gateway → 各家`。差异只在 gw.json alias 的 base/headers，**代码零判断**；magpie 不做公共资源托管（单机网关定位不变）。

### 34.3 对账与缓存风险

- 对账对象=公司网关积分（结算层），ledger 为事实层：日 cron 出 diff 报表（per user×day），|diff|<阈值(默认 2%) 忽略只留痕，超阈出 `recon.diff` 域事件。裁定 A 语义不变（ledger 是审计基准）。
- **缓存风险验证（一次性专项）**：同一带缓存 provider 双路（直连 vs 经网关）各发同前缀请求 ≥5 次，比对 `cache_read` 列——命中率跌零即网关改写请求体（注入 system/字段归一化），要求上游透传或换出口。`cache_read` 已在 ledger，脚本即可判。

### 34.4 issue 双向同步（真相源=外部，mastrapi 是消费者+回写者）

字段映射（GitHub 例）：`issue.number↔ticket.mirror_id`、`title↔brief`、`labels↔tags`、`assignee↔principal`、`closed↔ready/failed`。

防回声三层：① 入队 origin 标记——webhook 处理时若 `sender == 本系统 bot 账号` 直接 ignore（计 trigger ignore 数）；② origin 字段落 `trigger_events.origin='mirror:<source>:<msg_id>'` + **24h 去重窗**（trigger_queue key=`mirror:<repo>#<number>`，同 key 窗内不重复派生）；③ 回写统一带 bot 签名。

冲突优先级（固定表）：内部 `working/waiting_*` > 外部改状态（外部改记 `mirror.conflict` 事件，人裁）；内部 `ready/failed` 时外部 reopen → 重开新票不复活旧票；字段类（标题/标签）外部恒赢（本系统只读镜像）。同事项双来源（人+mirror）：**不归并 ticket**，票间 `link` 关联——执行单元唯一性优先于视图美观。回写失败重试**复用 Effects**：dedup key=`mirror:<repo>#<number>:<field>:<value_hash>`，天然幂等不重复生效。

## 35. 场景链一：数据源（设计单 05，2026-12-12）

- **接入路径硬规则**：有现成 MCP server 的源一律 mastrapi 作 MCP client 接入；无可用 server 才写 adapter（进 extensions）。索引与执行解耦：adapter 只产页，不碰检索。
- **索引策略**：`wiki_pages` 加 `source` 列（与 §33.5 `acl` 同批迁移），外部源落同一 FTS 索引——`wiki/` 目录即接口口径不变。元数据+摘要进索引，正文按需经源 MCP 拉。**摘要由廉价模型生成，purpose=`index.summary`**（基础设施账，不计入发起人个人水位，单独列示）。
- **统一工具面**：`knowledge_search(query, source?)`（现 `wiki_search` 平滑改名，结果带 `source`+`acl` 标注）。融合排序=源内 bm25 → **RRF 倒数排名融合**跨源，防单源刷屏（每源 cap 5）。
- **ACL 映射表**：飞书可见范围（dept/user id 列表）→ acl person ids（identity 表翻译）；Notion 分享页 → `public` 或 space 成员列表；日志/DB 源 → acl=模板属主组（见下窄接口）。未映射到的主体一律不可见（fail-closed）。
- **增量同步**：`sync_cursors(source, cursor, last_run)`；新增/修改按 `updated_at` 游标 upsert；**删除与权限收回靠周期全量 id 集对账**（拉 id 列表便宜，diff 后删索引行），权限变更在摘要刷新时重验。摘要成本异常（单源日耗超阈）出 `index.cost_alert` 事件停同步。
- **日志与数据库窄接口**：`query_templates.json`（宿主侧文件，模型不可见其外）：`{id, params(枚举约束), max_rows(硬顶 200), mask_rules(字段级脱敏)}`；**脱敏在宿主执行层实施（查询后、进模型前）**，模型永远拿不到未脱敏行；不给自由 SQL。
- **新增一个源操作清单**：① 定 MCP server/adapter → ② 配 source+ACL 映射 → ③ 摘要模型与 purpose 预算 → ④ 游标与对账周期 → ⑤ 负向用例（B 查不到 A 私有页）→ ⑥ L4 人验检索质量。

## 36. 场景链二：排障回路（设计单 06，P0）

**workflow 不是三工具串联**；`analyze_logs/search_code/query_db` 只是证据来源。

- **状态机**：`intake → hypothesize → gather → assess → (gather | conclude | escalate)`，跑在 ticket.working 内的 workflow steps；反问挂 `waiting_human`（§32.5），人侧「要不要继续」由 Router 在回执处决定；事后「方法对不对」归 08 复盘（输入=本报告对象+auditBundle）。
- **证据链 schema**（report_json，结构化非文字）：

```json
{ "symptoms": [{"text": "...", "evidence": ["log:app.log:1204-1207"]}],
  "findings": [{"claim": "...", "status": "confirmed",
                "evidence": [{"type":"log|code|query","ref":"file:line|tpl:<id>","quote":"..."}]}],
  "pending_hypotheses": [{"claim":"...", "missing":"需要 X 证据"}],
  "excluded": 3, "retained": 1, "assumed": false }
```

无证据的 claim 只能进 `pending_hypotheses`（L2 用例锁死：进 findings 必须 evidence 非空且 ref 可解析）。
- **四条停止条件**：判定者是**宿主纯函数** `decide_next(state, budget)`，模型只供候选与证据。① `symptoms.every(s => s.evidence.length)`；② `retained==1 && excluded 均挂证据`；③ `calls > max_calls || tokens > max_tokens`（硬执法，票级上限——M9 只有 user×日，本单加 ticket 级）→ 强制 conclude；④ `confidence = 加权(covered症状, 排他完成度) < 0.6` → escalate（转 waiting_human，附现有 best）。
- **反问机制**：≤2 次；必须给 2–4 个候选选项+标注默认假设；超限基于默认假设继续并 `assumed: true`（报告可见）。
- **落库**：`ticket.report_json` + 产物链接进 archive；面板票详情渲染 findings/pending 分区；auditBundle 原样含 report_json（导出即可复核）。
- 验收：L1 `decide_next` 纯函数全分支；L2 无证据→pending；L3 挂排障回归集（建集条件同 §31.4）；L4 真实线上报错人工走一遍。

## 37. 场景链三：开发助手（设计单 07，2026-12-12）

- **破坏性四档**（挂 Policy.decide 的 action 分级）：

| 档 | 例 | 审批形态 |
| --- | --- | --- |
| R0 只读 | 检索、读配置 | 直接执行 |
| R1 产出不落地 | 写码（worktree）、发 PR 分支 | 免审批；产物在 `mastrapi/` 分支，人看 diff 合并 |
| R2 外部副作用可回滚 | 触发 CI、提审批单、push 分支 | **先斩后奏**：执行+即时通知（域事件+IM），通知含撤回入口 |
| R3 不可逆 | 合并主干、发布、改生产配置 | **dry-run 强制**：出清单 → `waiting_human` 人确认 → 执行 |

- **dry-run 清单字段**：`{action, target, expected_diff, rollback_cmd, blast_radius}`；展示位=面板票详情+IM 卡片；确认后执行与清单逐项绑定（执行时再报 `dryrun.match|drift` 事件，drift 即停）。
- **代码检索裁定**：不引入向量库；ripgrep+结构约定（AGENTS.md/目录约定）起步。**符号索引建不建=数据驱动**：排障/开发票实测单票检索调用 >8 次成为常态时才建（ctags 级），触发条件写死在此。
- **互审不可绕过**：`review_policy.json` `{write_aliases:[...], review_aliases:[...不相交]}`；review 票入场时 Policy 校验「assignment 的 provider_id 与 model_alias 均不同于写票」——字段缺失=fail-closed 拒绝，不是放行。技术上评审人与写者同路径必 403。
- **窄接口清单**（宿主侧参数校验，越界 400+事件）：`create_approval(template_id∈枚举, fields=模板白名单)`、`ci_trigger(project∈枚举, ref 模式匹配)`；参数校验全在宿主，模型只见模板。
- **上线跟踪边界**：跟踪=观察源（cron/watchdog 查指标→trigger），归 trigger 侧；开发助手链只负责**注册观察**（`post_release_watch{metric, window, threshold}`），链本身不常驻。

## 38. 场景链四：自我进化（设计单 08，2026-12-12）

核心不是生成能力，是**验证与回滚能力**。

- **不可自改清单=§31.3 九类**（策略/守卫/审计/台账/鉴权 + Effects 结构/迁移脚本/CI 配置/清单自身），逐类含理由与违规后果，改动一律人 PR。
- **候选产生**：只在「同类第 N 次」（trigger_queue 同 key 窗内命中 N=5）时问一次；事后复盘只产统计不提问（防打扰）。候选=`evolve.candidate` 事件进面板。
- **重放验证**：历史票输入（brief+环境 git sha）在 **L1 VM 沙箱**跑 旧/新 各一遍；对照器纯函数：`better = 新成功 ∧ (成本<旧90% ∨ 时长<旧80%) ∧ 无新增副作用`。对照组=同类窗内**全量分层**（禁挑好样本）；样本 <5 不做重放下结论。
- **三层次不混**：事实→记忆（person namespace）；流程→skill 文件；**禁忌→Policy/checklist 断言**——禁忌写文本无效（模型可违反），断言在宿主执行位才成立（§31.3 硬拦机制的具体化）。
- **审批与回滚**：面板候选详情=diff + 回放对照表（成功/成本/时长三列并排）+ 一键接受 → 生成**单条 commit**（一候选一 commit，禁止批量），合并主干恒人工；revert 粒度=该 commit。
- **为何自修改反要最严档**：自我修改污染的是**决策者**，一次中毒影响其后全部任务——生成与执行隔离在 L1 VM、回归全量跑、人工合并三道闸缺一不可。
- **膨胀与失效**：skill 命中计数（ledger purpose=`skill:<name>`）；90 天零命中自动归档（移 `skills/_archive/`+事件）；active skills ≤50、pending 候选 ≤20；Router 注入只给 top-k 命中条目标题，永不全量灌。
- 验收：L1 对照器纯函数；L2 候选走 trigger 全链；L3 历史票重放「更好」比率+误判率（无此数据=盲飞，与其它 L3 同基线）；专项=模拟自改：隔离分支→全量回归→人工合并→单条 revert 可回滚，九类文件被改时 CI allowlist 硬拦。

### 32.7 ExecRegistry 名册 + waiting_exec（M11b，2026-12-12 落地）

§32.2 的名册从纸面进文件：`<stateDir>/executors.json`（热读，缺失/坏=闸门关闭维持 M11a 行为）。

- **覆盖判定在提交时**：名册存在且无任何 enabled 执行体 `caps ⊇ 任务声明` → 票即转 `waiting_exec` + `exec.unavailable`（watchdog 不必等超时——"没有可派对象"当场可知）。
- **解锁在 poll 时**：任何能力足够的 poll（含未登记 ad-hoc 执行体）把 `waiting_exec` 拉回 `queued` + `exec.resumed`——名册是名册不是白名单，与「中心不主动连通执行体」的 pull 模型一致。
- **claim 三道新闸**（全部 409 fail-closed）：`disabled`（enabled:false）/ `busy`（active 租约数 ≥ max_parallel）/ 原 caps·taken·stage 不变；claim/poll 写 `exec_health`（last_seen，健康降级窗留待运营数据定）。
- 验收并入 `tools/exec-test.mjs` §7（waiting_exec 进/出、unavailable/resumed 事件各恰一条、busy、disabled、健康落行）；样例 `executors.example.json`。

## 39. M12 排障链 P0：宿主裁决、证据链铁律、票级硬顶、人回合（2026-12-12 落地）

设计单 06 的实现收口。**判定者不是模型**是本节的全部要义。

- **`decideNext` 纯函数**（`packages/core/src/triage.ts`）：四停止条件按优先级 预算≥顶 → 收口完成 → 置信<阈值转人 → 继续。`confidence = 0.6×症状覆盖 + 0.4×排他完成`（确定性加权，非自评）。经 `mastrapi triage decide` 暴露给 worker——**calls/tokens 一律取台账权威值**，模型自报不参与判定。
- **票级硬顶**：`submit --max-calls/--max-tokens` → 网关转发前预检（chat.ts，与 M9 人级预算同一位置），达顶拒下一笔 429。`ticketUsage` 按票聚合（settled+外报都算，花掉的钱就是钱）。
- **证据链铁律在写库处执行**：`reportJsonSet` → `sanitizeReport` 机械降级——evidence 必须 `type+ref` 齐备才进 findings，否则挪进 `pending_hypotheses` 并出 `triage.demoted` 事件。排障票报告非 JSON → `triage.report_unstructured` 留痕，不硬凑。
- **人回合 `askHuman/replyHuman`**：反问**必须给候选**（空候选装载即拒，对应设计单「不做开放式追问」）；回执必须 ∈ 候选；`deadline`（默认 72h）超时按默认选项继续并标 `assumed`（tick 周期回收，`human.timeout` 事件）。堆栈存 `ticket.human`（多轮反问的完整问答史，审计可查）。面板票详情渲染问答+候选按钮（cookie 鉴权直接回执）。
- **worker 契约**：`workerPrompt(kind=triage)` 注入四段契约（回路+decide 命令/报告 JSON schema/降级规则/反问命令），运行形态仍是单 pi 会话——**workflow 语义在宿主契约与执法，不在编排层**。
- **命名债（挂账）**：router 包既有 `Triage` 类=trigger 两级过滤（M8 命名），与本单排障撞词——待改名 `TriggerFilter`，本单产物统一用 `triage.ts/decideNext/排障` 语境。
- 验收 `tools/triage-test.mjs`（CI）：L1 全分支+单调性、L2 网关 429（含拒因文案）、降级留痕恰一条、反问三拒一发（候选外/空候选/合法）、超时 assumed、CLI 台账权威计数。
