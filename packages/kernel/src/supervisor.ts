import { freemem } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { RepoFs, ticketBranch } from "@mastrapi/repofs";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { BusyError, type Engine } from "@mastrapi/core";
import { writeAgentDir } from "./agentdir.ts";
import { sandboxLauncherPath, sandboxSpec, type SandboxConfig } from "./sandbox.ts";

function piCliPath(): string {
  // package exports "./rpc-entry" → dist/bundle/rpc-entry.js, the spawn target for RPC children
  return fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));
}

function processEnvTyped(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/** Newest pi session jsonl in the dir, i.e. the session a crashed worker left behind. */
function latestSession(sessionDir: string): string | undefined {
  if (!existsSync(sessionDir)) return undefined;
  let best: { path: string; mtime: number } | undefined;
  for (const name of readdirSync(sessionDir)) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(sessionDir, name);
    const mtime = statSync(path).mtimeMs;
    if (!best || mtime > best.mtime) best = { path, mtime };
  }
  return best?.path;
}

export interface WorkerSpec {
  assignmentId: string;
  ticketId: string;
  user: string;
  channel: string;
  alias: string;
  prompt: string;
  timeoutMs: number;
  /** l1 = run inside a quicksand VM (needs sandbox config); anything else runs on host. */
  envTier?: "l0" | "l1";
  /** 托管仓库名:worker cwd 改为该仓库的 mastrapi/<ticket> worktree,结束后脏改动自动收口提交。 */
  repo?: string;
}

/**
 * One pi RPC child process per assignment: cwd, session dir, and the
 * MASTRAPI_ATTR attribution env are isolated per worker (DESIGN §1/§3.1).
 */
export class Supervisor {
  private engine: Engine;
  private agentDir: string;
  private maxSlots: number;
  private sandbox: SandboxConfig | undefined;
  private aliases: string[];
  private running = new Map<string, RpcClient>();
  private freeMem: () => number;
  private memFloor: number;

  constructor(
    engine: Engine,
    agentDir: string,
    maxSlots = 4,
    opts: { sandbox?: SandboxConfig; aliases?: string[]; memFloorMb?: number; freeMem?: () => number } = {},
  ) {
    this.engine = engine;
    this.agentDir = agentDir;
    this.maxSlots = maxSlots;
    this.sandbox = opts.sandbox;
    this.aliases = opts.aliases ?? ["worker"];
    this.memFloor = (opts.memFloorMb ?? 2048) * 1048576;
    this.freeMem = opts.freeMem ?? ((): number => freemem());
  }

  get busyCount(): number {
    return this.running.size;
  }

  /** Stop every live pi child (kills its process tree) so no orphans outlive the daemon. */
  async shutdown(): Promise<void> {
    await Promise.all(
      [...this.running.values()].map(async (client) => {
        await client.stop().catch(() => undefined);
      }),
    );
  }

