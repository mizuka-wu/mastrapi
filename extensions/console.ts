import type { ExtApi } from "@mastrapi/ext";

/**
 * Console 渠道插件:出站报告打到 daemon stdout(验证/开发用),无入站传输。
 * 渠道即插件的最小示例——kernel 里没有任何内置适配器。
 */
export default function setup(api: ExtApi): void {
  api.channel({
    name: "console",
    async send(target, text) {
      console.log(`\n[channel:console → ${target}]\n${text}\n`);
    },
  });
}
