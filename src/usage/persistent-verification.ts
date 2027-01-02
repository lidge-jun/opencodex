export interface PersistentVerification {
  state: "unchecked" | "pending" | "satisfied" | "failed" | "paused" | "reviewed";
  reviews?: number;
  completed: number;
  total: number;
  calls: number;
  continuations: number;
}

export interface PersistentVerificationField { persistentVerification?: PersistentVerification }

function count(value: unknown, limit: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= limit;
}

export function persistentVerificationField(value: unknown): PersistentVerificationField {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const { state, completed, total, calls, continuations, reviews } = value as Record<string, unknown>;
  if (state !== "unchecked" && state !== "pending" && state !== "satisfied"
    && state !== "failed" && state !== "paused" && state !== "reviewed") return {};
  if (!count(total, 16) || !count(completed, total) || !count(calls, 2_000)
    || !count(continuations, Math.min(100, calls))) return {};
  if (state === "unchecked" && total !== 0) return {};
  if (state === "satisfied" && (total === 0 || completed !== total)) return {};
  if (reviews !== undefined && (!count(reviews, calls) || reviews + continuations > calls || completed !== total)) return {};
  if (state === "reviewed" && !reviews) return {};
  return { persistentVerification: { state, completed, total, calls, continuations,
    ...(reviews !== undefined ? { reviews } : {}) } };
}
