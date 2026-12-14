/** Usage-shape diagnostic JSONL. Enable with `ocx debug usage on` or OPENCODEX_USAGE_DEBUG=1. */

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chmodIfDrifted, getConfigDir } from "../config";
import { DEBUG_ENV } from "../lib/debug-settings";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import type { DebugLogEntry } from "../lib/debug-log-buffer";
import { redactSecretString, redactSecrets } from "../lib/redact";
import type { OcxUsage } from "../types";

export const USAGE_DEBUG_ENV = DEBUG_ENV.usage;
export { isUsageDebugEnabled } from "../lib/debug-settings";
export const USAGE_DEBUG_BODY_SAMPLE_BYTES = 2048;
export const USAGE_DEBUG_MAX_LINES = 200;
export const USAGE_DEBUG_KEEP_LINES = 100;

export type UsageDebugBodyKind = "sse" | "json" | "other" | "none";

export interface UsageDebugRecord {
  ts: number;
  requestId: string;
  provider: string;
  model: string;
  upstreamContentType: string | null;
  upstreamStatus: number;
  bodyKind: UsageDebugBodyKind;
  bodySample: string;
  extractedUsage: OcxUsage | null;
}

export function usageDebugPath(): string {
  return join(getConfigDir(), "usage-debug.jsonl");
}

export function truncateForDebug(text: string, max = USAGE_DEBUG_BODY_SAMPLE_BYTES): string {
  const redacted = redactSecretString(text);
  if (redacted.length <= max) return redacted;
  const cut = redacted.slice(0, max);
  const remaining = redacted.length - max;
  return `${cut}... [+${remaining} more]`;
}

function ensureUsageDebugDir(): void {
  const dir = getConfigDir();
  recordOwnedConfigPath(dir, usageDebugPath());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodIfDrifted(dir, 0o700); } catch { /* best-effort */ }
}

function trimRollingFile(path: string): void {
  const text = readFileSync(path, "utf-8");
  const lines = text.split(/\r?\n/).filter(line => line.length > 0);
  if (lines.length <= USAGE_DEBUG_MAX_LINES) return;
  const kept = lines.slice(-USAGE_DEBUG_KEEP_LINES).join("\n") + "\n";
  writeFileSync(path, kept, { encoding: "utf-8", mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best-effort */ }
}

export function appendUsageDebug(record: UsageDebugRecord): void {
  try {
    ensureUsageDebugDir();
    const path = usageDebugPath();
    const safeRecord = redactSecrets(record) as UsageDebugRecord;
    appendFileSync(path, `${JSON.stringify(safeRecord)}\n`, { encoding: "utf-8", mode: 0o600 });
    try { chmodSync(path, 0o600); } catch { /* best-effort */ }
    if (existsSync(path)) trimRollingFile(path);
  } catch {
    /* debug capture must never break the proxy */
  }
}

/** Tail usage-debug.jsonl for GUI / management API (same shape as provider debug buffer). */
export function getUsageDebugLogEntries(options?: { after?: number; limit?: number }): DebugLogEntry[] {
  const after = options?.after ?? 0;
  const limit = options?.limit ?? 500;
  try {
    const content = readFileSync(usageDebugPath(), "utf8");
    const entries: DebugLogEntry[] = [];
    let seq = 0;
    for (const line of content.split(/\r?\n/).filter(Boolean)) {
      seq += 1;
      if (after > 0 && seq <= after) continue;
      try {
        const record = JSON.parse(line) as UsageDebugRecord;
        const at = typeof record.ts === "number" ? record.ts : 0;
        entries.push({ seq, at, line });
      } catch {
        entries.push({ seq, at: 0, line });
      }
    }
    if (entries.length <= limit) return entries;
    return entries.slice(-limit);
  } catch {
    return [];
  }
}
