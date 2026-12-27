import { redactSecretString } from "../lib/redact";
import type { OcxConfig } from "../types";
import { configDiagnosticsFromRaw, mergeConfigDefaults } from "./diagnostics";
import { asNewerConfigView, ConfigNewerVersionError, readOnlyViewOfNewerConfigAllowed, runningConfig, type NewerConfigVersion } from "./newer-version";
import { configSchema } from "./schema/config-schema";
import { ignoreUnknownConfigFields } from "./unknown-config-fields";

type ConfigRecord = Record<string, unknown>;

/** Remove the setting, or the one provider row, that an issue is about. */
function removeUnreadable(document: ConfigRecord, [key, row]: readonly PropertyKey[]): boolean {
  if (typeof key !== "string" || !Object.hasOwn(document, key)) return false;
  const rows = document[key];
  if (key === "providers" && typeof row === "string" && rows && typeof rows === "object" && !Array.isArray(rows)) {
    // The schema hides a name shaped like a secret, because its issues are printed. One row can raise
    // several issues, and the first one removes it.
    const names = Object.keys(rows).filter(name => name === row || redactSecretString(name) === row);
    for (const name of names) delete (rows as ConfigRecord)[name];
    return names.length > 0;
  }
  return delete document[key];
}

/**
 * The settings of a newer file this build understands, with defaults for the others. A version is
 * raised because the format changed, so the listener, the role and the integration switches must be
 * readable beside a provider row that is not. Whether this machine is a connected client is not decided
 * here: `readClientConnectionState` reads that from the file and refuses a link it cannot verify.
 */
export function readableNewerConfig(parsed: object, newer: NewerConfigVersion): OcxConfig | null {
  const document = { ...structuredClone(parsed), [newer.field]: newer.supported } as ConfigRecord;
  ignoreUnknownConfigFields(document, () => {});
  for (;;) {
    const view = configDiagnosticsFromRaw(JSON.stringify(document), { warn: () => {} });
    if (view.source === "file" || view.salvaged) return view.config;
    const issues = configSchema.safeParse(mergeConfigDefaults(document)).error?.issues ?? [];
    // Every pass removes something, so the loop ends.
    if (issues.filter(issue => removeUnreadable(document, issue.path)).length === 0) return null;
  }
}

/**
 * What `loadConfig` answers for a file from a later build: the config a running server already has,
 * the readable part for a teardown or update command, and otherwise the refusal. A config returned
 * here can never be saved.
 */
export function newerConfigView(parsed: object, newer: NewerConfigVersion, configPath: string): OcxConfig {
  const refusal = new ConfigNewerVersionError(newer, configPath);
  const live = runningConfig(configPath);
  if (live) {
    // A live config can hold a value that cannot be cloned, such as an injected fetch.
    let copy: OcxConfig;
    try { copy = structuredClone(live); } catch { copy = { ...live }; }
    return asNewerConfigView(copy, refusal);
  }
  const readable = readOnlyViewOfNewerConfigAllowed() ? readableNewerConfig(parsed, newer) : null;
  if (readable) return asNewerConfigView(readable, refusal);
  throw refusal;
}
