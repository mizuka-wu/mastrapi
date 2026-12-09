import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AliasConfig {
  /** Wire adapter; magpie/ollama/lmstudio/openai all speak openai-compatible. */
  provider?: "openai-compatible" | "anthropic";
  base: string;
  key: string;
  model: string;
  class: "s" | "m" | "l" | "xl";
  transport: "gateway" | "local" | "direct";
  cost_per_1k_in?: number;
  cost_per_1k_out?: number;
}

export interface GwConfig {
  port: number;
  default_alias: string;
  aliases: Record<string, AliasConfig>;
}

const DEFAULTS: GwConfig = {
  port: 3470,
  default_alias: "worker",
  aliases: {
    worker: {
      base: "http://127.0.0.1:3425/v1",
      key: "mastrapi-m1",
      model: "auto/deepseek-flash",
      class: "m",
      transport: "gateway",
    },
    local: {
      base: "http://127.0.0.1:8081/v1",
      key: "local",
      model: "local",
      class: "s",
      transport: "local",
    },
    router: {
      base: "http://127.0.0.1:3425/v1",
      key: "mastrapi-m1",
      model: "auto/deepseek-flash",
      class: "m",
      transport: "gateway",
    },
  },
};

function isAliasConfig(v: unknown): v is AliasConfig {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  if (o.provider !== undefined && o.provider !== "openai-compatible" && o.provider !== "anthropic") return false;
  return typeof o.base === "string" && typeof o.key === "string" && typeof o.model === "string"
    && (o.class === "s" || o.class === "m" || o.class === "l" || o.class === "xl")
    && (o.transport === "gateway" || o.transport === "local" || o.transport === "direct");
}

function parseGwConfig(text: string): GwConfig {
  const raw: unknown = JSON.parse(text);
  if (!raw || typeof raw !== "object") throw new Error("gw.json: not an object");
  const o = raw as Record<string, unknown>;
  if (typeof o.port !== "number" || typeof o.default_alias !== "string" || !o.aliases || typeof o.aliases !== "object") {
    throw new Error("gw.json: missing port/default_alias/aliases");
  }
  const aliases: Record<string, AliasConfig> = {};
  for (const [k, v] of Object.entries(o.aliases as Record<string, unknown>)) {
    if (!isAliasConfig(v)) throw new Error(`gw.json: bad alias ${k}`);
    aliases[k] = v;
  }
  return { port: o.port, default_alias: o.default_alias, aliases };
}

export function ensureGwConfig(path: string): GwConfig {
  if (existsSync(path)) {
    return parseGwConfig(readFileSync(path, "utf8"));
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(DEFAULTS, null, 2));
  return structuredClone(DEFAULTS);
}
