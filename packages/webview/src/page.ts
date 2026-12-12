/** Self-contained dark control page: stats header, ticket flow table, live SSE event tail. No external assets. */
export const PANEL_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>mastrapi 控制台</title>
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; background: #10141a; color: #d7dee8; font: 14px/1.55 ui-monospace, "SF Mono", Menlo, monospace; }
header { display: flex; align-items: baseline; gap: 18px; padding: 14px 20px; border-bottom: 1px solid #232b36; }
header h1 { font-size: 16px; margin: 0; color: #8ab4ff; }
#stats { display: flex; flex-wrap: wrap; gap: 14px; font-size: 12px; color: #8b98a9; }
#stats b { color: #d7dee8; font-weight: 600; }
main { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 16px; padding: 16px 20px; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #1c232d; vertical-align: top; }
th { color: #6d7a8b; font-weight: 500; font-size: 12px; }
tr.trow:hover { background: #161c25; cursor: pointer; }
.chip { display: inline-block; padding: 0 8px; border-radius: 9px; font-size: 12px; border: 1px solid; }
.st-open, .st-queued { color: #c9a86a; border-color: #4a3f2a; }
.st-working { color: #6ab7ff; border-color: #24466b; }
.st-waiting_exec, .st-waiting_human { color: #d2a8ff; border-color: #453560; }
.st-ready { color: #6fd39a; border-color: #235238; }
.st-failed { color: #ff7b72; border-color: #5c2b2b; }
.st-ended { color: #8b98a9; border-color: #333c48; }
.dim { color: #6d7a8b; }
.steps { font-size: 12px; color: #8b98a9; }
.steps span { margin-right: 8px; white-space: nowrap; }
.num { text-align: right; }
aside { border-left: 1px solid #232b36; padding-left: 14px; }
aside h2, section h2 { font-size: 13px; color: #8ab4ff; margin: 0 0 8px; font-weight: 500; }
#events { height: calc(100vh - 430px); min-height: 160px; overflow-y: auto; font-size: 12px; }
#chatlog { max-height: 200px; overflow-y: auto; font-size: 12px; margin-bottom: 8px; }
#chatlog div { padding: 3px 6px; margin: 3px 0; border-radius: 6px; word-break: break-all; white-space: pre-wrap; }
#chatlog .u { background: #1a2433; }
#chatlog .a { background: #151b24; border: 1px solid #232b36; }
#chatlog .e { color: #ff7b72; }
#chatform { display: flex; gap: 6px; }
#chatin { flex: 1; min-width: 0; background: #151b24; border: 1px solid #232b36; color: #d7dee8; border-radius: 6px; padding: 6px 8px; font: inherit; font-size: 12px; }
#chatform button { background: #16222f; color: #8ab4ff; border: 1px solid #24466b; border-radius: 6px; padding: 6px 10px; font: inherit; font-size: 12px; cursor: pointer; }
#events div { padding: 2px 0; border-bottom: 1px solid #161c22; word-break: break-all; }
#events .t { color: #4f5b6a; }
#events .k { color: #8ab4ff; }
#detail { margin-top: 12px; white-space: normal; background: #151b24; border: 1px solid #232b36; border-radius: 6px; padding: 10px; font-size: 12px; display: none; }
#detail .wf { display: flex; align-items: center; gap: 6px; margin: 2px 0; }
#detail .wf .bar { height: 10px; border-radius: 3px; min-width: 2px; }
#detail pre { white-space: pre-wrap; margin: 8px 0 0; background: #10151c; border: 1px solid #1c232d; border-radius: 6px; padding: 8px; }
#trend td { font-size: 12px; }
#wform { display: flex; gap: 6px; }
#wform input { flex: 1; min-width: 0; background: #151b24; border: 1px solid #232b36; color: #d7dee8; border-radius: 6px; padding: 6px 8px; font: inherit; font-size: 12px; }
#wform button { background: #16222f; color: #8ab4ff; border: 1px solid #24466b; border-radius: 6px; padding: 6px 10px; font: inherit; font-size: 12px; cursor: pointer; }
#whits { margin: 8px 0; }
.whit { padding: 5px 8px; border-bottom: 1px solid #1c232d; cursor: pointer; font-size: 12px; }
.whit:hover { background: #161c25; }
#wpage { white-space: pre-wrap; background: #151b24; border: 1px solid #232b36; border-radius: 6px; padding: 10px; font-size: 12px; display: none; max-height: 480px; overflow-y: auto; margin-top: 8px; }
#usage td { font-size: 12px; }
a { color: #8ab4ff; }
</style>
</head>
<body>
<header>
  <h1>mastrapi 控制台</h1>
  <div id="stats">载入中…</div>
</header>
<main>
  <section>
    <h2>任务流转</h2>
    <table id="tickets"><thead><tr>
      <th>ticket</th><th>stage</th><th>别名</th><th>用户@渠道</th><th>标题</th><th>逐段耗时</th><th class="num">in/out</th>
    </tr></thead><tbody></tbody></table>
    <div id="detail"></div>
    <h2 style="margin-top:18px">用量汇总（user × channel × purpose × class × transport × basis）</h2>
    <table id="usage"><thead><tr>
      <th>user</th><th>channel</th><th>purpose</th><th>class</th><th>transport</th><th>basis</th><th class="num">calls</th><th class="num">in</th><th class="num">out</th><th class="num">cost</th>
    </tr></thead><tbody></tbody></table>
    <h2 style="margin-top:18px">用量预算水位 <span class="dim">(principals.json 具名票 · hard 达顶网关拒单 429)</span></h2>
    <table id="budgets"><thead><tr>
      <th>user</th><th>今日已用</th><th>水位</th><th>软线</th><th>硬顶</th>
    </tr></thead><tbody></tbody></table>
    <h2 style="margin-top:18px">近 7 日成本趋势 <span class="dim">(ledger 按 user×本地日 · 格底色深浅=当日成本)</span></h2>
    <table id="trend"><thead><tr id="trendhead"></tr></thead><tbody></tbody></table>
    <h2 style="margin-top:18px">Trigger 事件流 <span class="dim">(主动事件 · 规则/模型两级过滤 · watchdog 巡检)</span></h2>
    <div id="tstats" class="dim"></div>
    <table id="triggers"><thead><tr>
      <th>ts</th><th>source/kind</th><th>处置</th><th>判决者</th><th>说明</th>
    </tr></thead><tbody></tbody></table>
    <h2 style="margin-top:18px">项目 Wiki 检索 <span class="dim">(deepwiki 产物 · FTS 三元组,中文可查)</span></h2>
    <form id="wform"><input id="wq" placeholder="哪个项目做过什么 / 模块职责 / 架构关键词" autocomplete="off"><button type="submit">搜索</button></form>
    <div id="whits"></div>
    <pre id="wpage"></pre>
  </section>
  <aside>
    <h2>对话 Router</h2>
    <div id="chatlog"></div>
    <form id="chatform"><input id="chatin" placeholder="如:帮我写个带测试的 LRU / 最近任务怎么样" autocomplete="off"><button type="submit">发送</button></form>
    <h2 style="margin-top:14px">事件流 <span id="live" class="dim">(SSE)</span></h2>
    <div id="events"></div>
  </aside>
</main>
<script>
var $ = function (id) { return document.getElementById(id); };
// 静态 Bearer 面:服务端设了 MASTRAPI_TOKEN 时,任何 401 弹层收 token,POST /v1/auth 换 cookie 后刷新
function showAuth() {
  if (document.getElementById("authbox")) return;
  var d = document.createElement("div");
  d.id = "authbox";
  d.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;z-index:999";
  d.innerHTML = '<div style="background:#161b22;color:#ddd;padding:24px;border-radius:8px;min-width:300px">' +
    '<div style="margin-bottom:10px">需要访问令牌（服务端 MASTRAPI_TOKEN）</div>' +
    '<input id="authin" type="password" style="width:100%;padding:6px;box-sizing:border-box" placeholder="Bearer token">' +
    '<div id="autherr" style="color:#e66;height:18px;margin-top:6px"></div>' +
    '<button id="authgo" style="margin-top:8px;padding:6px 14px">进入</button></div>';
  document.body.appendChild(d);
  $("authgo").onclick = function () {
    fetch("/v1/auth", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: $("authin").value }) })
      .then(function (r) { if (r.ok) location.reload(); else $("autherr").textContent = "令牌不对"; });
  };
}
var __origFetch = fetch;
fetch = function (u, o) {
  return __origFetch(u, o).then(function (r) {
    if (r.status === 401 && String(u).indexOf("/v1/auth") !== 0) showAuth();
    return r;
  });
};
fetch("/v1/auth/check").then(function (r) { return r.json(); }).then(function (j) { if (j.required && !j.ok) showAuth(); }).catch(function () {});
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
  });
}
function fmtMs(ms) {
  if (ms === null || ms === undefined) return "-";
  return ms < 1000 ? ms + "ms" : (ms / 1000).toFixed(1) + "s";
}
function stepsHtml(steps) {
  var out = "";
  var prev = "";
  for (var i = 0; i < steps.length; i++) {
    out += "<span>" + esc(steps[i].stage) + " +" + fmtMs(steps[i].ms) + "</span>";
  }
  return '<div class="steps">' + out + "</div>";
}
function renderStats(s) {
  $("stats").innerHTML =
    "活跃 <b>" + s.active + "</b> 今日完成 <b>" + s.done_today + "</b> 今日失败 <b>" + s.failed +
    "</b> 调用 <b>" + s.calls + "</b> in <b>" + s.tokens_in + "</b> out <b>" + s.tokens_out +
    "</b> cost <b>" + s.cost.toFixed(4) + "</b>" +
    (s.cost_external > 0 ? ' <span class="dim">其中外报估算 ¥' + s.cost_external.toFixed(4) + "</span>" : "");
}
function renderTickets(tickets) {
  var tb = $("tickets").querySelector("tbody");
  tb.innerHTML = "";
  tickets.forEach(function (t) {
    var tr = document.createElement("tr");
    tr.className = "trow";
    tr.innerHTML =
      "<td class=dim>" + esc(t.id) + "</td>" +
      '<td><span class="chip st-' + esc(t.stage) + '">' + esc(t.stage) + "</span></td>" +
      "<td>" + esc(t.alias) + (t.exec_hint === "external" ? ' <span class="dim">external</span>' : "") + "</td>" +
      "<td>" + esc(t.user) + "@" + esc(t.channel) + "</td>" +
      "<td>" + esc(t.title) + "</td>" +
      "<td>" + stepsHtml(t.steps) + "</td>" +
      '<td class="num">' + t.usage.tokens_in + " / " + t.usage.tokens_out + "</td>";
    tr.onclick = function () { showDetail(t.id); };
    tb.appendChild(tr);
  });
}
function renderUsage(rows) {
  var tb = $("usage").querySelector("tbody");
  tb.innerHTML = "";
  rows.forEach(function (r) {
    var tr = document.createElement("tr");
    tr.innerHTML =
      "<td>" + esc(r.user) + "</td><td>" + esc(r.channel) + "</td><td>" + esc(r.purpose) + "</td>" +
      "<td>" + esc(r.model_class) + "</td><td>" + esc(r.transport) + "</td><td>" + esc(r.basis) + "</td>" +
      '<td class="num">' + r.calls + '</td><td class="num">' + r.tokens_in + '</td>' +
      '<td class="num">' + r.tokens_out + '</td><td class="num">' + r.cost.toFixed(4) + "</td>";
    tb.appendChild(tr);
  });
}
function pushEvent(ev) {
  var box = $("events");
  var d = document.createElement("div");
  d.innerHTML = '<span class=t>' + esc((ev.ts || "").slice(11, 19)) + "</span> <span class=k>" +
    esc(ev.type) + "</span> " + esc(ev.subject) +
    (ev.data && ev.data.note ? ' <span class=t>(' + esc(ev.data.note) + ")</span>" : "");
  box.appendChild(d);
  while (box.childElementCount > 300) box.removeChild(box.firstElementChild);
  box.scrollTop = box.scrollHeight;
}
function fmtMs(ms) {
  if (ms === null) return "";
  if (ms < 1000) return ms + "ms";
  if (ms < 60000) return (ms / 1000).toFixed(1) + "s";
  return Math.floor(ms / 60000) + "m" + Math.round((ms % 60000) / 1000) + "s";
}
function showDetail(id) {
  fetch("/panel/state?ticket=" + encodeURIComponent(id))
    .then(function (r) { return r.json(); })
    .then(function (s) {
      var d = s.detail;
      if (!d || !d.ticket) { return; }
      var h = "<div><b>" + esc(d.ticket.id) + "</b> [" + esc(d.ticket.stage) + "] · " +
        esc(d.ticket.user) + "@" + esc(d.ticket.channel) + " · " + esc(d.ticket.model_alias) + "/" + esc(d.ticket.env_tier) + "</div>" +
        '<div class="dim">' + esc(d.ticket.brief) + "</div>";
      if (d.ticket.exec_hint === "external") {
        var caps = ["model.local"];
        try { var parsed = d.ticket.caps ? JSON.parse(d.ticket.caps) : null; if (parsed && parsed.length) caps = parsed; } catch (e) {}
        h += '<div class="dim">external 执行体 · caps=' + esc(caps.join(",")) + " · attempts=" + esc(d.ticket.exec_attempts) + "</div>";
      }
      if (d.ticket.kind === "triage") {
        // 人回合:开放中的反问给按钮,必答;超时自动按默认(assumed 标注)。
        if (d.ticket.human) {
          try {
            JSON.parse(d.ticket.human).forEach(function (hh, i) {
              if (hh.answer) {
                h += '<div style="color:#d2a8ff">human#' + (i + 1) + " " + esc(hh.question) + " → <b>" + esc(hh.answer) + (hh.assumed ? "(assumed)" : "") + "</b></div>";
              } else {
                h += '<div style="color:#d2a8ff">待答 ' + esc(hh.question) + " " +
                  hh.options.map(function (op) {
                    return '<button class="rep" data-op="' + esc(op) + '">用 ' + esc(op) + "</button>";
                  }).join(" ") + ' <span class="dim">(超时默认 ' + esc(hh["default"]) + ")</span></div>";
              }
            });
          } catch (e) {}
        }
        // 证据链:findings 必挂证据(宿主已机械降级),pending 显式列出缺什么。
        if (d.ticket.report_json) {
          try {
            var r = JSON.parse(d.ticket.report_json);
            h += '<div class="dim">证据链 findings=' + ((r.findings || []).length) + " pending=" + ((r.pending_hypotheses || []).length) + " assumed=" + (r.assumed === true) + "</div>";
            (r.findings || []).forEach(function (f) {
              h += "<div>✔ " + esc(f.claim) + ' <span class="dim">' +
                (f.evidence || []).map(function (e) { return esc(e.type + ":" + e.ref); }).join(" · ") + "</span></div>";
            });
            (r.pending_hypotheses || []).forEach(function (f) {
              h += '<div style="color:#c9a86a">? ' + esc(f.claim) + ' <span class="dim">' + esc(f.missing || "") + "</span></div>";
            });
          } catch (e) {}
        }
      }
      // 阶段瀑布:stage_history 相邻 ts 差 = 上一阶段驻留时长
      var tl = d.timeline || [];
      var prev = null;
      var maxms = 1;
      var spans = [];
      tl.forEach(function (x) {
        var t = Date.parse(x.ts);
        var ms = prev === null ? null : t - prev;
        prev = t;
        if (ms !== null && ms > maxms) { maxms = ms; }
        spans.push({ x: x, ms: ms });
      });
      h += '<div style="margin-top:8px">';
      spans.forEach(function (o) {
        var col = o.x.stage === "working" ? "#3fb950"
          : o.x.stage === "failed" ? "#e5534b"
          : o.x.stage === "ready" || o.x.stage === "ended" ? "#8ab4ff" : "#4f5b6a";
        var w = o.ms === null ? 0 : Math.max(2, Math.round((o.ms / maxms) * 260));
        h += '<div class="wf"><span class="dim" style="width:110px">' + esc((o.x.ts || "").slice(11, 23)) + "</span>" +
          '<div class="bar" style="background:' + col + ";width:" + w + 'px"></div>' +
          "<span>" + esc(o.x.stage) + (o.ms !== null ? " " + fmtMs(o.ms) : "") +
          (o.x.note ? ' <span class="dim">(' + esc(o.x.note) + ")</span>" : "") + "</span></div>";
      });
      h += "</div>";
      (d.assignments || []).forEach(function (a) {
        h += "<div>assign <b>" + esc(a.id) + "</b> " + esc(a.status) + "  in=" + a.tokens_in + " out=" + a.tokens_out +
          (a.error ? ' <span style="color:#e5534b">err=' + esc(a.error) + "</span>" : "") + "</div>";
      });
      if (d.by_basis && d.by_basis.length) {
        // 两本账分列:settled=网关实测,reported_external=外部自报;无行=unreported
        d.by_basis.forEach(function (b) {
          h += "<div>ledger <b>" + esc(b.basis) + "</b> calls=" + b.calls + " in=" + b.tokens_in + " out=" + b.tokens_out +
            " cache=" + b.cache_read + ' <span class="dim">cost=¥' + (b.cost || 0).toFixed(4) + "</span></div>";
        });
      } else {
        h += '<div class="dim">ledger unreported（无账行——外部执行体未自报）</div>';
      }
      var q = encodeURIComponent(id);
      h += '<div style="margin-top:8px">审计包:<a href="/panel/audit?ticket=' + q + '&format=json">JSON 整包</a> · ' +
        '<a href="/panel/audit?ticket=' + q + '&format=jsonl">JSONL</a>' +
        ' <span class="dim">(票/派遣/时间线/账/域事件全记录原始行)</span></div>';
      if (d.ticket.report) { h += "<pre>" + esc(d.ticket.report) + "</pre>"; }
      var el = $("detail");
      el.style.display = "block";
      el.innerHTML = h;
      el.querySelectorAll("button.rep").forEach(function (b) {
        b.onclick = function () {
          fetch("/v1/triage/reply", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ticket_id: id, choice: b.getAttribute("data-op") }),
          }).then(function () { refresh(); showDetail(id); });
        };
      });
    });
}
function renderTriggers(rows) {
  var tb = $("triggers").querySelector("tbody");
  tb.innerHTML = "";
  var ig = 0, ro = 0, igRule = 0, igModel = 0;
  (rows || []).forEach(function (r) {
    if (r.status === "ignored") { ig++; if (r.verdict_by === "rule") igRule++; if (r.verdict_by === "model") igModel++; }
    if (r.status === "routed") ro++;
    var tr = document.createElement("tr");
    var badge = r.status === "ignored" ? '<span class="dim">ignore</span>'
      : r.status === "routed" ? "routed"
      : r.status === "failed" ? '<span style="color:#e5534b">failed</span>' : "pending";
    tr.innerHTML =
      "<td>" + esc((r.ts || "").slice(11, 19)) + "</td>" +
      "<td>" + esc(r.source) + " / " + esc(r.kind) + "</td>" +
      "<td>" + badge + (r.ticket_id ? " → " + esc(r.ticket_id) : "") + "</td>" +
      "<td>" + esc(r.verdict_by || "") + "</td>" +
      '<td class="dim" title="' + esc(r.verdict || "") + '">' + esc(String(r.verdict || "").slice(0, 80)) + "</td>";
    tb.appendChild(tr);
  });
  $("tstats").textContent = "窗口内 ignore " + ig + "（规则 " + igRule + " · 模型 " + igModel + " · 零 Router token） · routed " + ro + "（送审 Router）";
}
function renderBudgets(rows) {
  var tb = $("budgets").querySelector("tbody");
  tb.innerHTML = "";
  (rows || []).forEach(function (r) {
    var lim = r.hard != null ? r.hard : r.soft;
    var pct = lim ? Math.min(100, Math.round((r.used / lim) * 100)) : 0;
    var color = r.hard != null && r.used >= r.hard ? "#e5534b" : r.soft != null && r.used >= r.soft ? "#d29922" : "#3fb950";
    var tr = document.createElement("tr");
    tr.innerHTML =
      "<td>" + esc(r.user) + "</td>" +
      '<td class="num">' + r.used.toFixed(4) + "</td>" +
      '<td style="min-width:140px"><div style="background:#21262d;border-radius:3px;height:10px;position:relative">' +
      '<div style="background:' + color + ";width:" + pct + '%;height:10px;border-radius:3px"></div>' +
      (r.soft != null && lim ? '<div style="position:absolute;top:-2px;left:' + Math.min(100, (r.soft / lim) * 100) + '%;width:2px;height:14px;background:#d29922"></div>' : "") +
      "</div></td>" +
      '<td class="num">' + (r.soft != null ? r.soft : "—") + "</td>" +
      '<td class="num">' + (r.hard != null ? r.hard : "—") + "</td>";
    tb.appendChild(tr);
  });
}
function renderTrend(rows) {
  var tb = $("trend").querySelector("tbody");
  tb.innerHTML = "";
  var days = [];
  var users = {};
  var max = 0;
  (rows || []).forEach(function (r) {
    if (days.indexOf(r.day) < 0) { days.push(r.day); }
    var u = users[r.user] || (users[r.user] = {});
    u[r.day] = (u[r.day] || 0) + r.cost;
    if (u[r.day] > max) { max = u[r.day]; }
  });
  days.sort();
  var head = $("trendhead");
  head.innerHTML = "";
  function th(txt, cls) {
    var t = document.createElement("th");
    t.textContent = txt;
    if (cls) { t.className = cls; }
    head.appendChild(t);
  }
  th("user");
  days.forEach(function (d) { th(d.slice(5)); });
  th("7 日计", "num");
  Object.keys(users).sort().forEach(function (u) {
    var tr = document.createElement("tr");
    var td0 = document.createElement("td");
    td0.textContent = u;
    tr.appendChild(td0);
    var tot = 0;
    days.forEach(function (d) {
      var c = users[u][d] || 0;
      tot += c;
      var td = document.createElement("td");
      td.title = u + " " + d + ": ¥" + c.toFixed(4);
      td.innerHTML = c > 0
        ? '<div style="background:rgba(63,185,80,' + (0.15 + 0.75 * (max ? c / max : 0)).toFixed(2) + ');border-radius:3px;height:14px;min-width:6px"></div>'
        : '<span class="dim">·</span>';
      tr.appendChild(td);
    });
    var tn = document.createElement("td");
    tn.className = "num";
    tn.textContent = "¥" + tot.toFixed(4);
    tr.appendChild(tn);
    tb.appendChild(tr);
  });
  if (!days.length) { tb.innerHTML = '<tr><td class="dim">窗口内无模型调用</td></tr>'; }
}
function refresh() {
  fetch("/panel/state")
    .then(function (r) { return r.json(); })
    .then(function (s) {
      renderStats(s.stats);
      renderTickets(s.tickets);
      renderUsage(s.usageSummary);
      renderTriggers(s.triggers);
      renderBudgets(s.budgets);
      renderTrend(s.budgetTrend);
    })
    .catch(function () {});
}
var chatBusy = false;
var webAlive = false;
var tabId = sessionStorage.getItem("mastrapiTab");
if (!tabId) { tabId = "w" + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36); sessionStorage.setItem("mastrapiTab", tabId); }
function chatLine(cls, txt) {
  var d = document.createElement("div");
  d.className = cls;
  d.textContent = txt;
  $("chatlog").appendChild(d);
  $("chatlog").scrollTop = $("chatlog").scrollHeight;
}
// webapp 渠道(webapp 插件在线时):入站 POST /v1/ext/webapp/inbound,回复与任务报告经 SSE 回推。
try {
  var webES = new EventSource("/v1/ext/webapp/events?session=" + tabId);
  webES.onmessage = function (ev) {
    webAlive = true;
    var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.kind === "message") { chatLine("a", "web> " + m.text); chatBusy = false; refresh(); }
  };
  webES.onerror = function () { webAlive = false; };
} catch (e) { /* 无 EventSource:走直连 */ }
function chatSync(msg) {
  fetch("/v1/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: msg, session: tabId, user: "panel", channel: "web" })
  })
    .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, b: b }; }); })
    .then(function (x) {
      if (x.ok) {
        var t = (x.b.tickets || []).length ? " [已分派 " + x.b.tickets.join(",") + "]" : "";
        chatLine("a", "router> " + (x.b.reply || "(空回复)") + t);
      } else {
        chatLine("e", "错误: " + (x.b.error || "HTTP " + x.status));
      }
    })
    .catch(function (e) { chatLine("e", "错误: " + e); })
    .then(function () { chatBusy = false; refresh(); });
}
$("chatform").onsubmit = function (ev) {
  ev.preventDefault();
  var msg = $("chatin").value.trim();
  if (!msg || chatBusy) { return; }
  chatBusy = true;
  $("chatin").value = "";
  chatLine("u", "你> " + msg);
  if (!webAlive) { chatSync(msg); return; }
  fetch("/v1/ext/webapp/inbound", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session: tabId, text: msg })
  })
    .then(function (r) {
      if (r.status === 202) { chatBusy = false; return; }
      webAlive = false; chatSync(msg);
    })
    .catch(function () { webAlive = false; chatSync(msg); });
};
function wShowPage(repo, path) {
  fetch("/v1/wiki/page?repo=" + encodeURIComponent(repo) + "&path=" + encodeURIComponent(path))
    .then(function (r) { return r.json(); })
    .then(function (p) {
      var el = $("wpage");
      el.style.display = "block";
      el.textContent = p.error ? "错误: " + p.error : "== " + p.repo + "/" + p.path + "  " + p.title + " ==\\n\\n" + p.content;
    })
    .catch(function (e) { $("wpage").textContent = "错误: " + e; });
}
function wikiSearch(q) {
  $("whits").innerHTML = '<div class="dim">检索中…</div>';
  fetch("/v1/wiki/search?q=" + encodeURIComponent(q))
    .then(function (r) { return r.json(); })
    .then(function (b) {
      var hits = b.hits || [];
      var box = $("whits");
      if (hits.length === 0) { box.innerHTML = '<div class="dim">无命中——wiki 目录为空?用 deepwiki 插件先生成</div>'; return; }
      box.innerHTML = "";
      hits.forEach(function (h) {
        var d = document.createElement("div");
        d.className = "whit";
        d.innerHTML = "<b>" + esc(h.repo + "/" + h.path) + "</b> · " + esc(h.title) +
          '<br><span class="dim">' + esc(h.snippet) + "</span>";
        d.onclick = function () { wShowPage(h.repo, h.path); };
        box.appendChild(d);
      });
    })
    .catch(function () { $("whits").innerHTML = '<div class="dim">检索失败(daemon 在跑吗)</div>'; });
}
$("wform").onsubmit = function (ev) {
  ev.preventDefault();
  var q = $("wq").value.trim();
  if (q) { wikiSearch(q); }
};
fetch("/v1/wiki/tree")
  .then(function (r) { return r.json(); })
  .then(function (b) {
    var rs = b.repos || [];
    if (rs.length > 0) {
      var line = rs.map(function (x) { return esc(x.repo) + "(" + x.pages.length + "页)"; }).join(" · ");
      $("whits").innerHTML = '<div class="dim">已收录: ' + line + "</div>";
    }
  })
  .catch(function () {});
refresh();
setInterval(refresh, 5000);
var es = new EventSource("/panel/events");
es.addEventListener("domain", function (e) {
  try { pushEvent(JSON.parse(e.data)); } catch (err) {}
});
es.onopen = function () { $("live").textContent = "(SSE 已连接)"; };
es.onerror = function () { $("live").textContent = "(重连中…)"; };
</script>
</body>
</html>
`;
