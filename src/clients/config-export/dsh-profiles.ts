import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isAbsoluteClientPath, ClientPathError } from "../client-path";
import type { ExportClientSpec, ExportContext, ManagedContribution, OpencodeLaunchEnv } from "./contracts";
import { OPENCODE_PROVIDER_ID } from "./constants";
import { singleFragment } from "./model-metadata";
import { buildDshClientConfig, buildDshContribution, summarizeDsh } from "./dsh";

/**
 * Where DSH 0.1.7+ reads provider routes: the `llm-pi-ai` row of a profile patch, a top-level YAML
 * list of loader rows.
 */
export const DSH_DESKTOP_PROFILE = "desktop";
export const DSH_TUI_PROFILE = "dsh-tui";
export const DSH_PROFILE_PROVIDER_PATH = ["[id=llm-pi-ai]", "config", "providers", OPENCODE_PROVIDER_ID] as const;

/** A profile patch DSH itself would load: a list whose every row is a mapping. */
export function dshProfilePatchEstablished(parsed: unknown): boolean {
  return Array.isArray(parsed)
    && parsed.every(row => typeof row === "object" && row !== null && !Array.isArray(row));
}

type DshClientId = "dsh" | "dsh-tui";

export function buildDshProfilePatchContribution(ctx: ExportContext, clientId: DshClientId = "dsh"): ManagedContribution {
  const doc = buildDshClientConfig(ctx);
  return singleFragment(clientId, DSH_PROFILE_PROVIDER_PATH, doc["llm-pi-ai"].providers[OPENCODE_PROVIDER_ID]);
}

/** DSH_HOME uses the raw nonblank value; trimming it would name a different path. */
export function dshHomeDir(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  const raw = env.DSH_HOME;
  if (raw === undefined || raw.trim().length === 0) return join(home, ".dsh");
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
  if (!isAbsoluteClientPath(raw)) {
    throw new ClientPathError(
      `DSH_HOME must be an absolute path or start with ~; "${raw}" depends on the working directory, `
      + "so opencodex and DSH would disagree about which settings file it names. Use a drive letter or UNC share on Windows.",
    );
  }
  // DSH calls node:path.resolve after tilde expansion. Preserve the raw value
  // for the decision above, then normalize the absolute spelling the same way
  // so both processes bind ownership and locks to one path string.
  return resolve(raw);
}

export function dshConfigPath(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  return join(dshHomeDir(env, home), "settings.yaml");
}

export function dshProfilePatchPath(
  env: OpencodeLaunchEnv = process.env,
  home: string = homedir(),
  profile: typeof DSH_DESKTOP_PROFILE | typeof DSH_TUI_PROFILE = DSH_DESKTOP_PROFILE,
): string {
  return join(dshHomeDir(env, home), "profiles", profile, "cordis.patch.yml");
}

export function dshExportSpec(id: DshClientId): ExportClientSpec {
  return {
    id,
    filename: "settings.yaml",
    destination: env => dshConfigPath(env),
    apiKeyEnv: "",
    exportHint: id === "dsh"
      ? "DSH uses a non-secret loopback bearer placeholder in settings.yaml; loopback needs no key."
      : "Use the DSH TUI integration for $DSH_HOME/profiles/dsh-tui/cordis.patch.yml. This settings.yaml export is for legacy hosts and one-time import. Loopback needs no key.",
    build: buildDshClientConfig,
    format: "yaml",
    summarize: summarizeDsh,
    buildContribution: id === "dsh" ? buildDshContribution : ctx => ({ ...buildDshContribution(ctx), clientId: id }),
    loopbackOnly: true,
  };
}
