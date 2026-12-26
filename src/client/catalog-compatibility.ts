/**
 * #4207: a connected client reported `connected` with a present, freshly synced catalog while
 * its installed Codex CLI exited before making a request, because the hub's catalog contained a
 * reasoning level that CLI does not know:
 *
 *   failed to parse model_catalog_json ... unknown variant `max`,
 *   expected one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`
 *
 * The connection state answered a different question from the one the operator was asking. It
 * proved the hub was reachable and the credential worked; it never proved the selected local
 * runtime could consume what was downloaded. This module supplies the missing half, and the
 * connect path fails closed on it: an incompatible catalog is refused before it is written, so
 * the previous known-good file survives and no success is reported.
 *
 * A caller that can write an adjusted copy gets one (catalog-adjustment.ts, #10018), and tells the
 * user what differs. #4207 asked for exactly that or a refusal, and ruled out a silent rewrite.
 * Every other incompatible catalog is refused.
 */
import { loadBundledCatalogObservation, type ConfirmCatalogSelection } from "../codex/catalog/bundled";
import { adjustCatalogForCodex, catalogNames, readableCatalogRow, type CatalogAdjustment } from "./catalog-adjustment";
import { HubClientError } from "./hub-client";
import { catalogEffortCompatibility, codexSupportedReasoningEfforts, EVERY_KNOWN_EFFORT } from "../codex/catalog/effort";
import { recoverCodexRuntimeForCatalog, runtimeRecoveryResolved } from "../codex/runtime-recovery";
import type { RestoreRuntimeSelection } from "../codex/runtime";
import type { RawEntry } from "../codex/catalog/parsing";

export type ClientCatalogCompatibility =
  | { kind: "compatible" }
  /** The runtime ladder could not be observed, so incompatibility cannot be established. */
  | { kind: "unverified"; reason: string }
  | {
    kind: "incompatible";
    unsupportedEfforts: readonly string[];
    affectedModels: readonly string[];
  };

export interface CatalogCompatibilityDeps {
  /** Injected in tests; defaults to observing the selected local Codex runtime. */
  supportedEfforts?: () => ReadonlySet<string> | null;
  observedVersion?: () => string | null;
  /** Hub and Link use a separate read-only probe for status. */
  observeForWrite?: () => ReturnType<typeof loadBundledCatalogObservation>;
  recoverRuntime?: (accepts: (supported: ReadonlySet<string>, version: string | null) => boolean,
    onConfirmed?: (restore: RestoreRuntimeSelection) => void) => boolean;
}

/** State of the materialized client catalog file, as `ocx connect status` already reports it. */
export type ClientCatalogFileState = "present" | "missing" | "unsafe";

/**
 * Whether the selected local Codex runtime can consume the catalog that is *already on disk* —
 * a different question from the write-time gate, and the one #4207 was actually asking.
 *
 * The gate runs once, on bytes about to be written. It cannot speak for a file that predates it,
 * for a file written while the ladder was {@link ClientCatalogCompatibility} `unverified`, or for
 * a runtime that was swapped after the write. Those are exactly the states that kept reporting
 * `connected` while `codex exec` died on `unknown variant \`max\``.
 *
 * Only `ready` means ready. `unverified` is not `incompatible`: a client machine may legitimately
 * have no observable Codex CLI, and calling that an incompatibility would condemn a working
 * install on absent evidence — the same mistake the write-time gate refuses to make.
 */
export type ClientCatalogReadiness =
  | { kind: "ready" }
  | { kind: "unverified"; reason: string }
  | {
    kind: "incompatible";
    reason: string;
    unsupportedEfforts: readonly string[];
    affectedModels: readonly string[];
  };

function parseModels(body: string): RawEntry[] | null {
  try {
    const parsed = JSON.parse(body) as { models?: unknown };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return Array.isArray(parsed.models) ? parsed.models as RawEntry[] : [];
  } catch {
    return null;
  }
}

/**
 * Assess a downloaded catalog against the reasoning efforts the selected local Codex runtime
 * accepts. Unreadable bytes are reported as unverified rather than incompatible: the hub
 * client already rejects a malformed body, and inventing a second cause for it here would
 * repeat the mistake #4169 was filed for.
 */
export function assessClientCatalogCompatibility(
  body: string,
  deps: CatalogCompatibilityDeps = {},
): ClientCatalogCompatibility {
  const models = parseModels(body);
  if (!models) return { kind: "unverified", reason: "the downloaded catalog could not be read" };
  const observation = deps.supportedEfforts ? undefined
    : deps.observeForWrite?.() ?? loadBundledCatalogObservation({ persistSelection: false });
  const supported = deps.supportedEfforts ? deps.supportedEfforts() : codexSupportedReasoningEfforts(observation);
  const version = observation ? observation.observedVersion : deps.observedVersion?.() ?? null;
  const emptyCheck = catalogEffortCompatibility(models, new Set(), "0.138.0");
  if (emptyCheck.unsupportedEfforts.includes("")) {
    // Name the levels this Codex cannot use as well, so that one message holds both remedies.
    const { unsupportedEfforts, affectedModels } = supported ? catalogEffortCompatibility(models, supported, version) : emptyCheck;
    return { kind: "incompatible", unsupportedEfforts, affectedModels };
  }
  if (!supported) {
    return {
      kind: "unverified",
      reason: "the selected local Codex runtime did not report the reasoning levels it supports",
    };
  }
  const result = catalogEffortCompatibility(models, supported, version);
  if (result.compatible) return { kind: "compatible" };
  return {
    kind: "incompatible",
    unsupportedEfforts: result.unsupportedEfforts,
    affectedModels: result.affectedModels,
  };
}

