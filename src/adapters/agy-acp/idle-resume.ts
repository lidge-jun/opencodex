/**
 * Planned idle-reclaim tracking and resume handling for Antigravity (`agy acp`).
 *
 * Ported from GOAT2 (`engine/idle_resume.rs`): when OpenCodex cleanly stops an idle
 * `agy acp` child (on `LIVE_TTL_MS` expiry or `MAX_LIVE` eviction) and later resumes the
 * kept session via `session/resume` on a fresh child, `agy` can emit a false `"server restart"`
 * notice claiming subagents and background tasks were stopped. Tracking cleanly reclaimed
 * sessions in a bounded in-memory registry lets the adapter suppress that false notice and
 * attach a neutral one-shot clarification on the first resumed turn without masking genuine
 * crashes, forced stops, or proxy restarts.
 */

const MAX_IDLE_RECLAIMED_SESSIONS = 512;

/**
 * Concise, neutral one-shot context note prepended to the first resumed turn after a planned
 * OpenCodex idle reclaim of an Antigravity process. Scoped strictly to that single resumed turn
 * (never part of system prompt or cached history prefix).
 */
export const AGY_IDLE_RESUME_CLARIFICATION =
  '[Runtime note: OpenCodex cleanly stopped and resumed this idle Antigravity process to save memory. The proxy did not restart or crash; any generic "server restart" notice at the start of this turn is a false alarm from that planned recycle and applies only to this resume.]';

/** Bounded, process-lifetime set of `(scopeKey, sessionId)` pairs cleanly reclaimed while idle. */
export class IdleReclaimedSessions {
  private readonly order: string[] = [];
  private readonly keys = new Set<string>();

  private makeKey(scopeKey: string, sessionId: string): string | undefined {
    const sid = sessionId.trim();
    if (!sid) return undefined;
    return JSON.stringify([scopeKey, sid]);
  }

  /** Record `(scopeKey, sessionId)` after a verified clean idle-reclaim shutdown. */
  record(scopeKey: string, sessionId: string): void {
    const key = this.makeKey(scopeKey, sessionId);
    if (!key || this.keys.has(key)) return;
    while (this.order.length >= MAX_IDLE_RECLAIMED_SESSIONS) {
      const oldest = this.order.shift();
      if (oldest !== undefined) this.keys.delete(oldest);
    }
    this.order.push(key);
    this.keys.add(key);
  }

  /** Consume and return whether `(scopeKey, sessionId)` was cleanly idle-reclaimed. */
  take(scopeKey: string, sessionId: string): boolean {
    const key = this.makeKey(scopeKey, sessionId);
    if (!key || !this.keys.has(key)) return false;
    this.keys.delete(key);
    const idx = this.order.indexOf(key);
    if (idx >= 0) this.order.splice(idx, 1);
    return true;
  }

  /** Clear any marker for `(scopeKey, sessionId)` on crash, non-idle stop, or retirement. */
  remove(scopeKey: string, sessionId: string): void {
    this.take(scopeKey, sessionId);
  }

  clear(): void {
    this.order.length = 0;
    this.keys.clear();
  }

  get size(): number {
    return this.keys.size;
  }
}

export const idleReclaimedAgySessions = new IdleReclaimedSessions();

export function clearIdleReclaimedSessionsForTests(): void {
  idleReclaimedAgySessions.clear();
}

/**
 * True when an inbound ACP `session/update` `notice` frame carries `agy`'s generic
 * `"stopped due to server restart"` notice text. Only suppressed on a resumed turn
 * whose session was cleanly stopped by planned idle reclaim.
 */
export function isFalseServerRestartNotice(update: Record<string, unknown>): boolean {
  if (update.sessionUpdate !== "notice") return false;
  const title = typeof update.title === "string" ? update.title : "";
  const description = typeof update.description === "string" ? update.description : "";
  const combined = `${title}\n${description}`.toLowerCase();
  return combined.includes("have been stopped due to server restart")
    && (combined.includes("all your subagents and background tasks")
      || combined.includes("all your background tasks"));
}
