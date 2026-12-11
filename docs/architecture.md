# 总体架构图

> 与代码同步于 `main`。实线 = 数据/调用主链，虚线 = 模型流量汇聚。所有组件均为已实现并有验收测试的模块（差距项见[能力与差距](/capabilities)）。

<svg viewBox="0 0 1120 728" xmlns="http://www.w3.org/2000/svg" font-family="system-ui,sans-serif">
  <style>
    .box { fill: var(--vp-c-default-soft, #f0f0f5); stroke: var(--vp-c-border, #c2c2c7); stroke-width: 1.2; rx: 8; }
    .hl  { fill: var(--vp-c-brand-soft, #e8f0fe); stroke: var(--vp-c-brand-1, #3451b2); stroke-width: 1.4; rx: 8; }
    .gw  { fill: var(--vp-c-warning-soft, #fff7e0); stroke: var(--vp-c-warning-1, #b28d1b); stroke-width: 1.4; rx: 8; }
    .t   { font-size: 13.5px; font-weight: 600; fill: var(--vp-c-text-1, #16161d); }
    .s   { font-size: 11px; fill: var(--vp-c-text-2, #5d5d69); }
    .a   { stroke: var(--vp-c-text-1, #16161d); stroke-width: 1.4; fill: none; marker-end: url(#arr); }
    .ad  { stroke: var(--vp-c-brand-1, #3451b2); stroke-width: 1.2; fill: none; stroke-dasharray: 5 4; marker-end: url(#arrb); }
    .lbl { font-size: 11px; fill: var(--vp-c-text-2, #5d5d69); font-style: italic; }
  </style>
  <defs>
    <marker id="arr" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="currentColor" opacity="0.8"/></marker>
    <marker id="arrb" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="#3451b2"/></marker>
  </defs>

  <!-- 访问面 -->
  <text x="40" y="26" class="t">① 访问面（渠道皆插件；事件面归内核）</text>
  <rect x="40"  y="38" width="196" height="54" class="box"/><text x="52"  y="60" class="t">面板 webapp 渠道</text><text x="52"  y="78" class="s">内置 · SSE 双向 · /panel</text>
  <rect x="250" y="38" width="196" height="54" class="box"/><text x="262" y="60" class="t">QQ 官方机器人</text><text x="262" y="78" class="s">插件 · 主动推送恰好一次</text>
  <rect x="460" y="38" width="196" height="54" class="box"/><text x="472" y="60" class="t">飞书插件</text><text x="472" y="78" class="s">已写 · 待验收</text>
  <rect x="670" y="38" width="196" height="54" class="box"/><text x="682" y="60" class="t">任意 webhook 渠道</text><text x="682" y="78" class="s">api.http 入站面自建</text>
  <rect x="880" y="38" width="196" height="54" class="hl"/><text x="892" y="60" class="t">MCP 门面</text><text x="892" y="78" class="s">magpie 反向接入 · Bearer 透传</text>

  <path class="a" d="M138,92 V108 H538"/><path class="a" d="M348,92 V108 H538"/><path class="a" d="M558,92 V108"/><path class="a" d="M768,92 V108 H538"/>
  <rect x="140" y="108" width="796" height="34" class="box"/>
  <text x="400" y="130" class="t">标准渠道面：inbound() / send() / 事件流 —— 基础事件归内核，展示归渠道</text>

  <!-- Router / Engine / Worker -->
  <path class="a" d="M538,142 V168 H210 V182"/>
  <text x="40" y="180" class="t">② 决策与执行内核</text>
  <rect x="40" y="190" width="340" height="128" class="hl"/>
  <text x="54" y="212" class="t">Router（pi 常驻会话）</text>
  <text x="54" y="232" class="s">· 会话折叠：最近 12 条逐字 + 确定性纪要，零模型成本</text>
  <text x="54" y="248" class="s">· 决策工具：submit_task / remote_exec / wiki_search / ask_user</text>
  <text x="54" y="264" class="s">· wiki 盘点注入 →「有哪些项目」零 token 直答</text>
  <text x="54" y="280" class="s">· eval 集：假 gw 脚本化 4 场景守决策形态（CI）</text>
  <text x="54" y="302" class="s">packages/router ｜ M8：Trigger 两级过滤 + Watchdog 巡检</text>

  <rect x="408" y="190" width="300" height="128" class="hl"/>
  <text x="422" y="212" class="t">Engine（sqlite 域表状态机）</text>
  <text x="422" y="232" class="s">· ticket/assignment/effect 幂等效果</text>
  <text x="422" y="248" class="s">· slot 并发（默认 4）+ BusyError 排队</text>
  <text x="422" y="264" class="s">· 崩溃恢复重放恰好一次 · 长任务超时</text>
  <text x="422" y="280" class="s">· GC：终态超期回收（留产物）</text>
  <text x="422" y="302" class="s">packages/core + packages/kernel</text>
  <path class="a" d="M380,254 H408"/>
  <text x="382" y="246" class="lbl">submit</text>

  <rect x="736" y="190" width="340" height="128" class="hl"/>
  <text x="750" y="212" class="t">Worker 三档算力（按工单冷启动）</text>
  <rect x="750" y="222" width="312" height="24" class="box"/><text x="758" y="239" class="s">L0 本机 worktree —— 轻任务直接改</text>
  <rect x="750" y="252" width="312" height="24" class="box"/><text x="758" y="269" class="s">L1 qemu VM：pi-in-VM · 9p 落产物 · 内存预检</text>
  <rect x="750" y="282" width="312" height="24" class="box"/><text x="758" y="299" class="s">L2 Cloudflare Worker（Code Mode）sync/async</text>
  <path class="a" d="M708,254 H736"/>
  <text x="706" y="246" class="lbl">dispatch</text>

  <!-- ModelGW + ledger -->
  <text x="40" y="350" class="t">③ 模型流量单点（省 token 与审计的根）</text>
  <rect x="40" y="360" width="668" height="84" class="gw"/>
  <text x="54" y="382" class="t">ModelGW —— OpenAI 兼容网关（同 server 承载全部 HTTP 面）</text>
  <text x="54" y="402" class="s">· alias→provider，class 模型分类 · MASTRAPI_TOKEN 一闸盖住所有路由（模型端点同闸）</text>
  <text x="54" y="420" class="s">· principals.json 具名票=已验证归因 + scope + hard 预算预检 429（M9）　· purpose 标注：router / worker / filter…</text>
  <text x="54" y="436" class="s">· 不经网关的调用 = 计量盲区（须收口）　packages/modelgw + cf/runner</text>
  <rect x="736" y="360" width="340" height="84" class="gw"/>
  <text x="750" y="382" class="t">ledger 台账（自建，不依赖 magpie）</text>
  <text x="750" y="402" class="s">token·成本·耗时 按 user×channel×purpose×class×transport</text>
  <text x="750" y="420" class="s">stage 级耗时 · 工单成本小票 · 面板用量汇总直读</text>
  <path class="ad" d="M210,318 V346 H374 V360"/>
  <path class="ad" d="M906,318 V346 H560 V360"/>
  <text x="216" y="342" class="lbl">全部模型流量</text>
  <path class="a" d="M708,402 H736"/>

  <!-- Extension host -->
  <text x="40" y="476" class="t">④ Extension Host v2（DSH 同构：deepwiki 即 primitives 拼装）</text>
  <rect x="40" y="486" width="1040" height="88" class="box"/>
  <text x="54" y="508" class="s" font-weight="600">原语：submit · trigger（过滤队列入队）· cron（持久排期）· channel · http（插件自有路由/webhook）· exec provider · state · log　｜　权限显式声明 + 依赖拓扑加载 + 周期隔离</text>
  <rect x="54"  y="522" width="130" height="36" class="box"/><text x="66"  y="544" class="s">qqbot</text>
  <rect x="196" y="522" width="130" height="36" class="box"/><text x="208" y="544" class="s">feishu</text>
  <rect x="338" y="522" width="130" height="36" class="box"/><text x="350" y="544" class="s">webapp 渠道</text>
  <rect x="480" y="522" width="130" height="36" class="box"/><text x="492" y="544" class="s">deepwiki（cron×git×生成）</text>
  <rect x="622" y="522" width="130" height="36" class="box"/><text x="634" y="544" class="s">archive（agent-git）</text>
  <rect x="764" y="522" width="130" height="36" class="box"/><text x="776" y="544" class="s">cfworker（L2 provider）</text>
  <rect x="906" y="522" width="150" height="36" class="box"/><text x="918" y="544" class="s">console · 自定义…</text> 

  <!-- 自动化资产 -->
  <text x="40" y="606" class="t">⑤ 自动化资产层（全部由 ②③④ 原语拼出）</text>
  <rect x="40" y="616" width="500" height="64" class="box"/>
  <text x="54" y="638" class="s" font-weight="600">托管仓库 → cron git 更新 → deepwiki 生成（sha 门：无新 commit 不烧 token）</text>
  <text x="54" y="656" class="s">→ FTS 三元组/vec 检索 → Router wiki_search/盘点 ——「哪个项目做过 X」直答</text>
  <rect x="560" y="616" width="256" height="64" class="box"/>
  <text x="574" y="638" class="s" font-weight="600">会话版本管理（agent-git）</text>
  <text x="574" y="656" class="s">工单会话树增量导出 → git commit 归档仓（可推 remote）</text>
  <rect x="836" y="616" width="244" height="64" class="box"/>
  <text x="850" y="638" class="s" font-weight="600">多 agent git 协调</text>
  <text x="850" y="656" class="s">repofs 虚拟分支（GitButler 同构）· 已测</text>
  <path class="a" d="M290,616 V592 H210 V574"/>
  <text x="296" y="598" class="lbl">检索/盘点回流 Router</text>

  <text x="40" y="712" class="lbl">鉴权：MASTRAPI_TOKEN 覆盖图中除 health 与零数据面板 HTML 外的一切；治理：GC 回收、L1 内存底线排队、slot 上限。</text>
</svg>

## 组件 ↔ 代码对照

| 图中组件 | 代码位置 | 验收 |
| --- | --- | --- |
| 标准渠道面 + webapp 渠道 | `packages/channel`、`extensions/webapp.ts` | `webapp-channel-test.mjs` |
| QQ / 飞书插件 | `extensions/qqbot.ts`、`extensions/feishu.ts` | qqbot：`qqbot-mock-test.mjs`；飞书：待补 |
| Router（折叠/eval/盘点） | `packages/router` | `router-fold-test.mjs`、`router-eval-test.mjs` |
| Engine 状态机/恢复/GC | `packages/core`、`packages/kernel` | 核心环测试、`gc-mem-test.mjs` |
| L0/L1/L2 三档算力 | `packages/kernel`（qemu+9p）、`cf/runner`、`extensions/cfworker.ts` | `cf-runner-test.mjs`、L1 压测（DESIGN §25） |
| ModelGW + ledger | `packages/modelgw` | `auth-test.mjs` + 核心环断言 |
| Extension Host v2 | `packages/ext` | `ext-v2-test.mjs`（含权限闸/依赖环/异步 exec） |
| deepwiki 链 | `extensions/deepwiki.ts` + `packages/kernel` wiki 检索 | `deepwiki-gate-test.mjs` |
| agent-git 归档 | `extensions/archive.ts` | `ext-v2-test.mjs` 装载面 |
| repofs 虚拟分支 | `packages/repofs` | `repofs-test.mjs` |
| MCP 门面 | `packages/mcp` | `mcp-smoke-test.mjs` |
| 面板 | `packages/webview` | 浏览器实测（任务/用量/wiki/SSE/token 弹层） |
