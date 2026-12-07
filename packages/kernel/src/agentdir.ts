import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Materializes the pi agent dir pointing at the mastrapi gateway.
 * Attribution rides on the request header; the per-worker child resolves
 * $MASTRAPI_ATTR from its own process env (set by the Supervisor).
 */
export function materializeAgentDir(stateDir: string, gwPort: number, aliases: string[]): string {
  const dir = join(stateDir, "pi-agent");
  mkdirSync(dir, { recursive: true });
  const models = {
    $schema: "https://pi.dev/schemas/models.schema.json",
    providers: {
      mastrapi: {
        baseUrl: `http://127.0.0.1:${gwPort}/v1`,
        api: "openai-completions",
        apiKey: "mastrapi",
        headers: { "X-Mastrap-Attribution": "$MASTRAPI_ATTR" },
        models: aliases.map((id) => ({
          id,
          name: `mastrapi:${id}`,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 131072,
          maxTokens: 8192,
        })),
      },
    },
  };
  writeFileSync(join(dir, "models.json"), JSON.stringify(models, null, 2));
  const settings = {
    defaultProvider: "mastrapi",
    defaultModel: aliases.includes("worker") ? "worker" : (aliases[0] ?? "worker"),
  };
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings, null, 2));
  return dir;
}
