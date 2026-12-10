// QQ 机器人协议验收:回环 mock 官方网关(WS)+ OpenAPI(REST),加载 extensions/qqbot.ts 真实代码。
// 验证链:token 申请 → Hello → Identify(intents/shard/token 格式)→ READY → 心跳 →
// C2C/群@ 事件入 ingest(用户映射/去@/target 形态)→ 被动回复(msg_id+msg_seq)+ 长文切块 → onStop 收尾。
// 无需真实 QQ 账号;ws 服务器为手写 RFC6455 最小子集(文本帧 + 客户端掩码)。
import { createServer } from "node:http";
import { createHash } from "node:crypto";

const TOKEN = "mock-token-1";
const rest = []; // { url, auth, body }
let wsSock = null;
const got = { identify: null, heartbeat: false };

function fail(msg) {
  console.error("FAIL:", msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const http = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = req.url ?? "";
    if (url === "/token") {
      rest.push({ url, auth: "", body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: TOKEN, expires_in: "7200", token_type: "Bearer" }));
    } else if (url.startsWith("/v2/") && url.endsWith("/messages")) {
      rest.push({ url, auth: req.headers.authorization ?? "", body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "sent-" + rest.length }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
});

// —— 最小 WS 服务器 ——
function sendFrame(obj) {
  const p = Buffer.from(JSON.stringify(obj)); // 测试帧均 <64KB,16-bit 长度头足够
  let head;
  if (p.length < 126) {
    head = Buffer.from([0x81, p.length]);
  } else {
    head = Buffer.alloc(4);
    head[0] = 0x81;
    head[1] = 126;
    head.writeUInt16BE(p.length, 2);
  }
  wsSock?.write(Buffer.concat([head, p]));
}
function onClientFrame(f) {
  if (f.op === 1) got.heartbeat = true;
  if (f.op === 2) {
    got.identify = f;
    sendFrame({ op: 0, t: "READY", s: 1, d: { session_id: "mock-session", user: { id: "bot" } } });
    sendFrame({
      op: 0, t: "C2C_MESSAGE_CREATE", s: 2,
      d: { id: "MSG-INBOUND-1", content: "  查一下任务  ", author: { user_openid: "OPENID-42" } },
    });
    sendFrame({
      op: 0, t: "GROUP_AT_MESSAGE_CREATE", s: 3,
      d: { id: "MSG-G-1", content: "<@!12345> 看群里的", group_openid: "GID-9", author: { user_openid: "OPENID-7" } },
    });
  }
}
http.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"] ?? "";
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  wsSock = socket;
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      const opcode = buf[0] & 0x0f;
      let payload = buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      buf = buf.subarray(need);
      if (opcode === 0x8) {
        return; // close
      }
      if (opcode !== 0x1 && opcode !== 0x2) {
        continue; // ping/pong:mock 场景忽略
      }
      try {
        onClientFrame(JSON.parse(payload.toString("utf8")));
      } catch (e) {
        fail(`bad client frame (opcode=${opcode} len=${len}): ${payload.toString("hex").slice(0, 80)}: ${e}`);
      }
    }
  });
  // Hello:心跳节奏压到 300ms,让测试能快速断言心跳
  sendFrame({ op: 11, d: { heartbeat_interval: 300 } });
});

const watchdog = setTimeout(() => fail("TIMEOUT"), 15000);

http.listen(0, "127.0.0.1", async () => {
  const base = `http://127.0.0.1:${http.address().port}`;
  const ingests = [];
  const stops = [];
  let channelDef = null;
  const api = {
    submit: () => fail("qqbot must not submit directly"),
    every: () => fail("qqbot must not schedule cron"),
    log: (m) => console.log(`[qqbot] ${m}`),
    stateDir: ".",
    channel(def) {
      channelDef = def;
      return async (e) => {
        ingests.push(e);
      };
    },
    onStop(fn) {
      stops.push(fn);
    },
  };

  const mod = await import(new URL("../extensions/qqbot.ts", import.meta.url).href);
  await mod.default(api, {
    app_id: "APP-1",
    app_secret: "SECRET-1",
    api_base: base,
    ws_url: `ws://127.0.0.1:${http.address().port}`,
    token_url: `${base}/token`,
    users: { "OPENID-42": "alice" },
    default_user: "nobody",
  });

  // 1) 连接前先取 token
  let t0 = Date.now();
  while (rest.length < 1 && Date.now() - t0 < 5000) await sleep(25);
  assert(rest.length >= 1, "token request never arrived");
  const tokReq = JSON.parse(rest[0].body);
  assert(tokReq.appId === "APP-1" && tokReq.clientSecret === "SECRET-1", `bad token body: ${rest[0].body}`);

  // 2) Identify(经 Hello)
  t0 = Date.now();
  while (!got.identify && Date.now() - t0 < 5000) await sleep(25);
  assert(got.identify, "no Identify frame");
  assert(got.identify.d.token === `QQBot ${TOKEN}`, `bad identify token: ${got.identify.d.token}`);
  assert(got.identify.d.intents === 1 << 25, `bad intents: ${got.identify.d.intents}`);
  assert(JSON.stringify(got.identify.d.shard) === "[0,1]", `bad shard: ${JSON.stringify(got.identify.d.shard)}`);

  // 3) 入站事件 → ingest
  t0 = Date.now();
  while (ingests.length < 2 && Date.now() - t0 < 5000) await sleep(25);
  assert(ingests.length >= 2, `expected 2 inbound, got ${ingests.length}`);
  assert(ingests[0].target === "c2c:OPENID-42" && ingests[0].user === "alice" && ingests[0].text === "查一下任务", `bad c2c ingest: ${JSON.stringify(ingests[0])}`);
  assert(ingests[1].target === "group:GID-9" && ingests[1].user === "nobody" && ingests[1].text === "看群里的", `bad group ingest: ${JSON.stringify(ingests[1])}`);

  // 4) 被动回复 + 切块 + msg_seq 递增
  await channelDef.send("c2c:OPENID-42", "REPORT-OK");
  await channelDef.send("group:GID-9", "x".repeat(3700));
  const c2c = rest.filter((r) => r.url === "/v2/users/OPENID-42/messages");
  const grp = rest.filter((r) => r.url === "/v2/groups/GID-9/messages");
  assert(c2c.length === 1 && grp.length === 3, `send count wrong: c2c=${c2c.length} grp=${grp.length}`);
  const b1 = JSON.parse(c2c[0].body);
  assert(b1.msg_id === "MSG-INBOUND-1" && b1.msg_seq === 1 && b1.content === "REPORT-OK" && b1.msg_type === 0, `bad passive body: ${JSON.stringify(b1).slice(0, 120)}`);
  assert(c2c[0].auth === `QQBot ${TOKEN}`, `bad auth header: ${c2c[0].auth}`);
  const g3 = JSON.parse(grp[2].body);
  assert(g3.msg_id === "MSG-G-1" && g3.msg_seq === 3 && g3.content.length === 100, `bad chunked group send: seq=${g3.msg_seq} len=${g3.content.length}`);

  // 5) 心跳(Hello 里压到 300ms)
  t0 = Date.now();
  while (!got.heartbeat && Date.now() - t0 < 3000) await sleep(25);
  assert(got.heartbeat, "no heartbeat frame");

  // 6) onStop 注销 + 断开
  assert(stops.length === 1, `expected 1 onStop hook, got ${stops.length}`);
  for (const fn of stops) await fn();
  await sleep(100);
  clearTimeout(watchdog);
  http.close();
  console.log("QQBOT-MOCK-OK");
  process.exit(0);
});
