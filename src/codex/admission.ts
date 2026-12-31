import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { getConfigDir, observeConfigGeneration, readConfigAdmissionSnapshot } from "../config";
import { inspectNativeCodexOwnership } from "../integrations/native/ownership-preflight";
import type { AdmissionSnapshot } from "./convergence-types";
import { codexIntegrationEnabled } from "./desired-state";
import { externalCodexModelProvider } from "./inject";
import { JOURNAL_PATH } from "./journal";
import {
  CODEX_MODELS_CACHE_PATH,
  CODEX_PROFILE_PATH,
  DEFAULT_CATALOG_PATH,
  getCodexHome,
  resolveCodexStateDbPath,
} from "./paths";

export type CodexAdmission =
  | { readonly kind: "admitted"; readonly snapshot: AdmissionSnapshot }
  | {
      readonly kind: "refused";
      readonly authority: "config" | "generation" | "service-home" | "external-provider";
      readonly message: string;
    };

/** Seams, not conveniences. */
export interface AdmissionDeps {
  readonly inspectOwnership?: typeof inspectNativeCodexOwnership;
}

/** Hash of a file's exact bytes, or a stable marker for absence. */
function contentIdentity(path: string): string {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 32);
  } catch {
    // Absence is EVIDENCE, not a hole. An absent journal and an unreadable one
    // are different states and must not collapse to the same identity.
    return existsSync(path) ? "unreadable" : "absent";
  }
}

/** Capture everything one Codex write decision depends on. */
export function admitCodexWrite(deps: AdmissionDeps = {}): CodexAdmission {
  const persisted = readConfigAdmissionSnapshot();
  const diagnostics = persisted.diagnostics;
  if (diagnostics.source !== "file") {
    return {
      kind: "refused",
      authority: "config",
      message: diagnostics.source === "default"
        ? "No config file exists to admit a Codex write from."
        : "The config file is malformed; refusing to write from it.",
    };
  }
  if (persisted.kind !== "read") {
    // Unreachable through the union today — `source: "file"` only comes from a
    // successful read — but stated rather than assumed, because the day that
    // stops being true this should refuse, not proceed with no digest.
    return {
      kind: "refused",
      authority: "config",
      message: "The config file could not be read as bytes; refusing to write from it.",
    };
  }

  const observed = observeConfigGeneration();
  if (observed.kind === "unavailable") {
    return {
      kind: "refused",
      authority: "generation",
      message: observed.reason === "busy"
        ? "The config coordinator is busy; the generation could not be read."
        : "The config generation exists but could not be read; refusing to guess it.",
    };
  }
  const generation = observed.kind === "absent"
    ? { present: false, value: 0 }
    : { present: true, value: observed.generation.value };

  const ownership = (deps.inspectOwnership ?? inspectNativeCodexOwnership)();
  if (ownership.ownership !== "owned") {
    return {
      kind: "refused",
      authority: "service-home",
      message: ownership.ownership === "foreign"
        ? `Refusing to write: ${ownership.reason}.`
        : `Refusing to write because ownership could not be proven: ${ownership.reason}.`,
    };
  }

  const codexHome = getCodexHome();
  const codexConfigPath = join(codexHome, "config.toml");
  let external: string | null = null;
  try {
    external = externalCodexModelProvider(readFileSync(codexConfigPath, "utf-8"));
  } catch {
    // No Codex config yet is not an external owner; it is simply nothing to read.
    external = null;
  }
  if (external) {
    return {
      kind: "refused",
      authority: "external-provider",
      message: `Codex config.toml is owned by an external model_provider (${external}).`,
    };
  }

  const config = diagnostics.config;
  const opencodexHome = getConfigDir();
  const integrationRecord = join(opencodexHome, "integrations", "codex.json");
  const historyDb = resolveCodexStateDbPath({ codexHome });

  const canonicalTargets = {
    codexHome,
    opencodexHome,
    config: codexConfigPath,
    profile: CODEX_PROFILE_PATH,
    catalog: DEFAULT_CATALOG_PATH,
    cache: CODEX_MODELS_CACHE_PATH,
    // The journal's own constant. Re-deriving it here is what made this field
    // watch a path nothing writes.
    journal: JOURNAL_PATH,
    integrationRecord,
    // Backups and rollouts are enumerated by their owners, not guessed here.
    catalogBackups: [] as readonly string[],
    historyDb,
    historyManifest: `${historyDb}.ocx-backup.json`,
    historyRollouts: [] as readonly string[],
  } as const;

  const snapshot: AdmissionSnapshot = {
    config,
    // The EXACT persisted bytes. Hashing the parsed object instead let a
    // whitespace-only rewrite pass unnoticed, which is precisely the
    // non-cooperating writer this comparison exists to catch.
    configDigest: persisted.contentSha256,
    intent: codexIntegrationEnabled(config) ? "on" : "off",
    generation,
    // Reached only when the projection above said `owned`; the other two states
    // have already refused. This is the observed value, not a placeholder.
    ownership: ownership.ownership,
    externalProvider: null,
    canonicalTargets,
    journalIdentity: contentIdentity(JOURNAL_PATH),
    provenanceIdentity: contentIdentity(integrationRecord),
    authoritySnapshotId: "",
  };

  return { kind: "admitted", snapshot: { ...snapshot, authoritySnapshotId: hashAuthority(snapshot) } };
}

/** Collapse the generation to one authority token. */
function generationAuthority(generation: AdmissionSnapshot["generation"]): string {
  const { present, value } = generation;
  if (!Number.isSafeInteger(value) || value < 0) {
    // NaN, Infinity, fractions, negatives and unsafe integers would otherwise
    // all quietly become "gen:0" — the one value that means "safe to proceed".
    throw new TypeError(`A config generation must be a non-negative safe integer, got ${String(value)}.`);
  }
  return present && value > 0 ? `gen:${value}` : "gen:0";
}

export function hashAuthority(snapshot: AdmissionSnapshot): string {
  return createHash("sha256")
    .update(JSON.stringify([
      snapshot.configDigest,
      snapshot.intent,
      generationAuthority(snapshot.generation),
      snapshot.ownership,
      snapshot.externalProvider,
      snapshot.canonicalTargets,
      snapshot.journalIdentity,
      snapshot.provenanceIdentity,
    ]))
    .digest("hex");
}

/** Test seam: prove the identity of a path the way admission does. */
export function admissionContentIdentityForTests(path: string): string {
  return contentIdentity(path);
}
