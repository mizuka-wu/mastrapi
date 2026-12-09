import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtApi } from "@mastrapi/ext";

interface RepoSpec {
  name: string;
  url: string;
}

interface DeepwikiConfig {
  interval_s?: number;
  alias?: string;
  repos?: RepoSpec[];
}

/**
 * cron + git 自拼装插件:定期 clone/pull 托管仓库,派 worker 生成/更新中文 wiki。
 * 产物落 <stateDir>/wiki/<repo>/,ticket 渠道 "cron:deepwiki" 全程可审计。
 */
export default function setup(api: ExtApi, config: DeepwikiConfig): void {
  const repos = config.repos ?? [];
  if (repos.length === 0) {
    api.log("no repos configured");
    return;
  }
  api.every(config.interval_s ?? 86400, async () => {
    for (const repo of repos) {
      const dir = join(api.stateDir, "repos", repo.name);
      try {
        mkdirSync(join(api.stateDir, "repos"), { recursive: true });
        if (existsSync(join(dir, ".git"))) {
          execFileSync("git", ["-C", dir, "pull", "--ff-only"], { timeout: 120_000, stdio: "pipe" });
        } else {
          execFileSync("git", ["clone", "--depth", "1", repo.url, dir], { timeout: 300_000, stdio: "pipe" });
        }
      } catch (e) {
        api.log(`git ${repo.name} failed: ${e instanceof Error ? e.message : e}`);
        continue;
      }
      const wikiDir = join(api.stateDir, "wiki", repo.name);
      mkdirSync(wikiDir, { recursive: true });
      const { ticketId } = api.submit({
        text:
          `阅读代码仓库 ${dir}(git 仓库,直接读文件),生成或更新项目中文 wiki,写入 ${wikiDir}/ 目录。` +
          `已有内容则增量更新、保持文件名稳定。至少产出:overview.md(定位与核心概念)、architecture.md(模块与数据流)、` +
          `modules.md(目录→职责一览,方便快速查找)。只写 wiki 文件,不改仓库内容。完成后报告写了哪些文件。`,
        user: "cron",
        channel: "cron:deepwiki",
        alias: config.alias ?? "worker",
      });
      api.log(`deepwiki ${repo.name} dispatched → ${ticketId}`);
    }
  });
}
