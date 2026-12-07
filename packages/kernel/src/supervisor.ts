import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { BusyError, type Engine } from "@mastrapi/core";

function piCliPath(): string {
  // package exports "./rpc-entry" → dist/bundle/rpc-entry.js, the spawn target for RPC children
  return fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));
}

function processEnvTyped(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

export interface WorkerSpec {
  assignmentId: string;
  ticketId: string;
  user: string;
  channel: string;
  alias: string;
  prompt: string;
  timeoutMs: number;
}

/**
 * One pi RPC child process per assignment: cwd, session dir, and the
 * MASTRAPI_ATTR attribution env are isolated per worker (DESIGN §1/§3.1).
 */
export class Supervisor {
  private engine: Engine;
  private agentDir: string;
  private maxSlots: number;
  private running = new Set<string>();

  constructor(engine: Engine, agentDir: string, maxSlots = 4) {
    this.engine = engine;
    this.agentDir = agentDir;
    this.maxSlots = maxSlots;
  }

  get busyCount(): number {
    return this.running.size;
  }

  async launch(spec: WorkerSpec): Promise<void> {
    if (this.running.size >= this.maxSlots) {
      throw new BusyError(`worker slots full (${this.maxSlots})`);
    }
    this.running.add(spec.assignmentId);
    const cwd = join(this.engine.workersDir, spec.ticketId);
    const sessionDir = join(cwd, "session");
    mkdirSync(cwd, { recursive: true });
    const attribution = JSON.stringify({
      user: spec.user,
      channel: spec.channel,
      purpose: "worker",
      ticket: spec.ticketId,
      assignment: spec.assignmentId,
    });

    const client = new RpcClient({
      cliPath: piCliPath(),
      cwd,
      provider: "mastrapi",
      model: spec.alias,
      args: ["--session-dir", sessionDir],
      env: { ...processEnvTyped(), PI_CODING_AGENT_DIR: this.agentDir, MASTRAPI_ATTR: attribution },
    });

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
      client.promptAndWait(spec.prompt, undefined, spec.timeoutMs).then(() => resolve(), reject);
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
