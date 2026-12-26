import type {
  CapturedTurn,
  SessionDetailResponse,
  SessionInspectorSettings,
  SessionInspectorSettingsState,
  SessionSummary,
} from "../../../../src/session-inspector/types";

export type {
  CacheBreakpointInfo,
  CacheCutoffEstimate,
  CapturedTurn,
  CapturedTurnSummary,
  CapturedTurnUsage,
  PrefixDivergence,
  PromptBlock,
  PromptBlockKind,
  PromptSectionHeading,
  PromptToolDefinition,
  SessionDetailResponse,
  SessionInspectorSettings,
  SessionInspectorSettingsState,
  SessionSummary,
  TurnTreePosition,
  WireFormat,
} from "../../../../src/session-inspector/types";

export interface SessionListResponse {
  generatedAt: number;
  settings: SessionInspectorSettingsState;
  sessions: SessionSummary[];
}

export async function fetchSessionList(
  apiBase: string,
  options: { query?: string; activeOnly?: boolean; signal?: AbortSignal } = {},
): Promise<SessionListResponse> {
  const params = new URLSearchParams();
  if (options.query?.trim()) params.set("q", options.query.trim());
  if (options.activeOnly) params.set("active", "1");
  const qs = params.toString();
  const res = await fetch(`${apiBase}/api/session-inspector/sessions${qs ? `?${qs}` : ""}`, {
    signal: options.signal,
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim());
  return (await res.json()) as SessionListResponse;
}

export async function fetchSessionDetail(
  apiBase: string,
  sessionId: string,
  options: { turnId?: string; signal?: AbortSignal } = {},
): Promise<SessionDetailResponse> {
  const qs = options.turnId ? `?turnId=${encodeURIComponent(options.turnId)}` : "";
  const res = await fetch(
    `${apiBase}/api/session-inspector/sessions/${encodeURIComponent(sessionId)}${qs}`,
    { signal: options.signal, cache: "no-store" },
  );
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim());
  return (await res.json()) as SessionDetailResponse;
}

export async function fetchSessionTurn(
  apiBase: string,
  sessionId: string,
  turnId: string,
  signal?: AbortSignal,
): Promise<CapturedTurn> {
  const res = await fetch(
    `${apiBase}/api/session-inspector/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}`,
    { signal, cache: "no-store" },
  );
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim());
  const data = (await res.json()) as { turn: CapturedTurn };
  return data.turn;
}

export async function updateSessionSettings(
  apiBase: string,
  patch: Partial<SessionInspectorSettings>,
): Promise<SessionInspectorSettingsState> {
  const res = await fetch(`${apiBase}/api/session-inspector/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim());
  return (await res.json()) as SessionInspectorSettingsState;
}

export async function deleteSessionById(
  apiBase: string,
  sessionId: string,
): Promise<{ ok: boolean; settings: SessionInspectorSettingsState }> {
  const res = await fetch(
    `${apiBase}/api/session-inspector/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  );
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim());
  return (await res.json()) as { ok: boolean; settings: SessionInspectorSettingsState };
}

export class SessionClearUnsupported extends Error {}

export async function clearAllSessions(
  apiBase: string,
): Promise<{ ok: boolean; cleared: number; settings: SessionInspectorSettingsState }> {
  const res = await fetch(`${apiBase}/api/session-inspector/clear`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  if (res.status === 501 && (await res.json().catch(() => null))?.error === "session_clear_unsupported") {
    throw new SessionClearUnsupported();
  }
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim());
  return (await res.json()) as { ok: boolean; cleared: number; settings: SessionInspectorSettingsState };
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ["0", "B"].join(" ");
  const units = ["B", "KB", "MB", "GB"] as const;
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  const formatted = idx === 0 ? String(Math.round(value)) : value.toFixed(1);
  return [formatted, units[idx]].join(" ");
}

export function relativeAgeParts(ts: number, now = Date.now()):
  | { unit: "now" }
  | { unit: "sec" | "min" | "hour" | "day"; value: number } {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 15) return { unit: "now" };
  if (diffSec < 60) return { unit: "sec", value: diffSec };
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return { unit: "min", value: diffMin };
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return { unit: "hour", value: diffHr };
  return { unit: "day", value: Math.floor(diffHr / 24) };
}
