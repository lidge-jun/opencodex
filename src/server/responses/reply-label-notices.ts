// response.metadata notices can arrive around the end of a reply. They are
// forwarded unchanged. This only decides whether one is neutral enough for a
// label to follow. No field here can supply a model, effort or text.
import type { StreamIdentity } from "./reply-label-closing";

type Row = Record<string, any>;
const record = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const envelope = new Set(["type", "sequence_number", "response_id", "metadata", "replayUnsafe", "stream_id"]);
const buffering = new Set(["safety_buffering", "safety_buffering_released"]);
const moderation = "openai_chatgpt_moderation_metadata";
const verification = "openai_verification_recommendation";
const tokens = (v: unknown) => Array.isArray(v) && v.length <= 64
  && v.every(x => typeof x === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(x));
const simple = (v: unknown) => typeof v === "string" && v.length <= 8192;

// Output, tool data or an identity change inside a notice is never neutral.
const reserved = new Set([
  "response", "streamid", "turnid", "threadid", "outputindex", "contentindex", "sequence", "sequencenumber",
  "headers", "replayunsafe", "error", "lasterror", "incompletedetails", "item", "items", "output", "outputtext",
  "text", "input", "message", "role", "arguments", "delta", "content", "part", "refusal", "instructions", "summary",
  "encryptedcontent", "audio", "transcript", "logprobs", "annotations", "partialimageb64", "tool", "tools",
  "toolcall", "toolresponse", "functioncall", "categoryflags", "model", "openaimodel", "servedmodel", "retrymodel",
  "fastermodel", "effort", "reasoningeffort", "finalanswermoderation", "proto", "constructor", "prototype",
]);

type Scope = { left: number; itemId: string; responseId?: string };
type Section = "root" | "classifier";
/** `against` is an explicit decision about this reply. `unknown` is anything unreviewed. */
type Verdict = "neutral" | "against" | "unknown";

// Display is a versioned Codex contract. Only an explicit "show" is visible.
function visible(v: unknown) {
  if (v == null) return true;
  if (!record(v) || v.version !== 1 || v.mode !== "show"
    || (v.trustedContacts !== "skip" && v.trustedContacts !== "check")
    || !Object.keys(v).every(k => ["version", "mode", "trustedContacts", "annotation"].includes(k))) return false;
  const a = v.annotation;
  return a == null || (record(a) && a.kind === "wellbeingHelpline"
    && (a.subject === "prompt" || a.subject === "answer") && Object.keys(a).length === 2);
}

// Category names are not interpreted. Every flag must be strictly false.
function inactive(flags: unknown, scope: Scope): Verdict {
  if (!record(flags)) return "unknown";
  for (const [name, flag] of Object.entries(flags)) {
    if (--scope.left < 0 || !/^[A-Za-z0-9_.+-]{1,96}$/.test(name)) return "unknown";
    if (flag !== false) return "against";
  }
  return "neutral";
}

const blank = (v: unknown) => record(v) && !Object.keys(v).length;
// Strings such as "false" never count as the neutral value.
function fieldVerdict(name: string, v: unknown, scope: Scope): Verdict | undefined {
  switch (name) {
    case "itemid":
      return v === scope.itemId ? "neutral" : "unknown";
    case "responseid":
      return scope.responseId && v === scope.responseId ? "neutral" : "unknown";
    case "safetyblock": case "safetyrecourse":
      return v === null ? "neutral" : "against";
    case "requiresreview": case "moderated": case "blocked": case "isblocked": case "flagged":
      return v === false ? "neutral" : "against";
    case "display":
      return visible(v) ? "neutral" : "against";
    case "status":
      return v === "completed" || v === "ok" ? "neutral" : "against";
  }
}

function sidebandEntry(value: Row, key: string, v: unknown, scope: Scope, depth: number, section?: Section): Verdict {
  if (!/^[a-zA-Z0-9_.-]{1,96}$/.test(key)) return "unknown";
  // Classifier records carry one slot per section. An empty pair is unused.
  if (section === "root" && (key === "tool_call" || key === "tool_response"))
    return !blank(value.tool_call) || !blank(value.tool_response) || !record(value.prompt) || !record(value.generation)
      ? "unknown" : "neutral";
  const name = key.toLowerCase().replace(/[_.-]/g, "");
  if (section === "classifier" && name === "categoryflags") return inactive(v, scope);
  const fixed = fieldVerdict(name, v, scope);
  if (fixed) return fixed;
  if (reserved.has(name)) return "unknown";
  const inner = section === "classifier" ? section : undefined;
  return sideband(v, scope, depth + 1, section === "root" && (key === "prompt" || key === "generation") ? "classifier" : inner);
}

function sideband(value: unknown, scope: Scope, depth = 0, section?: Section): Verdict {
  if (--scope.left < 0 || depth > 8) return "unknown";
  if (value === null || typeof value === "boolean" || simple(value)
    || (typeof value === "number" && Math.abs(value) <= Number.MAX_SAFE_INTEGER)) return "neutral";
  const inner = section === "classifier" ? section : undefined;
  if (Array.isArray(value)) {
    for (const element of value) {
      const found = sideband(element, scope, depth + 1, inner);
      if (found !== "neutral") return found;
    }
    return "neutral";
  }
  if (!record(value)) return "unknown";
  for (const [key, v] of Object.entries(value)) {
    const found = sidebandEntry(value, key, v, scope, depth, section);
    if (found !== "neutral") return found;
  }
  return "neutral";
}

