// MASTRAPI_TOKEN 鉴权面验收：闸关=行为不变；闸开=除 health 全拦、Bearer/cookie 放行、auth 换 cookie。CI 常跑。
import { makeAuthGate, createGwServer } from "../packages/modelgw/src/index.ts";

const CFG = { aliases: {} };
const ADMIN_MARKER = "ADMIN-OK";
const build = (token) =>
  createGwServer({
    config: structuredClone(CFG),
    reload: () => structuredClone(CFG),
    recordLedger: () => {},
    auth: makeAuthGate(token),
    admin: (_req, res) => (res.writeHead(200, { "content-type": "text/plain" }), res.end(ADMIN_MARKER), true),
  });

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

const serve = async (token) => {
  const s = build(token);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { s, base: `http://127.0.0.1:${s.address().port}` };
};

// —— 闸关：全放行（存量行为零变化）
{
  const { s, base } = await serve(undefined);
  const r = await fetch(base + "/marker");
  ok((await r.text()) === ADMIN_MARKER, "无 token 配置应放行");
  s.close();
}

// —— 闸开
{
  const { s, base } = await serve("sekrit");
  ok((await (await fetch(base + "/admin/health")).ok) === true, "health 应免鉴权");
  ok((await (await fetch(base + "/marker")).status) === 401, "admin 面无 token 应 401");
  ok((await (await fetch(base + "/v1/chat/completions", { method: "POST", body: "{}" })).status) === 401, "模型端点必须同闸");
  const chk = await (await fetch(base + "/v1/auth/check")).json();
  ok(chk.required === true && chk.ok === false, "check 应报告 required/未登录");
  const bad = await fetch(base + "/v1/auth", { method: "POST", body: JSON.stringify({ token: "nope" }) });
  ok(bad.status === 401, "错 token 应 401");
  const good = await fetch(base + "/v1/auth", { method: "POST", body: JSON.stringify({ token: "sekrit" }) });
  const cookie = (good.headers.getSetCookie?.()[0] ?? good.headers.get("set-cookie") ?? "").split(";")[0];
  ok(good.status === 200 && cookie === "mastrapi_token=sekrit", `对 token 应发 cookie, got ${cookie}`);
  ok((await (await fetch(base + "/marker", { headers: { cookie } })).text()) === ADMIN_MARKER, "cookie 应放行");
  ok((await (await fetch(base + "/marker", { headers: { authorization: "Bearer sekrit" } })).text()) === ADMIN_MARKER, "Bearer 应放行");
  ok((await (await fetch(base + "/marker", { headers: { authorization: "Bearer wrong" } })).status) === 401, "错 Bearer 应 401");
  {
    const entry = await fetch(base + "/panel");
    ok(entry.status === 200, "面板入口(闸下零数据 HTML)必须豁免,否则 token 层无从弹出");
    ok((await (await fetch(base + "/panel", { headers: { authorization: "Bearer wrong" } })).status) === 200, "面板入口坏 token 也应给 HTML");
  }
  const chk2 = await (await fetch(base + "/v1/auth/check", { headers: { cookie } })).json();
  ok(chk2.ok === true, "check 带 cookie 应 ok");
  s.close();
}
console.log("auth-test: 全部通过");
