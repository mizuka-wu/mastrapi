import { fileURLToPath } from "node:url";

/** quicksand-backed L1 execution: one VM per assignment, gateway-only network. */
export interface SandboxConfig {
  /** python 3.11+ with quick-sandbox installed */
  venvPy: string;
  /** absolute path to the saved worker VM (node + pi + git baked in) */
  image: string;
  /** quicksand workspace holding saves */
  workspace: string;
  gwPort: number;
  memory?: string;
  cpus?: number;
}

export function sandboxLauncherPath(): string {
  return fileURLToPath(new URL("../sandbox-launcher.mjs", import.meta.url));
}

export interface SandboxLaunchInput {
  hostTicketDir: string;
  timeoutMs: number;
  attribution: string;
}

/**
 * Spec handed to sandbox-launcher.mjs through env MASTRAPI_QS. Guest view:
 * ticket dir at /work (session + .agentdir inside), gateway on 10.0.2.101.
 */
export function sandboxSpec(cfg: SandboxConfig, input: SandboxLaunchInput): Record<string, unknown> {
  return {
    venvPy: cfg.venvPy,
    driverPy: fileURLToPath(new URL("../sandbox-driver.py", import.meta.url)),
    image: cfg.image,
    workspace: cfg.workspace,
    memory: cfg.memory ?? "1536M",
    cpus: cfg.cpus ?? 2,
    gwPort: cfg.gwPort,
    timeoutS: Math.ceil(input.timeoutMs / 1000),
    cwd: "/work",
    mounts: [[input.hostTicketDir, "/work"]],
    env: {
      PI_CODING_AGENT_DIR: "/work/.agentdir",
      MASTRAPI_ATTR: input.attribution,
    },
  };
}
