/** Lightweight in-flight breadcrumb for sidecar work (web-search / vision), read by crash-guard. */
let inFlight = 0;
let lastLabel = "";
let lastEnterAt = 0;

export function sidecarEnter(label: string): () => void {
  inFlight++;
  lastLabel = truncateRetainedUtf8(label, MAX_DIAGNOSTIC_VALUE_BYTES);
  lastEnterAt = Date.now();
  let exited = false;
  return () => {
    if (exited) return;
    exited = true;
    if (inFlight > 0) inFlight--;
  };
}

export function sidecarBreadcrumb(): { inFlight: number; lastLabel: string; sinceMs: number } {
  return {
    inFlight,
    lastLabel,
    sinceMs: lastEnterAt ? Date.now() - lastEnterAt : 0,
  };
}

let lastActivity = "";
let lastActivityAt = 0;

export function markActivity(note: string): void {
  lastActivity = truncateRetainedUtf8(note, MAX_DIAGNOSTIC_VALUE_BYTES);
  lastActivityAt = Date.now();
}

export function activityBreadcrumb(): { note: string; sinceMs: number } {
  return { note: lastActivity, sinceMs: lastActivityAt ? Date.now() - lastActivityAt : 0 };
}
import { truncateRetainedUtf8 } from "./admission";

const MAX_DIAGNOSTIC_VALUE_BYTES = 8 * 1024;