const namedEfforts = (efforts: readonly string[]): string => catalogNames(efforts, "(missing or malformed)");

/**
 * Raised instead of writing an incompatible catalog. It names what the operator can do, because
 * "incompatible" alone cannot be acted on: a level this Codex does not know needs another Codex, and
 * a missing or malformed level list, which no Codex can read, needs a correction on the hub.
 */
export class ClientCatalogIncompatibleError extends Error {
  readonly unsupportedEfforts: readonly string[];
  readonly affectedModels: readonly string[];

  constructor(unsupportedEfforts: readonly string[], affectedModels: readonly string[]) {
    const models = catalogNames(affectedModels);
    super(
      `catalog_incompatible: the hub catalog uses reasoning ${unsupportedEfforts.length === 1 ? "level" : "levels"} `
      + `${namedEfforts(unsupportedEfforts)}, which the selected local Codex CLI rejects${models ? ` (${models})` : ""}. `
      + "The previous catalog was kept and nothing was changed."
      // No Codex version reads a missing or malformed level list, so an upgrade does not help there.
      + (unsupportedEfforts.includes("") ? " Correct or remove these models on the Hub, then run `ocx sync`, "
        + "or `ocx connect` if this machine is not connected yet." : "")
      + (unsupportedEfforts.some(Boolean) ? " Upgrade the Codex CLI to a "
        + "version that supports those levels, or point CODEX_CLI_PATH at one that does and run "
        + "`ocx sync`, then retry. `ocx doctor` reports which runtime is selected." : ""),
    );
    this.name = "ClientCatalogIncompatibleError";
    this.unsupportedEfforts = unsupportedEfforts;
    this.affectedModels = affectedModels;
  }
}

/**
 * Fail closed: refuse an incompatible catalog before anything is written. With `onAdjusted`, a
 * catalog with reasoning levels this Codex cannot use is not refused: the callback receives the bytes
 * to write instead. Another installed Codex that reads every level comes first. A row that no Codex can
 * read is left out before that question, so it neither blocks the others nor starts a search.
 */
export function assertClientCatalogCompatible(
  body: string,
  deps: CatalogCompatibilityDeps = {},
  onAdjusted?: (body: string, adjustment: CatalogAdjustment) => void,
): RestoreRuntimeSelection | undefined {
  // Keep the version paired with the rejected ladder. The probe must not replace a pin
  // before recovery snapshots it, and recovery cannot safely re-probe PATH or a shim.
  let incumbentVersion: string | null = null;
  let confirmSelection: ConfirmCatalogSelection | undefined;
  let judged: ReadonlySet<string> | null = null;
  const confirmFor = (written: string): RestoreRuntimeSelection | undefined => confirmSelection?.(observation => {
    const supported = codexSupportedReasoningEfforts(observation);
    return !!supported && catalogEffortCompatibility(parseModels(written)!, supported, observation.observedVersion).compatible;
  });
  const assessment = assessClientCatalogCompatibility(body, {
    supportedEfforts: () => {
      if (!deps.observeForWrite && deps.supportedEfforts) {
        const supported = deps.supportedEfforts();
        incumbentVersion = deps.observedVersion?.() ?? null;
        return judged = supported;
      }
      const observation = deps.observeForWrite?.() ?? loadBundledCatalogObservation({ persistSelection: "defer" });
      incumbentVersion = observation.observedVersion;
      confirmSelection = observation.confirmSelection;
      return judged = codexSupportedReasoningEfforts(observation);
    },
    observedVersion: () => incumbentVersion,
  });
  // Other consumers of the shared file may not inherit this invocation's CODEX_CLI_PATH.
  if (assessment.kind === "compatible") return confirmFor(body);
  if (assessment.kind !== "incompatible") {
    // Nothing is known about this Codex. Older ones cannot load a level they do not know, and a missing
    // level does less harm than a catalog that does not load.
    const doubtful = onAdjusted && catalogEffortCompatibility(parseModels(body) ?? [], EVERY_KNOWN_EFFORT, incumbentVersion);
    if (!doubtful || doubtful.compatible) return;
    const adjusted = adjustCatalogForCodex(body, null, incumbentVersion);
    if (!adjusted) throw new ClientCatalogIncompatibleError(doubtful.unsupportedEfforts, doubtful.affectedModels);
    onAdjusted(adjusted.body, adjusted.adjustment);
    return;
  }
  let restore: RestoreRuntimeSelection | undefined;
  const onConfirmed = (undo: RestoreRuntimeSelection) => { restore = undo; };
  const recover: CatalogCompatibilityDeps["recoverRuntime"] = deps.recoverRuntime ?? (deps.supportedEfforts ? undefined :
    (accepts => runtimeRecoveryResolved(recoverCodexRuntimeForCatalog(accepts, { incumbentVersion, onConfirmed }))));
  const all = parseModels(body) ?? [];
  const models = onAdjusted ? all.filter(readableCatalogRow) : all;
  const readsAll = (supported: ReadonlySet<string> | null, version: string | null) =>
    catalogEffortCompatibility(models, supported, version).compatible;
  let recoveredCopy: ReturnType<typeof adjustCatalogForCodex> | null;
  const recovered = models.length > 0 && !readsAll(judged, incumbentVersion) && recover?.((supported, version) => {
    if (!readsAll(supported, version)) return false;
    if (models.length === all.length) return true;
    // Recovery may persist a new selection. Prepare the copy before consenting to the switch.
    // All matching runtimes keep every readable row, so repeated probes can reuse these bytes.
    if (recoveredCopy === undefined) {
      try {
        recoveredCopy = adjustCatalogForCodex(body, supported, version) ?? null;
      } catch (error) {
        if (!(error instanceof HubClientError) || error.code !== "body_too_large") throw error;
        // The incumbent can still fit by removing levels that this candidate would keep.
        recoveredCopy = null;
      }
    }
    return recoveredCopy !== null;
  }, onConfirmed);
  if (recovered && models.length === all.length) return restore;
  const adjusted = recovered ? recoveredCopy : onAdjusted && adjustCatalogForCodex(body, judged, incumbentVersion);
  if (onAdjusted && adjusted) {
    onAdjusted(adjusted.body, adjusted.adjustment);
    return recovered ? restore : judged ? confirmFor(adjusted.body) : undefined;
  }
  throw new ClientCatalogIncompatibleError(assessment.unsupportedEfforts, assessment.affectedModels);
}

