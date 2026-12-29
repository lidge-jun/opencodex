/**
 * Per-conversation calibration of the Kiro input estimate. Deliberately not in `lib/token-estimate`:
 * that module is pure, shared by every provider, and must stay so.
 */

/** Clamp for the correction factor. */
const MIN_FACTOR = 0.7;
const MAX_FACTOR = 3;

/** Weight given to a new observation. */
const SMOOTHING = 0.35;

/** Maximum conversations tracked. */
const MAX_TRACKED_CONVERSATIONS = 256;

// A ratio this far from 1 is not a mis-calibrated estimate, it is a different measurement: a compaction,
// a cache boundary, or a percentage reported against a window we did not expect.
const MAX_PLAUSIBLE_OBSERVATION = 6;

/** One conversation's calibration state. */
interface Calibration {
  factor?: number;
  rawEstimate?: number;
}

/** Insertion-ordered, so the first key is the least recently touched entry. */
const calibrations = new Map<string, Calibration>();

/** Re-insert to move an entry to the most-recently-used end, then evict from the old end. */
function touch(conversationId: string, update: (current: Calibration) => Calibration): void {
  const current = calibrations.get(conversationId) ?? {};
  calibrations.delete(conversationId);
  calibrations.set(conversationId, update(current));
  while (calibrations.size > MAX_TRACKED_CONVERSATIONS) {
    const oldest = calibrations.keys().next();
    if (oldest.done) break;
    calibrations.delete(oldest.value);
  }
}

function clamp(value: number): number {
  return Math.min(MAX_FACTOR, Math.max(MIN_FACTOR, value));
}

/** Record what a conversation was actually charged against what we estimated. */
export function recordKiroCalibration(
  conversationId: string | undefined,
  estimated: number,
  charged: number,
): void {
  if (!conversationId) return;
  if (!Number.isFinite(estimated) || !Number.isFinite(charged)) return;
  if (estimated <= 0 || charged <= 0) return;
  const entry = calibrations.get(conversationId);
  // Prefer the raw estimate recorded at build time; fall back to the caller's value when this
  // conversation was never seen by `calibrateKiroEstimate` (a first turn, or a rebuilt retry).
  const baseline = entry?.rawEstimate ?? estimated;
  if (!Number.isFinite(baseline) || baseline <= 0) return;
  const observed = charged / baseline;
  if (!Number.isFinite(observed) || observed <= 0 || observed > MAX_PLAUSIBLE_OBSERVATION) return;

  // Smooth from 1 (the "no correction" prior) on the FIRST observation too. Jumping straight to
  // `clamp(observed)` would let a single cache-affected or truncated turn set the factor outright,
  // which is exactly the swing the smoothing exists to prevent.
  const previous = entry?.factor ?? 1;
  const next = clamp(previous + (observed - previous) * SMOOTHING);

  // The observation for this turn is consumed: dropping the raw estimate keeps a later record for
  // the same conversation from being scored a second time against a stale baseline, which would
  // re-learn the same correction from a payload that has since grown.
  touch(conversationId, () => ({ factor: next }));
}

/** Apply a conversation's learned correction to an estimate. */
export function calibrateKiroEstimate(conversationId: string | undefined, estimate: number): number {
  if (!conversationId || !Number.isFinite(estimate) || estimate <= 0) return estimate;
  touch(conversationId, current => ({ ...current, rawEstimate: estimate }));
  const factor = calibrations.get(conversationId)?.factor;
  return factor === undefined ? estimate : Math.ceil(estimate * factor);
}

/** Carry a conversation's state to the id upstream actually returned. */
export function rekeyKiroCalibration(fromConversationId: string | undefined, toConversationId: string | undefined): void {
  if (!fromConversationId || !toConversationId || fromConversationId === toConversationId) return;
  const entry = calibrations.get(fromConversationId);
  if (!entry) return;
  calibrations.delete(fromConversationId);
  touch(toConversationId, current => ({ ...current, ...entry }));
}

/** Test seam: drop all learned state. */
export function resetKiroCalibration(): void {
  calibrations.clear();
}
