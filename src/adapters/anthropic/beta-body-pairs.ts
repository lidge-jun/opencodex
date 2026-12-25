/** Native Messages beta schemas. One table owns caller admission and body-field pairing. */
type Rec = Record<string, unknown>;
function isRec(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const CONTEXT_MANAGEMENT_BETA = "context-management-2025-06-27";
export const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";
/** Claude Code auto mode: server-side review of tool calls; the review context rides in the
 * top-level `safeguards` field and the verdicts come back in `message_delta.delta.safeguard_results`. */
export const DANGEROUS_TOOL_USE_BETA = "dangerous-tool-use-2026-09-03";

/**
 * A replayed hosted cell cannot reproduce the entire assistant turn that ran the search.
 * Check the serialized history so stripped thinking and search-only declarations do not
 * opt a request into the binding beta. A fresh search inside this request is lossless.
 */
export function hasThinkingAfterReplayedSearch(messages: readonly unknown[], cells: readonly { callId: string }[]): boolean {
  const ids = new Set(cells.map(cell => cell.callId));
  let afterSearch = false;
  for (const message of messages) {
    if (!isRec(message) || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!isRec(block)) continue;
      if (message.role === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string"
        && ids.has(block.tool_use_id)) afterSearch = true;
      if (afterSearch && message.role === "assistant" && (block.type === "thinking" || block.type === "redacted_thinking")) return true;
    }
  }
  return false;
}

interface BetaBodyPair {
  beta: string;
  path: readonly string[];
  nativeClientOnly: boolean;
  accepts?: (body: Rec) => boolean;
  forWire?: (value: unknown, toolNames?: ReadonlyMap<string, string>) => unknown;
}

/** Both schemas are supported on the first-party Messages endpoint (key and OAuth).
 * Cloud vendor endpoints and third-party compatible hosts have separate beta contracts.
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking */
export const ANTHROPIC_BETA_BODY_PAIRS: readonly BetaBodyPair[] = [
  {
    beta: CONTEXT_MANAGEMENT_BETA, path: ["context_management"], nativeClientOnly: true,
    forWire: contextManagementForWire,
  },
  {
    beta: DANGEROUS_TOOL_USE_BETA, path: ["safeguards"], nativeClientOnly: true,
  },
  {
    beta: THINKING_BINDING_BETA, path: ["thinking", "block_binding"], nativeClientOnly: false,
    accepts: body => isRec(body.thinking) && (body.thinking.type === "adaptive" || body.thinking.type === "enabled"),
  },
];

/** OAuth edit exclusions name the same prefixed client tools as declarations. Copy-on-write. */
export function contextManagementForWire(value: unknown, oauthToolNames?: ReadonlyMap<string, string>): unknown {
  if (!oauthToolNames?.size || !isRec(value) || !Array.isArray(value.edits)) return value;
  const callerToWire = new Map([...oauthToolNames].map(([wire, caller]) => [caller, wire]));
  let changed = false;
  const edits = value.edits.map((edit: unknown) => {
    if (!isRec(edit) || !Array.isArray(edit.exclude_tools)) return edit;
    let renamed = false;
    const exclude_tools = edit.exclude_tools.map((name: unknown) => {
      const wire = typeof name === "string" ? callerToWire.get(name) ?? name : name;
      if (wire !== name) renamed = true;
      return wire;
    });
    if (!renamed) return edit;
    changed = true;
    return { ...edit, exclude_tools };
  });
  return changed ? { ...value, edits } : value;
}

function valueAt(body: Rec, path: readonly string[]): unknown {
  let value: unknown = body;
  for (const key of path) value = isRec(value) ? value[key] : undefined;
  return value;
}

/** Replace or omit one known schema path, cloning only changed ancestors. */
function withValue(body: Rec, path: readonly string[], value: unknown): Rec {
  const [key, ...rest] = path;
  if (key === undefined) return body;
  if (rest.length > 0) {
    if (!isRec(body[key])) return body;
    const nested = withValue(body[key], rest, value);
    return nested === body[key] ? body : { ...body, [key]: nested };
  }
  if (value === body[key]) return body;
  const out = { ...body };
  if (value === undefined) delete out[key];
  else out[key] = value;
  return out;
}

/** Each of these betas admits `output_config` on a message; without one, api.anthropic.com
 * refuses the request. */
const MESSAGE_OUTPUT_CONFIG_BETAS = ["per-turn-control-2026-07-01", "mid-conversation-output-config-2026-07-01"];

/** Omit every message's `output_config`, and a system message that carried nothing else. Copy-on-write. */
function withoutMessageOutputConfig(body: Rec): Rec {
  if (!Array.isArray(body.messages)) return body;
  const gated = (message: unknown): message is Rec => isRec(message) && message.output_config !== undefined;
  if (!body.messages.some(gated)) return body;
  const messages = body.messages.flatMap((message: unknown) => {
    if (!gated(message)) return [message];
    const { output_config: _outputConfig, ...rest } = message;
    return rest.role === "system" && Array.isArray(rest.content) && rest.content.length === 0 ? [] : [rest];
  });
  return { ...body, messages };
}

/** Apply after all header merges: no beta-gated field can outlive its effective beta.
 * A beta without its optional field is valid (e.g. thinking transformation diagnostics).
 * Operator headers remain trusted, but cannot turn a compatible host into first-party support.
 */
export function pairAnthropicBetaBody(
  wireBody: Rec,
  source: Readonly<Rec>,
  betaHeader: string | undefined,
  firstParty: boolean,
  oauthToolNames?: ReadonlyMap<string, string>,
): Rec {
  const sentBetas = new Set((betaHeader ?? "").split(",").map(beta => beta.trim().toLowerCase()));
  let out = firstParty && MESSAGE_OUTPUT_CONFIG_BETAS.some(beta => sentBetas.has(beta))
    ? wireBody : withoutMessageOutputConfig(wireBody);
  for (const pair of ANTHROPIC_BETA_BODY_PAIRS) {
    const allowed = firstParty && sentBetas.has(pair.beta) && (!pair.accepts || pair.accepts(wireBody));
    const value = allowed ? valueAt(source, pair.path) : undefined;
    out = withValue(out, pair.path, pair.forWire && value !== undefined ? pair.forWire(value, oauthToolNames) : value);
  }
  return out;
}
