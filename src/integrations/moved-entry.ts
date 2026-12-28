/**
 * Whether an entry that is gone from a client's file sits in another file the same client reads.
 *
 * Kilo and OpenCode merge several global files, and renaming one, for example to its .jsonc form, takes our entry along.
 * The ownership record is the only trace of it then, so it stays until the entry is gone from there too.
 */
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { KILO_CONFIG_CANDIDATES, kiloCandidatePath, kiloHomeDir } from "../clients/config-export";
import { OPENCODE_PROVIDER_ID } from "../clients/config-export/constants";
import { loadTarget, parseConfig, PARSE_FAILED, type IntegrationIO } from "./config-io";
import { readPath } from "./merge";
import type { IntegrationClientId } from "./registry";

const OPENCODE_GLOBAL_FILES = ["config.json", "opencode.json", "opencode.jsonc"] as const;

/**
 * Whether a document still names the address "baseUrl", in one of the ways the exporters write it.
 *
 * A record finds an entry by names the person can change, such as a provider key or the display name of a Droid row. An
 * entry they renamed looks removed then, and still sends the client to the proxy.
 */
export function namesProxy(document: unknown, baseUrl: string): boolean {
  const origin = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const addresses = new Set([origin, `${origin}/v1`, `${origin}/v1/chat/completions`]);
  // A set keeps what it was given once, and iterates over what is added meanwhile. A YAML alias can lead back to its own value.
  const values = new Set<unknown>([document]);
  for (const value of values) {
    if (typeof value === "string" && addresses.has(value.trim().replace(/\/+$/, ""))) return true;
    if (typeof value === "object" && value !== null) for (const inner of Object.values(value)) values.add(inner);
  }
  return false;
}

/** The reason to keep the ownership, or null when no other file can hold the entry. A file that cannot be read can. */
export function movedEntryRefusal(input: {
  clientId: IntegrationClientId;
  io: IntegrationIO;
  configPath: string;
  baseUrl: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}): string | null {
  const { clientId, io, configPath } = input;
  const kiloHome = () => kiloHomeDir(input.env ?? process.env, input.home ?? homedir());
  const files = clientId === "kilo" ? KILO_CONFIG_CANDIDATES.map(name => kiloCandidatePath(kiloHome(), name))
    : clientId === "opencode" ? OPENCODE_GLOBAL_FILES.map(name => join(dirname(configPath), name)) : [];
  for (const path of files) {
    if (path === configPath) continue;
    const loaded = loadTarget(io, path);
    const parsed = loaded.ok ? parseConfig(loaded.before, "json", { jsonc: true }) : PARSE_FAILED;
    if (parsed === PARSE_FAILED) {
      return `${configPath} no longer holds the opencodex entry, but ${path} cannot be read and may hold it. Repair or remove that file and try again`;
    }
    if (["provider", "providers"].some(key => readPath(parsed, [key, OPENCODE_PROVIDER_ID]) !== undefined) || namesProxy(parsed, input.baseUrl)) {
      return `${configPath} no longer holds the opencodex entry, but ${path} has one. Remove it there and try again`;
    }
  }
  return null;
}
