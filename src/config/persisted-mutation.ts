import type { OcxConfig } from "../types";
import { projectPersistedConfigMigrations } from "./persisted-projections";
import { readConfigFileSnapshot, type ConfigFileSnapshot } from "./diagnostics";
import { bumpGenerationForCooperatingConfigWrite, withConfigMutationLockSync } from "./mutation-lock";
import { assertConfigNotNewer } from "./newer-version";
import { ConfigWritePublishedError, persistConfigUnlocked, readRawConfigJson } from "./persist-unlocked";
import { pendingConfigDeletionKeys, projectConfigRebaseProvenance } from "./rebase-provenance";

export type PersistedConfigMutation<T> = {
  changed: boolean;
  value: T;
};

export type PersistedConfigMutationOutcome<T> =
  | { status: "committed" | "unchanged"; value: T }
  /** `lost`: this call read a usable file and it was gone by a later read, so it is not a first use. */
  | { status: "unavailable"; reason: "missing" | "invalid" | "conflict"; lost?: true };

/**
 * Throw the refusal the user has to read when a later build wrote the file. Also for a request that
 * changes something outside the file first, such as a remote host, and could not save the result.
 */
export function assertPersistedConfigNotNewer(): void {
  assertConfigNotNewer(readRawConfigJson());
}

/** The same for a scoped write that found no usable file. Every other reason stays with the caller. */
export function throwNewerVersionRefusal(outcome: PersistedConfigMutationOutcome<unknown>): void {
  if (outcome.status === "unavailable" && outcome.reason === "invalid") assertPersistedConfigNotNewer();
}

const CONFIG_MUTATION_MAX_REBASE_ATTEMPTS = 3;
let persistedConfigMutationBeforeCommitForTests: (() => void) | null = null;

/** Re-read authority inside ACL admission without starting another optional hardening flight. */
export function readConfigForAdmittedMutation(): OcxConfig {
  const { diagnostics } = readConfigFileSnapshot();
  if (diagnostics.source !== "file") throw new Error("config_unavailable");
  return diagnostics.config;
}

/** Test-only one-shot seam: inject a competing mutation after the first decision, before freshness revalidation. */
export function setPersistedConfigMutationBeforeCommitForTests(hook: (() => void) | null): void {
  persistedConfigMutationBeforeCommitForTests = hook;
}

function unavailableConfigMutationReason(snapshot: ConfigFileSnapshot): "missing" | "invalid" {
  return snapshot.diagnostics.source === "default" ? "missing" : "invalid";
}

/** A later read of a file this mutation already read once. Missing now means it was lost meanwhile. */
function unavailableAfterRead(snapshot: ConfigFileSnapshot): PersistedConfigMutationOutcome<never> {
  const reason = unavailableConfigMutationReason(snapshot);
  return { status: "unavailable", reason, ...(reason === "missing" ? { lost: true as const } : {}) };
}

/**
 * Patch a schema-valid on-disk config under the shared mutation lock. Cooperating writers are
 * serialized; the callback is rerun on the newest snapshot so observed direct byte changes rebase
 * and credential predicates are re-evaluated immediately before the atomic commit. A writer that
 * ignores the coordinator can still change bytes after the final check because the filesystem has
 * no portable conditional rename. Missing or malformed config always fails closed and is never
 * recreated from a prior snapshot.
 */
export function mutatePersistedConfig<T>(
  mutate: (config: OcxConfig) => PersistedConfigMutation<T>,
): PersistedConfigMutationOutcome<T> {
  // Avoid creating/opening the coordinator database for a read-path update that already knows
  // there is no valid config. The same check runs again under the transaction for authority.
  const observed = readConfigFileSnapshot();
  if (observed.diagnostics.source !== "file" || observed.raw === undefined) {
    return { status: "unavailable", reason: unavailableConfigMutationReason(observed) };
  }
  let published = false;
  try {
    return withConfigMutationLockSync(() => {
    let base = readConfigFileSnapshot();
    for (let attempt = 0; attempt < CONFIG_MUTATION_MAX_REBASE_ATTEMPTS; attempt += 1) {
      if (base.diagnostics.source !== "file" || base.raw === undefined) {
        return unavailableAfterRead(base);
      }

      const tentativeConfig = structuredClone(base.diagnostics.config);
      const tentative = mutate(tentativeConfig);
      if (!tentative.changed) return { status: "unchanged", value: tentative.value };

      const hook = persistedConfigMutationBeforeCommitForTests;
      persistedConfigMutationBeforeCommitForTests = null;
      hook?.();

      const latest = readConfigFileSnapshot();
      if (latest.diagnostics.source !== "file" || latest.raw === undefined) {
        return unavailableAfterRead(latest);
      }
      if (latest.raw !== base.raw) {
        base = latest;
        continue;
      }

      // Re-run against a fresh clone even when config bytes are unchanged: a Codex credential
      // generation lives in a separate file and may have changed at the injected seam.
      const confirmedConfig = structuredClone(latest.diagnostics.config);
      const confirmed = mutate(confirmedConfig);
      if (!confirmed.changed) return { status: "unchanged", value: confirmed.value };

      const commitBase = readConfigFileSnapshot();
      if (commitBase.diagnostics.source !== "file" || commitBase.raw === undefined) {
        return unavailableAfterRead(commitBase);
      }
      if (commitBase.raw !== latest.raw) {
        base = commitBase;
        continue;
      }

      const projected = projectPersistedConfigMigrations(
        commitBase.diagnostics.config,
        projectConfigRebaseProvenance(confirmedConfig),
      );
      const changed = persistConfigUnlocked(projected, {
        deleted: pendingConfigDeletionKeys(confirmedConfig),
        replaceEngine: confirmedConfig.engine !== commitBase.diagnostics.config.engine,
      });
      published = true;
      if (changed) bumpGenerationForCooperatingConfigWrite();
      return { status: "committed", value: confirmed.value };
    }
    return { status: "unavailable", reason: "conflict" };
    });
  } catch (error) {
    if (published) throw new ConfigWritePublishedError(error);
    throw error;
  }
}