  async launch(spec: WorkerSpec): Promise<void> {
    if (this.running.size >= this.maxSlots) {
      throw new BusyError(`worker slots full (${this.maxSlots})`);
    }
    // 绑定仓库的工单:物理隔离由 worktree 承载(DESIGN §6/R9),否则普通工单目录。
    const cwd = spec.repo
      ? new RepoFs(this.engine.stateDir).worktree(spec.repo, spec.ticketId)
      : join(this.engine.workersDir, spec.ticketId);
    const sessionDir = join(cwd, "session");
    mkdirSync(cwd, { recursive: true });
    const resumeFrom = latestSession(sessionDir);
    if (resumeFrom) {
      this.engine.emit("assignment.resuming", `assignment:${spec.assignmentId}`, { session: resumeFrom });
    }
    const prompt = resumeFrom
      ? `上一进程在执行本任务时中断。会话已恢复，请先快速检查当前进度（如已产出/已验证的部分），然后从中断处继续完成任务，不要重复已完成的工作，最终给出完整报告。原始任务：\n\n${spec.prompt}`
      : spec.prompt;
    const attribution = JSON.stringify({
      user: spec.user,
      channel: spec.channel,
      purpose: "worker",
      ticket: spec.ticketId,
      assignment: spec.assignmentId,
    });

    // L1: same RpcClient protocol, transported through the quicksand launcher into a VM.
    // Session/agentdir live inside the ticket dir (9p-mounted at /work), so host-side
    // resume and archival keep working without touching the guest layout.
    const guestArgs = resumeFrom ? ["--session-dir", sessionDir, "--session", resumeFrom] : ["--session-dir", sessionDir];
    let client: RpcClient;
    if (spec.envTier === "l1") {
      if (!this.sandbox) throw new BusyError(`ticket ${spec.ticketId} asks for L1 sandbox but none configured (set MASTRAPI_SANDBOX=1)`);
      // 内存预检:VM 起步 ~1.5G,宿主余量不足就排队不启动(BusyError=留在队列,语义同 slot 满)
      if (this.freeMem() < this.memFloor) {
        throw new BusyError(`host free memory ${(this.freeMem() / 1048576) | 0}MB < floor ${(this.memFloor / 1048576) | 0}MB, L1 deferred`);
      }
      writeAgentDir(join(cwd, ".agentdir"), "10.0.2.101", this.sandbox.gwPort, this.aliases);
      client = new RpcClient({
        cliPath: sandboxLauncherPath(),
        cwd,
        provider: "mastrapi",
        model: spec.alias,
        args: guestArgs,
        env: { ...processEnvTyped(), MASTRAPI_QS: JSON.stringify(sandboxSpec(this.sandbox, { hostTicketDir: cwd, timeoutMs: spec.timeoutMs, attribution })) },
      });
    } else {
      client = new RpcClient({
        cliPath: piCliPath(),
        cwd,
        provider: "mastrapi",
        model: spec.alias,
        args: guestArgs,
        env: { ...processEnvTyped(), PI_CODING_AGENT_DIR: this.agentDir, MASTRAPI_ATTR: attribution },
      });
    }
    this.running.set(spec.assignmentId, client);

    let tokensIn = 0;
    let tokensOut = 0;
    let finalText = "";
    let toolCalls = 0;
    let agentError: string | null = null;
    const unsubscribe = client.onEvent((event: JsonAgentSessionEvent) => {
      if (event.type === "tool_execution_start") {
        toolCalls++;
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        tokensIn += event.message.usage.input ?? 0;
        tokensOut += event.message.usage.output ?? 0;
        const texts = event.message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
        if (texts.length > 0) finalText = texts.join("\n");
        if (event.message.stopReason === "error") {
          // upstream failure surfaces as an errored assistant message, not a prompt rejection
          agentError = event.message.errorMessage ?? "assistant stopReason=error";
        }
      }
    });

    this.engine.markAssignmentStarted(spec.assignmentId, cwd, sessionDir, null);
    this.engine.emit("assignment.started", `assignment:${spec.assignmentId}`, { alias: spec.alias, cwd });

    try {
      await client.start();
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timer = setTimeout(
        () => reject(new Error(`worker timeout after ${Math.round(spec.timeoutMs / 1000)}s`)),
        spec.timeoutMs,
      );
      client.promptAndWait(prompt, undefined, spec.timeoutMs).then(() => resolve(), reject);
      try {
        await promise;
        if (agentError) {
          this.engine.finishAssignment(spec.assignmentId, false, {
            error: agentError,
            result: finalText || undefined,
            tokensIn,
            tokensOut,
          });
        } else {
          // 成功即收口:脏改动全部提交到 mastrapi/<ticket> 分支;失败路径故意留脏供续跑/人工检查。
          if (spec.repo) {
            try {
              const oid = new RepoFs(this.engine.stateDir).commitAll(spec.repo, spec.ticketId, `mastrapi: ${spec.ticketId}`);
              if (oid) {
                this.engine.emit("assignment.worktree_committed", `assignment:${spec.assignmentId}`, {
                  repo: spec.repo,
                  branch: ticketBranch(spec.ticketId),
                  oid,
                });
              }
            } catch (e) {
              this.engine.emit("assignment.worktree_commit_failed", `assignment:${spec.assignmentId}`, {
                repo: spec.repo,
                error: String((e as Error).message ?? e),
              });
            }
          }
          this.engine.finishAssignment(spec.assignmentId, true, {
            result: finalText || "(no assistant text)",
            tokensIn,
            tokensOut,
            cost: 0,
          });
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      this.engine.finishAssignment(spec.assignmentId, false, {
        error: String((err as Error).message ?? err),
        result: finalText || undefined,
        tokensIn,
        tokensOut,
      });
    } finally {
      unsubscribe();
      await client.stop().catch(() => undefined);
      this.engine.emit("assignment.process_closed", `assignment:${spec.assignmentId}`, { toolCalls, tokensIn, tokensOut });
      this.running.delete(spec.assignmentId);
    }
  }
}
