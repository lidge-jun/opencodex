import { persistentModeTexts } from "../../codex/catalog/persistent-reasoning";
import { PERSISTENT_WIRE_EFFORT } from "../../reasoning-effort";

type Rec = Record<string, unknown>;

/**
 * Add Codex's Persistent developer messages to a final canonical wire body that a Claude Messages
 * turn is sending as Persistent. Codex clients add these texts themselves, so only the Anthropic
 * ingress, whose effort can become Persistent only when Claude asked for it, takes this path. The check runs on the body this attempt will actually send, so a
 * combo child or fallback hop whose effort was lowered gets no texts and one that keeps Persistent
 * gets them. They follow any leading developer messages, which carry the caller's system prompt.
 */
export function withPersistentModeInput(body: unknown, modelId: string, nowMs: number): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Rec;
  const reasoning = record.reasoning as Rec | undefined;
  if (!reasoning || typeof reasoning !== "object" || reasoning.effort !== PERSISTENT_WIRE_EFFORT) return body;
  if (!Array.isArray(record.input)) return body;
  const texts = persistentModeTexts(modelId.slice(modelId.lastIndexOf("/") + 1), nowMs);
  if (!texts) return body;
  const input = record.input as unknown[];
  let at = 0;
  while (at < input.length && (input[at] as Rec | null)?.role === "developer") at++;
  const items = texts.map(text => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] }));
  return { ...record, input: [...input.slice(0, at), ...items, ...input.slice(at)] };
}
