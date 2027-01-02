import { statSync } from "node:fs";
import { readConfigDiagnostics } from "../../config/diagnostics";
import { rebaseAdoptedKeys } from "../../config/live-reconcile";
import { getConfigPath } from "../../config/paths";
import { mutatePersistedConfig, throwNewerVersionRefusal } from "../../config/persisted-mutation";
import { clearConfigTopLevelDeletionIntent } from "../../config/rebase-provenance";
import type {
  EngineSelection,
  EngineSelectionResponse,
  ManagementErrorEnvelope,
  SystemHealthResponse,
} from "../../generated/contracts";
import { engineRefusal, resolveEngineSelection } from "../../runtime/engine-selection";
import { homeLeaseSnapshot } from "../../runtime/home-lease";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";

type EngineDiagnosticsFields = Pick<SystemHealthResponse, "engineSelection" | "engineSelectionUnavailable">;

let lastRead: { key: string; requested?: string } | undefined;

// A CLI edit can precede the next live-config reconciliation. Polling reads only metadata
// until the file changes. Never keep the rest of the config in this cache.
function persistedRequest(): string | undefined | null {
  const path = getConfigPath();
  try {
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile()) return null;
    const key = JSON.stringify([path, ...[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)]);
    if (lastRead?.key === key) return lastRead.requested;
    const { source, config } = readConfigDiagnostics({ passive: true });
    if (source !== "file") return null;
    lastRead = { key, requested: config.engine };
    return config.engine;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}

export function engineDiagnostics(lease: ReturnType<typeof homeLeaseSnapshot>): EngineDiagnosticsFields {
  const requested = persistedRequest();
  if (requested === null) return { engineSelectionUnavailable: true };
  const selection = resolveEngineSelection(requested, !!lease.engineSwitchBlocked);
  // Keep even pathological hand edits below the signed discovery response budget (256 KiB).
  if (selection.requested.length > 4096) {
    return { engineSelection: { ...selection, requested: selection.requested.slice(0, 4096) + "…", requestedTruncated: true } };
  }
  return { engineSelection: selection };
}

export function checkEngineSetting(body: Record<string, unknown>): EngineSelection | Response {
  if (typeof body.engine !== "string") {
    return jsonResponse({ error: "engine must be a string" } satisfies ManagementErrorEnvelope, 400);
  }
  const selection = resolveEngineSelection(body.engine, !!homeLeaseSnapshot().engineSwitchBlocked);
  const refusal = engineRefusal(selection);
  if (refusal) return jsonResponse(refusal, 409);
  if (Object.keys(body).length !== 1) {
    return jsonResponse({ error: "Set engine separately from other settings." } satisfies ManagementErrorEnvelope, 400);
  }

  return selection;
}

export function putEngineSetting(config: OcxConfig, body: Record<string, unknown>): Response {
  // Recheck the live lease after waiting for the config directory.
  const selection = checkEngineSetting(body);
  if (selection instanceof Response) return selection;

  const outcome = mutatePersistedConfig(current => {
    const changed = current.engine !== selection.requested;
    current.engine = selection.requested;
    return { changed, value: current.engine };
  });
  throwNewerVersionRefusal(outcome);
  if (outcome.status === "unavailable") {
    return jsonResponse(
      { error: "Could not update engine in config.json", code: "config_unavailable" } satisfies ManagementErrorEnvelope,
      409,
    );
  }
  config.engine = outcome.value;
  clearConfigTopLevelDeletionIntent(config, ["engine"]);
  rebaseAdoptedKeys(config, ["engine"]);
  return jsonResponse({ ok: true, engineSelection: selection } satisfies EngineSelectionResponse);
}
