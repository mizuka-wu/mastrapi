import type { ChannelAdapter } from "./index.ts";

/** Dev/verification channel: outbound notifications go to daemon stdout. No inbound transport. */
export class ConsoleAdapter implements ChannelAdapter {
  readonly name = "console";
  start(): void {}
  stop(): void {}
  async send(target: string, text: string): Promise<void> {
    console.log(`\n[channel:console → ${target}]\n${text}\n`);
  }
}
