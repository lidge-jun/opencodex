import type { OcxConfig } from "../types";
import { configDiagnosticsFromRaw } from "./diagnostics";
import { ConfigNewerVersionError, readOnlyViewOfNewerConfigAllowed, runningConfig, type NewerConfigVersion } from "./newer-version";

/**
 * What `loadConfig` answers for a file from a later build: the config a running server already has,
 * the readable part for a teardown or update command, and otherwise the refusal. Never defaults.
 */
export function newerConfigView(parsed: object, newer: NewerConfigVersion, configPath: string): OcxConfig {
  const live = runningConfig(configPath);
  if (live) {
    // A live config can hold a value that cannot be cloned, such as an injected fetch.
    try { return structuredClone(live); } catch { return { ...live }; }
  }
  if (readOnlyViewOfNewerConfigAllowed()) {
    const view = configDiagnosticsFromRaw(JSON.stringify({ ...parsed, [newer.field]: newer.supported }), { warn: () => {} });
    if (view.source === "file" || view.salvaged) return view.config;
  }
  throw new ConfigNewerVersionError(newer, configPath);
}