// Optional per-input results refer to other items and never to this reply.
function inputResults(v: unknown, scope: Scope) {
  return v == null || (Array.isArray(v) && v.every(x => --scope.left >= 0 && record(x) && Object.keys(x).length === 3
    && simple(x.inputItemId) && Array.isArray(x.labels) && record(x.scores)
    && x.labels.every((s: unknown) => --scope.left >= 0 && simple(s))
    && Object.values(x.scores).every(n => --scope.left >= 0 && Number.isFinite(n))));
}

function decision(v: unknown, scope: Scope): Verdict {
  if (v == null) return "neutral";
  if (!record(v) || v.item_id !== scope.itemId) return "unknown";
  if (v.moderated !== false || !visible(v.display)) return "against";
  const { item_id: _item, moderated: _moderated, display: _display, promptWellbeingResults, ...extra } = v;
  return inputResults(promptWellbeingResults, scope) ? sideband(extra, scope) : "unknown";
}

function worst(...found: Verdict[]): Verdict {
  return found.find(v => v !== "neutral") ?? "neutral";
}

function moderationVerdict(v: unknown, scope: Scope): Verdict {
  if (v === null) return "neutral";
  if (!record(v)) return "unknown";
  const { final_answer_moderation: marker, ...rest } = v;
  return worst(decision(marker, scope), sideband(rest, scope, 0, "root"));
}

function metadataField(key: string, v: unknown, e: Row, itemId: string, scope: Scope): Verdict {
  const kind = e.metadata.type;
  switch (key) {
    case "type":
      return "neutral";
    case "provider_owned":
      return typeof v === "boolean" ? "neutral" : "unknown";
    case "replayUnsafe":
      return v === false ? "neutral" : "unknown";
    case "use_cases": case "reasons":
      return buffering.has(kind) && tokens(v) ? "neutral" : "unknown";
    case verification:
      return tokens(v) ? "neutral" : "unknown";
    case "guardian":
      if (!record(v) || !e.response_id || v.item_id !== itemId) return "unknown";
      return v.requires_review === false ? sideband(v, scope) : "against";
    case moderation:
      return moderationVerdict(v, scope);
    case "final_answer_moderation":
      return kind === moderation ? decision(v, scope) : "unknown";
    case "generation": case "presentation": case "safety_block": case "safety_recourse":
      return kind === moderation ? sideband({ [key]: v }, scope) : "unknown";
    default:
      return "unknown";
  }
}

/** Judge one notice for the finished reply `itemId` in a completed, bound stream. */
export function reviewNotice(e: Row, identity: StreamIdentity, itemId: string, bytes: number): Verdict {
  if (bytes > 65536 || !Object.keys(e).every(k => envelope.has(k)) || !identity.matches(e) || !identity.bound()
    || (e.replayUnsafe !== undefined && e.replayUnsafe !== false)
    || (e.response_id !== undefined && e.response_id !== identity.id) || !record(e.metadata)) return "unknown";
  const m = e.metadata, kind = m.type;
  if (kind === undefined ? ![moderation, verification, "guardian"].some(k => Object.hasOwn(m, k))
    : !buffering.has(kind) && kind !== moderation && kind !== verification) return "unknown";
  const scope: Scope = { left: 1024, itemId, responseId: identity.id };
  for (const [key, v] of Object.entries(m)) {
    const found = metadataField(key, v, e, itemId, scope);
    if (found !== "neutral") return found;
  }
  return "neutral";
}

// A notice can arrive before the closing frames, in a shape nobody reviewed.
// Collect whom an adverse decision names. "" means it names no item, so it
// counts against any reply. Unfamiliar neutral fields are not a decision.
export function adverseTargets(event: unknown, bytes: number): string[] {
  const found = new Set<string>();
  let left = 4096;
  function walk(value: unknown, target: string, depth: number) {
    if (value === null || typeof value !== "object" || found.has("")) return;
    if (--left < 0 || depth > 12) { found.add(""); return; }
    if (Array.isArray(value)) { for (const v of value) walk(v, target, depth + 1); return; }
    const entries = Object.entries(value);
    const own = entries.find(([key]) => key === "item_id")?.[1];
    const named = typeof own === "string" && own ? own : target;
    for (const [key, v] of entries) {
      const name = key.toLowerCase().replace(/[_.-]/g, "");
      if (["requiresreview", "moderated", "blocked", "isblocked", "flagged"].includes(name) ? v !== false
        : ["safetyblock", "safetyrecourse"].includes(name) ? v !== null
        : name === "status" ? typeof v === "string" && /^(blocked|hidden|held|flagged|moderated|requires[_ -]?review|pending[_ -]?review)$/i.test(v)
        : name === "categoryflags" ? !record(v) || Object.values(v).some(flag => flag !== false)
        : name === "display" && !visible(v)) found.add(named);
      else walk(v, named, depth + 1);
    }
  }
  if (bytes > 65536) return [""];
  walk(event, "", 0);
  return [...found];
}
