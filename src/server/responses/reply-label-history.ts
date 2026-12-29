import type { OcxConfig } from "../../types";
import type { DataPlaneAdmission } from "../auth-cors";
import { redactHostedImageDisplayPaths } from "../responses-hosted-image-display";
import { stripReplyLabel } from "../../combos/reply-label";
import { publicId, selector } from "./reply-label-evidence";
import { requestTurnMetadata } from "./hard-lock-session-provenance";

const uuid = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
type Row = Record<string, any>;
type Identity = { thread: string; turn: string; selector: string };
const formatted =
  /^(?:GPT-\d{1,2}(?:\.\d{1,2})? (?:Sol|Astra|Luna|Terra)|Gemini \d(?:\.\d)? (?:Flash|Argon|Pro)|Claude (?:Opus|Fable|Sonnet) \d\.\d|Kimi K\d\.\d Pro(?: Highspeed)?)$/;
export function strip(text: string) {
  return stripReplyLabel(text, (name) => formatted.test(name) || !!publicId(name));
}

export function replyIdentity(h: Headers, input: unknown): Identity | undefined {
  const b = input as Row | null;
  if (!selector(b?.model) || b?.response_format != null || b?.generate === false
    || (b?.text?.format && b.text.format.type !== "text")
    || h.has("x-openai-subagent") || h.has("x-codex-parent-thread-id")) return;
  const m = requestTurnMetadata(input, h);
  if (m?.request_kind !== "turn" || m.subagent_kind != null || m.parent_thread_id != null
    // Desktop keeps the second source on ordinary user-created conversations.
    || (m.thread_source != null && m.thread_source !== "user" && m.thread_source !== "cloud_threads.create") || (m.model != null && m.model !== b?.model)
    || !uuid(m.thread_id) || !uuid(m.turn_id) || m.thread_id === m.turn_id
    || h.get("thread-id") !== m.thread_id
    || ["session_id", "session-id"].some(name => !!h.get(name) && !uuid(h.get(name)))) return;
  return { thread: m.thread_id, turn: m.turn_id, selector: b!.model };
}

// OCX itself parses JSON. Only change a previously tagged final assistant
// message. Never match a suffix in a prompt, a nested tool value or commentary.
function cleanReplyLabels(input: unknown, headers: Headers) {
  const b = input as Row | null;
  if (!uuid(headers.get("thread-id"))) return false;
  let changed = false;
  if (Array.isArray(b?.input))
    for (const item of b.input) {
      if (
        item?.role !== "assistant" ||
        (item.type && item.type !== "message") ||
        (item.phase && item.phase !== "final_answer")
      )
        continue;
      let obj = item,
        key = "content";
      if (Array.isArray(item.content)) {
        const last = item.content.at(-1);
        if (!["text", "output_text", "input_text"].includes(last?.type)) continue;
        obj = last;
        key = "text";
      }
      const text = obj[key];
      if (typeof text !== "string") continue;
      const value = strip(text);
      if (text !== value) {
        changed = true;
        obj[key] = value;
      }
    }
  return changed;
}

// Both the initial Responses request and explicit compaction replay client history. Keep the
// existing image redaction unconditional. Only an original Responses request (no `origin`, or a
// Responses inbound without a concrete combo or fallback selection) has labels removed.
export function cleanClientHistory(
  body: unknown, headers: Headers, config: OcxConfig,
  admission?: DataPlaneAdmission, origin?: { inboundWire: string; concreteSelection: unknown },
): boolean {
  redactHostedImageDisplayPaths(body);
  const originalResponses = !origin || (origin.inboundWire === "responses" && !origin.concreteSelection);
  return originalResponses && !!config.routedReplyLabels && admission?.kind === "loopback"
    && cleanReplyLabels(body, headers);
}
