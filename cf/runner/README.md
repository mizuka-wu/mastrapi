# mastrapi-runner(Cloudflare Worker)

L2 轻量算力面:模型写的 JS 在一次性 **Dynamic Worker** 沙箱里跑(独立隔离、零网络、零 env),
唯一能力面 `caps` 每次调用 RPC 回 loader 执行——宿主凭据永不进沙箱。D1 存任务状态,R2 存制品。

## 能力面(交给模型的接口契约)

```ts
const caps = {
  args: unknown,                       // submit 时传入的参数
  log(...v): void,                     // 收集到任务 logs(≤200 行)
  now(): number,
  fetchAllowed(url): Promise<{ status; text }>,  // 仅 CAP_HOSTS 清单内 host;text ≤512KB
  store(name, data): Promise<void>,    // 制品写 R2(≤128KB/个,名 [A-Za-z0-9._-]{1,80})
};
```

代码体即 async 函数体,可 `await`、需 `return`(JSON 可序列化)。沙箱内 `globalThis.fetch` 直接 throw
(`globalOutbound: null`),外联只能走 `caps.fetchAllowed`。上限:code 32KB、墙钟 20s、CPU 5s。

## 部署(Cloudflare 免费额度即可)

```sh
npx wrangler login
npx wrangler d1 create mastrapi-runner          # 输出的 database_id 填回 wrangler.jsonc
npx wrangler r2 bucket create mastrapi-runner-artifacts
cd cf/runner
npx wrangler secret put RUNNER_TOKEN            # 生成强随机串
# 编辑 wrangler.jsonc vars.CAP_HOSTS(逗号分隔清单,默认 api.github.com)
npx wrangler d1 execute mastrapi-runner --remote --file schema.sql
npx wrangler deploy
```

## 主机侧使用

```sh
export MASTRAPI_CF_URL=https://mastrapi-runner.<you>.workers.dev
export MASTRAPI_CF_TOKEN=<secret>
mastrapi cf health
mastrapi cf submit --file job.js --args '{"repo":"x"}'
mastrapi cf status <task-id>
mastrapi cf get <task-id> zen.txt
```

## 本地(测试同款)

```sh
node tools/cf-runner-test.mjs   # wrangler dev + CLI 全链:health/401/沙箱/制品/清单拦截
```

## 边界

- 制品单向 R2→主机回读;输入只随 submit(≤32KB code + args)。大文件面走 pi 工单(L0),这里只做"额外算力"。
- 队列语义=D1 状态行 + 同步执行(submit 即结果);并发排队(DO 队列)未做——免费额度下同步够用。
- 沙箱≠L1:不受信代码(第三方来的)不上这里,走 quicksand VM。
