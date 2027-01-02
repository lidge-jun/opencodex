const MAX_DERIVED_SESSION_ID_CHARS = 256;

function normalizeSessionCandidate(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_DERIVED_SESSION_ID_CHARS) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return trimmed;
}

function codebuddyBaggageSessionId(baggageHeader: string | null): string | undefined {
  if (!baggageHeader) return undefined;
  for (const entry of baggageHeader.split(",")) {
    const member = entry.split(";", 1)[0]?.trim();
    if (!member) continue;
    const eq = member.indexOf("=");
    if (eq <= 0) continue;
    if (member.slice(0, eq).trim() !== "codebuddy.session_id") continue;
    const rawVal = member.slice(eq + 1).trim();
    let decoded = rawVal;
    try { decoded = decodeURIComponent(rawVal); } catch { /* keep raw */ }
    const normalized = normalizeSessionCandidate(decoded);
    if (normalized) return normalized;
  }
  return undefined;
}

export function deriveChatSessionId(reqHeaders: Headers, _chatBody: Record<string, unknown>): string | undefined {
  return normalizeSessionCandidate(reqHeaders.get("x-opencode-session"))
    ?? normalizeSessionCandidate(reqHeaders.get("x-session-id"))
    ?? normalizeSessionCandidate(reqHeaders.get("x-conversation-id"))
    ?? codebuddyBaggageSessionId(reqHeaders.get("baggage"));
}
