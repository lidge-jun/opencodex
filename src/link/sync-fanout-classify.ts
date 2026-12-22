import { compareStrictSemver, parseStrictSemver } from "../lib/strict-semver";
import { ROUTE_OVERWRITE_MIN_CHILD_VERSION } from "./remote-windows";
import { OPTIONAL_CLIENT_WARNINGS_MARKER, OPTIONAL_CLIENT_WARNINGS_REASON } from "./route-sync-warnings";

/**
 * Home-side classification of a pinned Child sync (moved from src/cli/sync-fanout.ts so the Link engine can use it
 * without importing src/cli). Pure: imports only the strict semver parser and pure constants.
 */
export const REMOTE_LINK_SYNC_MESSAGE = "Remote Link Home catalog synchronized.";
export const STALE_REMOTE_CATALOG_MESSAGE = "Home unavailable; retained and applied the last-known-good remote catalog (stale).";
/**
 * Printed alone on stderr by a restarting pinned sync whose SSH Codex app-server was not idle, so no signal was sent.
 * An older Home ignores it and reports the restart as requested, which is what it reported before the Child checked.
 */
export const RESTART_WITHHELD_MARKER = "ocx-fanout:restart-withheld:codex-busy";

/**
 * executable is present only when a restarting pinned sync reported that it selected ocx-child, which ignores the
 * restart flags. restartWithheld is present only when a synced restarting pinned sync printed
 * RESTART_WITHHELD_MARKER. Callers building ocx.sync.fanout/1 output must drop both.
 */
export type ChildVerdict = { state: "synced" | "skipped" | "failed"; reason: string | null; executable?: "ocx-child"; restartWithheld?: true };
const failure = (reason: string): ChildVerdict => ({ state: "failed", reason });
const skipped = (reason: string): ChildVerdict => ({ state: "skipped", reason });
const minimum = parseStrictSemver("2.93.0")!;
const SELECTED_KIND = "ocx-fanout:selected-kind:";

/** Operator guidance for a skipped pinned sync (moved from src/cli/sync-fanout.ts so the Link job runners can use it). */
export function childSkipHint(reason: string | null, alias: string): string {
  if (reason === "child-ocx-lacks-expect-link") return `Update OpenCodex on ${alias} to >= 2.93.0 using the installer that owns its selected ocx. For Desktop on headless Windows, use Check for Updates in the signed-in Desktop tray.`;
  if (reason === "child-ocx-lacks-overwrite") return `Update OpenCodex on ${alias} to >= ${ROUTE_OVERWRITE_MIN_CHILD_VERSION} to sync with --overwrite-conflict, or sync without it.`;
  if (reason === "child-ephemeral-no-overwrite") return `${alias} runs the ephemeral ocx-child, which has no route intent to overwrite; sync without --overwrite-conflict.`;
  if (reason === "child-updating") return "Wait for the Child update to finish, then retry sync.";
  if (reason === "child-link-mismatch:pending_operation" || reason === "child-link-mismatch:disconnect_pending") return "Wait for the Child's link operation to finish, then check its link and retry sync.";
  if (reason === "child-link-mismatch:disconnected" || reason === "child-link-mismatch:other_link") return "Please re-link this Child to this Home, then retry sync.";
  if (reason?.startsWith("child-link-mismatch")) return "Check the Child's Remote Link connection and re-link it to this Home if needed, then retry sync.";
  if (reason === "child-ocx-version-unknown") return "Check the Child's selected OpenCodex installation and version, then retry sync.";
  if (reason === "child-platform-unsupported") return "Check the Child's platform and Remote Link setup before retrying sync.";
  return "Check the Child's sync status and retry sync.";
}

export function parseOcxVersion(output: string): string | null {
  const version = output.trim().replace(/^opencodex /, "");
  return parseStrictSemver(version) ? version : null;
}

export function classifyVersionProbe(output: string): "child-ocx-version-unknown" | "child-ocx-lacks-expect-link" | null {
  const version = parseOcxVersion(output);
  if (!version) return "child-ocx-version-unknown";
  return compareStrictSemver(parseStrictSemver(version)!, minimum) < 0 ? "child-ocx-lacks-expect-link" : null;
}

const mismatchReasons = new Set(["disconnected", "invalid_state", "disconnect_pending", "pending_operation", "hub_client", "link_client", "other_link", "other_key"]);

