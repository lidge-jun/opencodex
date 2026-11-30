import { createHash } from "node:crypto";
import { parseHttpDate } from "../lib/http-date";
import type { OcxConfig } from "../types";
import type { AdvisorSettings } from "./settings";

export const ADVISOR_FAILURE_BACKOFF_MS = 60 * 60_000;
const MAX_FAILURES = 512;

/** The proxy can supply a two-second client retry hint even on an unhinted provider 429. */
export function advisorBackoffMs(retryAfter: string | null, now: number): number {
  const value = retryAfter?.trim() ?? "";
  const delay = /^\d+$/.test(value)
    ? Math.min(Number(value) * 1_000, Number.MAX_SAFE_INTEGER - now)
    : (parseHttpDate(value, now, { legacy: true }) ?? now) - now;
  return Math.max(ADVISOR_FAILURE_BACKOFF_MS, delay);
}

type Config = Pick<OcxConfig, "advisor">;
type FailureTable = { settings: Config["advisor"]; deadlines: Map<string, number> };
const byConfig = new WeakMap<Config, FailureTable>();

/** Bind a dispatch to the settings generation that sent it, even if a management edit races its result. */
export function advisorFailureScope(owner: Config, config: Config, task: string | undefined, caller: string, settings: AdvisorSettings) {
  let table = byConfig.get(owner);
  if (!table || table.settings !== config.advisor) {
    table = { settings: config.advisor, deadlines: new Map() };
    byConfig.set(owner, table);
  }
  const { deadlines } = table;
  const key = createHash("sha256").update(JSON.stringify([task, caller, settings.model, settings.effort, settings.contextMode, settings.policy])).digest("hex");
  return {
    paused(now: number): boolean {
      const until = deadlines.get(key);
      if (until === undefined) return false;
      if (until > now) return true;
      deadlines.delete(key);
      return false;
    },
    pause(now: number, duration: number): void {
      const until = Math.max(deadlines.get(key) ?? 0, now + duration);
      deadlines.delete(key);
      if (deadlines.size >= MAX_FAILURES) {
        for (const [entry, deadline] of deadlines) if (deadline <= now) deadlines.delete(entry);
        if (deadlines.size >= MAX_FAILURES) deadlines.delete(deadlines.keys().next().value!);
      }
      deadlines.set(key, until);
    },
  };
}