/**
 * Why an already-installed incompatible catalog does not reuse the refusal message above:
 * nothing was kept back. The unusable bytes are the ones Codex will read on its next launch,
 * so "the previous catalog was kept" would be false. The remedies are the same, because
 * the operator's options do not depend on when the file arrived.
 */
function installedCatalogRejectionReason(
  unsupportedEfforts: readonly string[],
  affectedModels: readonly string[],
): string {
  const models = catalogNames(affectedModels);
  return `the installed catalog uses reasoning ${unsupportedEfforts.length === 1 ? "level" : "levels"} `
    + `${namedEfforts(unsupportedEfforts)}, which the selected local Codex CLI rejects`
    + `${models ? ` (${models})` : ""}. Codex exits before its first request until `
    + [
      unsupportedEfforts.includes("") && "these models are corrected or removed on the Hub and `ocx sync` is run",
      unsupportedEfforts.some(Boolean) && "the CLI is upgraded to a version that supports those levels, or CODEX_CLI_PATH "
        + "points at one that does and `ocx sync` is run",
    ].filter(Boolean).join(", and until ")
    + ". `ocx doctor` reports which runtime is selected.";
}

/**
 * Assess the catalog this machine has already installed, so a surface can stop calling a
 * connection ready when the local runtime cannot launch against it.
 *
 * `body` is the file's bytes, or `null` when they could not be read; `file` is the state the
 * caller already established by stat. Neither non-present file state is an incompatibility: an
 * absent or non-regular catalog is a different fault, and this function only ever claims an
 * incompatibility it has proven.
 */
export function inspectClientCatalogReadiness(
  file: ClientCatalogFileState,
  body: string | null,
  deps: CatalogCompatibilityDeps = {},
): ClientCatalogReadiness {
  if (file === "missing") {
    return { kind: "unverified", reason: "no catalog is installed for the local Codex CLI to read" };
  }
  if (file === "unsafe") {
    return { kind: "unverified", reason: "the catalog path is not a regular file, so its bytes were not read" };
  }
  if (body === null) return { kind: "unverified", reason: "the installed catalog could not be read" };
  const assessment = assessClientCatalogCompatibility(body, deps);
  if (assessment.kind === "compatible") return { kind: "ready" };
  if (assessment.kind === "unverified") {
    // assessClientCatalogCompatibility words its parse failure for bytes that have just been
    // downloaded. These bytes are already installed, so blaming a download would send the
    // operator to the wrong place; name the file that is actually unusable.
    return parseModels(body) === null
      ? { kind: "unverified", reason: "the installed catalog is not readable JSON, so the local Codex CLI cannot parse it either" }
      : assessment;
  }
  return {
    kind: "incompatible",
    reason: installedCatalogRejectionReason(assessment.unsupportedEfforts, assessment.affectedModels),
    unsupportedEfforts: assessment.unsupportedEfforts,
    affectedModels: assessment.affectedModels,
  };
}