function validDocument(value: unknown): "synced" | "stale" | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keysAre = (object: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
  if (!keysAre(v, ["schema", "home", "fanout", "children"])) return null;
  if (v.schema !== "ocx.sync.fanout/1" || !v.home || typeof v.home !== "object" || Array.isArray(v.home)
      || !v.fanout || typeof v.fanout !== "object" || Array.isArray(v.fanout) || !Array.isArray(v.children)) return null;
  const home = v.home as Record<string, unknown>, fanout = v.fanout as Record<string, unknown>;
  if (!keysAre(home, ["state", "exit"]) || !keysAre(fanout, ["state", "reason"])) return null;
  if (home.exit !== 0 || (home.state !== "synced" && home.state !== "stale")) return null;
  if (fanout.state !== "not-applicable" || fanout.reason !== null || v.children.length !== 0) return null;
  return home.state;
}

/**
 * expectSelectedKind: only a restarting pinned sync asks its script to print ocx-fanout:selected-kind. Every other
 * caller leaves it false, and then a selected-kind line in remote stderr is ignored exactly like any other noise.
 */
export function classifySyncResult(result: { code: number; stdout: string; stderr: string }, options: { expectSelectedKind?: boolean } = {}): ChildVerdict {
  const { code, stdout, stderr } = result;
  if (code === 255) return failure("ssh-failed");
  if (code === 127) return failure("child-ocx-not-found");
  if (code === 126) return failure("child-ocx-not-contained");
  if (code === 125) return skipped("child-platform-unsupported");
  const lines = stderr.split(/\r?\n/);
  const last = stderr.trimEnd().split(/\r?\n/).at(-1);
  if (code === 121) {
    if (last === "ocx-fanout:child-ocx-lacks-overwrite" || last === "ocx-fanout:child-ephemeral-no-overwrite") return skipped(last.slice("ocx-fanout:".length));
    if (last === "ocx-fanout:child-ocx-lacks-expect-link") return skipped("child-ocx-lacks-expect-link");
    if (last === "ocx-fanout:child-ocx-version-unknown") return skipped("child-ocx-version-unknown");
    return failure("child-sync-failed");
  }
  const markers = lines.map(line => /^ocx-fanout:selected:(.+)$/.exec(line)).filter(match => match !== null);
  if (markers.length !== 1 || !parseStrictSemver(markers[0]![1]!)) return failure("child-output-invalid");
  // Requested only: at most one selected-kind line, after the selection marker, naming ocx-child (the restart was ignored).
  const selectedAt = lines.findIndex(line => line.startsWith("ocx-fanout:selected:"));
  const kinds = options.expectSelectedKind !== true ? []
    : lines.flatMap((line, index) => line.startsWith(SELECTED_KIND) ? [{ index, value: line.slice(SELECTED_KIND.length) }] : []);
  if (kinds.length > 1 || (kinds.length === 1 && (kinds[0]!.value !== "ocx-child" || kinds[0]!.index < selectedAt))) return failure("child-output-invalid");
  const kind = (verdict: ChildVerdict): ChildVerdict => kinds.length === 1 ? { ...verdict, executable: "ocx-child" } : verdict;
  // A synced Child whose only route problems were optional clients says so with one exact line.
  const synced: ChildVerdict = { state: "synced", reason: lines.includes(OPTIONAL_CLIENT_WARNINGS_MARKER) ? OPTIONAL_CLIENT_WARNINGS_REASON : null,
    ...(options.expectSelectedKind === true && lines.includes(RESTART_WITHHELD_MARKER) ? { restartWithheld: true as const } : {}) };
  const outputLines = stdout.split(/\r?\n/);
  const delimiters = outputLines.flatMap((line, index) => line === "ocx-fanout:stdout-begin" ? [index] : []);
  if (delimiters.length !== 1) return failure("child-output-invalid");
  if (code === 5) {
    try {
      const detail: unknown = JSON.parse(last ?? "");
      if (detail && typeof detail === "object" && "phase" in detail && detail.phase === "child_link_mismatch"
          && "reason" in detail && typeof detail.reason === "string" && mismatchReasons.has(detail.reason)) return kind(skipped(`child-link-mismatch:${detail.reason}`));
    } catch { /* The generic mismatch is the only safe fallback. */ }
    return kind(skipped("child-link-mismatch"));
  }
  if (code === 7) return kind(skipped("child-updating"));
  if (code !== 0) return kind(failure("child-sync-failed"));
  const text = outputLines.slice(delimiters[0]! + 1).join("\n").trim();
  if (text.startsWith("{")) {
    try {
      const state = validDocument(JSON.parse(text));
      if (state === "synced") return kind(synced);
      if (state === "stale") return kind(failure("child-catalog-stale"));
    } catch { /* Reject invalid or multiple JSON documents. */ }
    return kind(failure("child-output-invalid"));
  }
  if (text.includes(STALE_REMOTE_CATALOG_MESSAGE)) return kind(failure("child-catalog-stale"));
  if (text.includes(REMOTE_LINK_SYNC_MESSAGE)) return kind(synced);
  return kind(failure("child-output-invalid"));
}

