import { createHash } from "node:crypto";
import { EMPTY_TOOL_OUTPUT_ANNOTATION, isWhitespaceOnlyTextPartArray } from "../empty-tool-output-annotation";
import { isPlainObject } from "./internal";
import { peekBridgeSearchReplay } from "../../responses/bridge-search-replay-cache";
import { externalTaskInputResponsesContent } from "../../responses/task-input";
import { copyItemProvenance } from "../../responses/item-provenance";

const MAX_RESPONSES_CALL_ID_LENGTH = 64;

const REPAIRED_CALL_ID_PREFIX = "call_ocx_";
const REPAIRED_CALL_ID_DIGEST_LENGTH = MAX_RESPONSES_CALL_ID_LENGTH - REPAIRED_CALL_ID_PREFIX.length;

/**
 * The ChatGPT Responses backend rejects input `call_id` values longer than 64 characters. Codex
 * sidechat/fork replay can namespace call ids from routed providers past that limit. Forward mode
 * already sends explicit replay input without `previous_response_id`, so it is safe to replace each
 * oversized id and every matching call/output occurrence with one deterministic request-local alias.
 * Raw API-key continuations are intentionally excluded because an output-only continuation may
 * reference a call stored upstream under the original id. Proxy-expanded API-key replays are
 * explicit and stateless here, so they are safe to repair too.
 */
export function repairOversizedReplayCallIds(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;

  const occupied = new Set<string>();
  for (const item of body.input) {
    if (!isPlainObject(item) || typeof item.call_id !== "string") continue;
    if (item.call_id.length <= MAX_RESPONSES_CALL_ID_LENGTH) occupied.add(item.call_id);
  }

  const aliases = new Map<string, string>();
  let changed = false;
  const input = body.input.map(item => {
    if (!isPlainObject(item) || typeof item.call_id !== "string") return item;
    const original = item.call_id;
    if (original.length <= MAX_RESPONSES_CALL_ID_LENGTH) return item;

    let alias = aliases.get(original);
    if (!alias) {
      let salt = 0;
      do {
        const hashInput = salt === 0 ? original : `${original}\0${salt}`;
        const digest = createHash("sha256").update(hashInput).digest("hex");
        alias = `${REPAIRED_CALL_ID_PREFIX}${digest.slice(0, REPAIRED_CALL_ID_DIGEST_LENGTH)}`;
        salt += 1;
      } while (occupied.has(alias));
      aliases.set(original, alias);
      occupied.add(alias);
    }

    changed = true;
    return { ...item, call_id: alias };
  });

  return changed ? { ...body, input } : body;
}

/** Flatten a Responses tool-output `output` value (string or content-part array) to plain text. */
function toolOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (!Array.isArray(output)) return JSON.stringify(output ?? "");
  return output.map(part => {
    if (!isPlainObject(part)) return "";
    if (typeof part.text === "string") return part.text;
    if (part.type === "refusal" && typeof part.refusal === "string") return `[refusal] ${part.refusal}`;
    return "";
  }).filter(Boolean).join("\n");
}

/** True when an output can be losslessly represented as user-message content. */
function isRepairableToolOutput(output: unknown): output is string | Record<string, unknown>[] {
  if (typeof output === "string") return true;
  if (!Array.isArray(output)) return false;
  return output.every(part => {
    if (!isPlainObject(part)) return false;
    if (typeof part.type !== "string") return false;
    if (["output_text", "text", "input_text"].includes(part.type)) {
      return typeof part.text === "string";
    }
    if (part.type === "refusal") return typeof part.refusal === "string";
    if (part.type === "encrypted_content") return typeof part.encrypted_content === "string";
    if (part.type !== "input_image") return false;
    const imageUrl = part.image_url;
    const fileId = part.file_id;
    const imageUrlIsString = typeof imageUrl === "string";
    const fileIdIsString = typeof fileId === "string";
    const hasUsableSource = (imageUrlIsString && imageUrl.length > 0)
      || (fileIdIsString && fileId.length > 0);
    const validSource = hasUsableSource
      && (part.image_url === undefined || imageUrlIsString)
      && (part.file_id === undefined || fileIdIsString);
    const validDetail = part.detail === undefined
      || (typeof part.detail === "string"
        && ["auto", "low", "high", "original"].includes(part.detail));
    return validSource && validDetail;
  });
}

/** Convert orphaned tool output to user-message content without discarding valid images. */
function orphanedToolOutputContent(output: unknown, callId = ""): Record<string, unknown>[] {
  const marker = `[tool output for ${callId || "unknown call"}]`;
  if (typeof output !== "string" && !Array.isArray(output)) {
    return [{ type: "input_text", text: marker }];
  }
  if (!Array.isArray(output)) {
    return [{ type: "input_text", text: `${marker}\n${toolOutputText(output)}` }];
  }

  const content: Record<string, unknown>[] = [{ type: "input_text", text: marker }];
  for (const part of output) {
    if (!isPlainObject(part)) continue;
    if (part.type === "input_image") {
      content.push(part);
    } else if (part.type === "encrypted_content" && typeof part.encrypted_content === "string") {
      content.push({ type: "input_text", text: "[encrypted content omitted]" });
    } else if (typeof part.text === "string") {
      content.push({ type: "input_text", text: part.text });
    } else if (part.type === "refusal" && typeof part.refusal === "string") {
      content.push({ type: "input_text", text: `[refusal] ${part.refusal}` });
    }
  }
  return content;
}

/** Text of a hosted `shell_call_output`: `{stdout, stderr, outcome}` chunks, text parts, or a string. */
function hostedShellOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (!Array.isArray(output)) return "";
  const pieces: string[] = [];
  for (const chunk of output) {
    if (!isPlainObject(chunk)) continue;
    for (const field of [chunk.stdout, chunk.stderr, chunk.text]) {
      if (typeof field === "string" && field.length > 0) pieces.push(field);
    }
    const outcome = chunk.outcome;
    if (isPlainObject(outcome) && outcome.type === "timeout") pieces.push("[timeout]");
    else if (isPlainObject(outcome) && outcome.type === "exit" && typeof outcome.exit_code === "number") pieces.push(`[exit ${outcome.exit_code}]`);
  }
  return pieces.join("\n");
}

/** True when a Responses tool output item is present but carries no usable content. */
function isToolOutputEmpty(output: unknown): boolean {
  if (typeof output === "string") return output.trim() === "";
  if (Array.isArray(output)) {
    // Mirror the Chat wire rule through the shared contract: only a pure
    // text/refusal part array whose joined content trims empty is annotated.
    // input_image, encrypted_content, input_file and any other non-text part is
    // real output and must never be replaced.
    return isWhitespaceOnlyTextPartArray(output);
  }
  // A missing or null `output` is not a present-but-empty result: it is an
  // incomplete payload. Leave it untouched so the upstream contract fails
  // closed, and the orphan repair can surface it honestly instead of claiming
  // the tool ran with no output.
  return false;
}

/**
 * Rewrite present-but-empty tool outputs to an explicit annotation. Synthetic
 * missing-result placeholders are non-empty and pass through untouched. No-op unless
 * the provider opts in (`annotateEmptyToolOutputs`).
 */
export function annotateEmptyResponsesToolOutputs(body: unknown, enabled: boolean): unknown {
  if (!enabled || !isPlainObject(body) || !Array.isArray(body.input)) return body;
  let changed = false;
  const input = body.input.map(item => {
    if (!isPlainObject(item) || (item.type !== "function_call_output" && item.type !== "custom_tool_call_output")) return item;
    if (!isToolOutputEmpty(item.output)) return item;
    changed = true;
    return { ...item, output: EMPTY_TOOL_OUTPUT_ANNOTATION };
  });
  return changed ? { ...body, input } : body;
}

/**
 * Preserve the text of structurally invalid tool-output items before they reach a strict
 * Responses parser. Stateful destinations may legitimately receive an output whose matching
 * call lives behind `previous_response_id`, so ordinary orphan repair cannot run universally.
 * A missing or empty `call_id`, however, cannot identify stored state on any destination.
 */
export function repairUnidentifiedToolOutputItems(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  let changed = false;
  const input = body.input.map(item => {
    if (!isPlainObject(item)
      || (item.type !== "function_call_output" && item.type !== "custom_tool_call_output")
      || (typeof item.call_id === "string" && item.call_id.length > 0)) {
      return item;
    }
    // #6764: an external task envelope is user input, not an orphaned result. Recognize it
    // before the generic repair so the summarizer and the destination see a plain user turn.
    // Any nonempty string call_id stays a tool result, as on the parsed path: the request schema
    // accepts a whitespace call_id as a function_call_output and strips the envelope fields
    // (src/responses/schema.ts), so both paths must agree that it is not task input.
    const taskInput = externalTaskInputResponsesContent(item);
    if (taskInput) {
      changed = true;
      return { type: "message", role: "user", content: taskInput };
    }
    if (!isRepairableToolOutput(item.output)) return item;
    changed = true;
    return {
      type: "message",
      role: "user",
      content: orphanedToolOutputContent(item.output),
    };
  });
  return changed ? { ...body, input } : body;
}

/**
 * Repair a forward-mode input array whose continuation context was lost. When the replay
 * expansion misses (proxy restart, unrecorded prior turn), previous_response_id is stripped
 * (the ChatGPT backend rejects it), so the delta may carry items that reference now-absent
 * prior items and 400 upstream:
 * - `function_call`/`local_shell_call`/`shell_call`/`custom_tool_call` without their paired output item
 *   ("No tool output found for tool call <call_id>"). A stateless upstream cannot resolve
 *   the pair from its own storage, so a placeholder output is synthesized to keep the
 *   turn continuable without pretending the result was real. Synthetic outputs are
 *   emitted after the complete parallel call batch, in call order alongside any real
 *   outputs, so the adjacency normalizer can still recognize the batch as one
 *   reasoning-bearing assistant turn (#1477). Gated on
 *   `synthesizeMissingCallOutputs` (stateless AND non-forward wires); forward replay keeps
 *   fail-closed behavior.
 * - `function_call_output`/`custom_tool_call_output` without their paired call item, when
 *   `repairOrphanOutputs` is enabled
 *   ("No tool call found for function call output with call_id ..."). Converted to user
 *   messages so the result text survives. `function_call_output` also pairs with
 *   `local_shell_call` (codex-rs emits shell outputs as function_call_output, and an explicit local_shell_call_output is the same result). A hosted
 *   `shell_call` is satisfied by `shell_call_output` or `function_call_output`; a missing
 *   result is still synthesized as `function_call_output`. The hosted output item itself
 *   is left unchanged.
 * - `reasoning` items ("Item 'rs_*' ... was provided without its required following item").
 *   Dropped, but only when `dropReasoning` (unexpanded miss): on a replay hit the prior
 *   reasoning chain is intact and must be preserved.
 * Runs on every forward request; with intact pairs it returns the original reference.
 */
/**
 * Repair a replayed `web_search_call` action that is missing either key.
 *
 * `webSearchAction()` in the bridge now emits both keys, but that only helps items
 * created after the fix. A conversation that already recorded
 * `{type:"search", query:"..."}` or `{type:"search", queries:[...]}` replays that stored
 * item on every subsequent turn. DeepSeek's native Responses parser requires `queries`
 * (#930) and Console Go's validator requires `query` (#3071), so upgrading alone leaves
 * those threads permanently 400ing in one direction or the other. The repair runs both
 * ways.
 *
 * Input items carry a loose schema, so a stored `queries` is not necessarily an array of
 * strings. A partly- or wholly-malformed array is left alone rather than used as a source
 * for the singular field: writing `query: 123` would satisfy the presence check and still
 * fail the validator this repair exists to satisfy, and deriving `query` from
 * `["a", 42]` would satisfy Console Go while leaving DeepSeek to reject the same replay.
 * An empty `queries: []` canonicalizes to the shape the bridge emits for an empty search,
 * keeping an existing `query` when the item has one.
 *
 * Runs on every Responses request, on both `input` items and the `action` nested inside
 * them. Returns the original reference when nothing needs repair, so the common path
 * allocates nothing.
 */
export function backfillWebSearchQueries(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  let changed = false;
  const input = body.input.map(item => {
    if (!isPlainObject(item) || item.type !== "web_search_call") return item;
    const action = item.action;
    if (!isPlainObject(action) || action.type !== "search") return item;
    // Repair whichever side is missing so both strict parsers pass:
    // DeepSeek native Responses requires `queries`; Console Go requires `query`.
    const rep: Record<string, unknown> = { ...action };
    let itemChanged = false;
    const hasQuery = typeof action.query === "string";
    const queries = Array.isArray(action.queries) ? action.queries : undefined;
    if (queries !== undefined && queries.length === 0) {
      // An empty array satisfies neither validator. Canonicalize to the empty-search
      // shape the bridge emits, keeping an existing query rather than discarding it.
      const query = hasQuery ? action.query as string : "";
      rep.query = query;
      rep.queries = [query];
      itemChanged = true;
    } else if (!hasQuery && queries !== undefined) {
      // A plural array is only a usable source for the singular field when EVERY member
      // is a string: deriving `query` from a partly-malformed array would satisfy Console
      // Go while leaving DeepSeek to reject the same replay. Wholly malformed arrays are
      // left untouched — coercing or dropping members would invent semantics the stored
      // item never had.
      if (queries.every(entry => typeof entry === "string")) {
        rep.query = queries[0];            // multi-query item recorded before the fix
        itemChanged = true;
      }
    } else if (hasQuery && queries === undefined) {
      rep.queries = [action.query];        // single-query item recorded before the fix
      itemChanged = true;
    }
    if (itemChanged) changed = true;
    return itemChanged ? { ...item, action: rep } : item;
  });
  return changed ? { ...body, input } : body;
}

/**
 * Give a bridged destination back its own search call and result (issue #4587).
 *
 * When `providers.<name>.webSearchBridge` is armed, the proxy intercepts the destination's
 * `function_call` named `web_search`, runs the search, and shows the CALLER a hosted
 * `web_search_call` cell. The caller stores that cell and replays it on every later turn, so the
 * destination receives an item type it never produced, carrying a query and sources but no result.
 * It typically responds by searching again.
 *
 * This restores the exchange the destination actually had: the cell becomes the destination's own
 * `function_call`, immediately followed by the `function_call_output` the bridge produced for
 * it, in the cell's original position. It runs before the first leg of the next turn is
 * dispatched, which is the only place it can run — by the time the bridge wraps a turn, that
 * turn's first leg is already on the wire.
 *
 * Three things it deliberately does not do:
 *   - It never re-runs a search. A missing memo entry means the result is gone, and paying for a
 *     second search would answer the model with a different search than its history claims.
 *   - It never invents result text. A miss leaves the item exactly as the caller sent it, which is
 *     the behaviour every unbridged conversation already has.
 *   - It never restores a call id the body already carries. If the history somehow holds that
 *     `function_call` too, emitting a second one would be a duplicate the upstream must reject.
 *
 * Entries are scoped to the caller principal, conversation and exact serving identity, so a
 * history replayed by another caller or against a different provider, model, destination or
 * credential cannot resurrect a call that pairing never made. Callers pass `undefined` for any
 * provider without the bridge armed and for a caller with no principal, and the common path then
 * returns the original reference.
 */
export function restoreBridgedWebSearchCalls(body: unknown, destinationScope: string | undefined): unknown {
  if (destinationScope === undefined) return body;
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  const input = body.input;

  // Cheap pre-check: nothing to do for a conversation that carries no hosted search cell at all,
  // which is every turn before the model's first bridged search.
  let hasCell = false;
  for (const item of input) {
    if (isPlainObject(item) && item.type === "web_search_call" && typeof item.id === "string") {
      hasCell = true;
      break;
    }
  }
  if (!hasCell) return body;

  const occupiedCallIds = new Set<string>();
  for (const item of input) {
    if (isPlainObject(item) && typeof item.call_id === "string") occupiedCallIds.add(item.call_id);
  }

  let changed = false;
  const restored: unknown[] = [];
  for (const item of input) {
    if (isPlainObject(item) && item.type === "web_search_call" && typeof item.id === "string") {
      const memo = peekBridgeSearchReplay(destinationScope, item.id);
      if (memo && !occupiedCallIds.has(memo.callId)) {
        changed = true;
        occupiedCallIds.add(memo.callId);
        const fnCall: Record<string, unknown> = {
          type: "function_call",
          ...(memo.sourceItemId ? { id: memo.sourceItemId } : {}),
          call_id: memo.callId,
          name: memo.name,
          // The bridge records the complete arguments text from the call's own done frame; the
          // empty-object fallback matches what a continuation leg would have sent.
          arguments: memo.argumentsText.length > 0 ? memo.argumentsText : "{}",
        };
        const fnOutput: Record<string, unknown> = {
          type: "function_call_output",
          call_id: memo.callId,
          output: memo.output,
        };
        copyItemProvenance(item, fnCall);
        copyItemProvenance(item, fnOutput);
        restored.push(fnCall);
        restored.push(fnOutput);
        continue;
      }
    }
    restored.push(item);
  }
  return changed ? { ...body, input: restored } : body;
}

export function repairOrphanedInputItems(
  body: unknown,
  dropReasoning: boolean,
  synthesizeMissingCallOutputs = false,
  repairOrphanOutputs = true,
): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  const input = body.input;

  const functionCallIds = new Set<string>();
  const customCallIds = new Set<string>();
  const functionOutputIds = new Set<string>();
  const customOutputIds = new Set<string>();
  const mixedOwners = new Map<string, { batch: number; kinds: number; ambiguous: boolean }>();
  let batch = 0;
  let sawOutput = false;
  for (const item of input) {
    if (!isPlainObject(item) || typeof item.call_id !== "string") {
      batch += 1;
      sawOutput = false;
      continue;
    }
    const id = item.call_id;
    let kind = 0;
    let output = false;
    if (item.type === "function_call" || item.type === "local_shell_call") {
      functionCallIds.add(id);
      kind = 1;
    } else if (item.type === "shell_call") {
      functionCallIds.add(id);
      kind = 2;
    } else if (item.type === "custom_tool_call") {
      customCallIds.add(id);
    } else if (item.type === "function_call_output" || item.type === "local_shell_call_output") {
      functionOutputIds.add(id);
      kind = 4;
      output = true;
    } else if (item.type === "shell_call_output") {
      functionOutputIds.add(id);
      kind = 8;
      output = true;
    } else if (item.type === "custom_tool_call_output") {
      customOutputIds.add(id);
      output = true;
    } else {
      batch += 1;
      sawOutput = false;
      continue;
    }
    if (!output && sawOutput) batch += 1;
    sawOutput = output;
    if (kind === 0) continue;
    const prior = mixedOwners.get(id);
    if (!prior) mixedOwners.set(id, { batch, kinds: kind, ambiguous: false });
    else if (prior.batch !== batch || (prior.kinds & kind) !== 0) prior.ambiguous = true;
    else prior.kinds |= kind;
  }

  let changed = false;
  const repaired: unknown[] = [];
  const syntheticKeys = new Set<string>();
  const pendingSyntheticOutputs: unknown[] = [];
  const flushPendingSyntheticOutputs = (): void => {
    if (pendingSyntheticOutputs.length === 0) return;
    repaired.push(...pendingSyntheticOutputs);
    pendingSyntheticOutputs.length = 0;
  };
  for (const item of input) {
    if (!isPlainObject(item)) { flushPendingSyntheticOutputs(); repaired.push(item); continue; }
    if (dropReasoning && item.type === "reasoning") { changed = true; continue; }
    // A hosted shell result, or an explicit local shell result, whose call is absent is the same
    // orphan as a function output. Keep its text as a labeled user message. Leaving the local
    // shell item in place also makes adjacency normalization refuse every other pair.
    if ((item.type === "shell_call_output" || item.type === "local_shell_call_output") && repairOrphanOutputs) {
      const callId = typeof item.call_id === "string" ? item.call_id : "";
      if (callId.length > 0 && !functionCallIds.has(callId)) {
        flushPendingSyntheticOutputs();
        changed = true;
        const text = hostedShellOutputText(item.output);
        const msg: Record<string, unknown> = {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `[tool output for ${callId}]${text ? `\n${text}` : ""}` }],
        };
        copyItemProvenance(item, msg);
        repaired.push(msg);
        continue;
      }
    }
    const isFnOutput = item.type === "function_call_output";
    const isCustomOutput = item.type === "custom_tool_call_output";
    if (isFnOutput || isCustomOutput) {
      flushPendingSyntheticOutputs();
      // Same rule as repairUnidentifiedToolOutputItems: a nonempty string call_id is a tool result
      // on the parsed path (the schema strips the envelope fields), so it is never task input here.
      const hasStringCallId = typeof item.call_id === "string" && item.call_id.length > 0;
      const taskInput = isFnOutput && !hasStringCallId ? externalTaskInputResponsesContent(item) : undefined;
      if (taskInput) {
        changed = true;
        repaired.push(copyItemProvenance(item, { type: "message", role: "user", content: taskInput }));
        continue;
      }
      const callId = typeof item.call_id === "string" ? item.call_id : "";
      const paired = isFnOutput ? functionCallIds.has(callId) : customCallIds.has(callId);
      const usableOutput = isRepairableToolOutput(item.output);
      // A known orphan call is still useful as a labeled user message even when its output is
      // incomplete. With no call id and no output, preserve the invalid item so validation fails
      // closed rather than pretending any tool result exists.
      const knownNullOutput = callId.length > 0 && item.output == null;
      if (repairOrphanOutputs && !paired && (knownNullOutput || usableOutput)) {
        changed = true;
        const msg: Record<string, unknown> = {
          type: "message",
          role: "user",
          content: orphanedToolOutputContent(item.output, callId),
        };
        copyItemProvenance(item, msg);
        repaired.push(msg);
        continue;
      }
    }
    const isFnCall = item.type === "function_call" || item.type === "local_shell_call" || item.type === "shell_call";
    const isCustomCall = item.type === "custom_tool_call";
    if (isFnCall || isCustomCall) {
      repaired.push(item);
      if (synthesizeMissingCallOutputs) {
        const callId = typeof item.call_id === "string" ? item.call_id : "";
        const hasOutput = isFnCall ? functionOutputIds.has(callId) : customOutputIds.has(callId);
        if (!hasOutput && callId) {
          changed = true;
          const name = typeof item.name === "string" && item.name.length > 0 ? item.name : callId;
          const text = `[ocx] no tool result was recorded for "${name}"; execution status unknown — do not treat this as success, failure, or user-provided input.`;
          syntheticKeys.add(`${isFnCall ? "function" : "custom"}:${callId}`);
          const synthetic: Record<string, unknown> = isFnCall
            ? { type: "function_call_output", call_id: callId, output: text }
            : { type: "custom_tool_call_output", call_id: callId, output: text };
          copyItemProvenance(item, synthetic);
          pendingSyntheticOutputs.push(synthetic);
        }
      }
      continue;
    }
    flushPendingSyntheticOutputs();
    repaired.push(item);
  }
  flushPendingSyntheticOutputs();

  // Only a complete, unambiguous mix inside one original batch establishes
  // typed result ownership; a later turn cannot retroactively supply a pair.
  const hasCompleteMixedPairs = (id: string): boolean => {
    const owner = mixedOwners.get(id);
    return owner !== undefined && !owner.ambiguous && owner.kinds === (1 | 2 | 4 | 8);
  };

  const callKeyOf = (item: unknown): string | null => {
    if (!isPlainObject(item) || typeof item.call_id !== "string") return null;
    if (item.type === "shell_call" && hasCompleteMixedPairs(item.call_id)) return `hosted-shell:${item.call_id}`;
    if (item.type === "function_call" || item.type === "local_shell_call" || item.type === "shell_call") return `function:${item.call_id}`;
    if (item.type === "custom_tool_call") return `custom:${item.call_id}`;
    return null;
  };
  const outputKeyOf = (item: unknown): string | null => {
    if (!isPlainObject(item) || typeof item.call_id !== "string") return null;
    if (item.type === "shell_call_output" && hasCompleteMixedPairs(item.call_id)) return `hosted-shell:${item.call_id}`;
    if (item.type === "function_call_output" || item.type === "shell_call_output" || item.type === "local_shell_call_output") return `function:${item.call_id}`;
    if (item.type === "custom_tool_call_output") return `custom:${item.call_id}`;
    return null;
  };
  const reorderBatchOutputs = (items: unknown[]): unknown[] => {
    const ordered: unknown[] = [];
    const claimedOutputIndexes = new Set<number>();
    const outputIndexesByKey = new Map<string, { indexes: number[]; offset: number }>();
    for (let outputIndex = 0; outputIndex < items.length; outputIndex += 1) {
      const outputKey = outputKeyOf(items[outputIndex]);
      if (outputKey === null) continue;
      const bucket = outputIndexesByKey.get(outputKey);
      if (bucket) bucket.indexes.push(outputIndex);
      else outputIndexesByKey.set(outputKey, { indexes: [outputIndex], offset: 0 });
    }
    let index = 0;
    while (index < items.length) {
      if (claimedOutputIndexes.has(index)) { index += 1; continue; }
      const key = callKeyOf(items[index]);
      if (key === null) { ordered.push(items[index]); index += 1; continue; }
      const batch: unknown[] = [];
      const batchKeys: string[] = [];
      let cursor = index;
      while (cursor < items.length) {
        const nextKey = callKeyOf(items[cursor]);
        if (nextKey === null) break;
        batch.push(items[cursor]);
        batchKeys.push(nextKey);
        cursor += 1;
      }
      const hasSynthetic = batchKeys.some(batchKey => syntheticKeys.has(batchKey));
      if (!hasSynthetic) {
        ordered.push(...batch);
        index = cursor;
        continue;
      }
      const batchOutputs: unknown[] = [];
      for (const batchKey of batchKeys) {
        const bucket = outputIndexesByKey.get(batchKey);
        if (!bucket) continue;
        while (bucket.offset < bucket.indexes.length && bucket.indexes[bucket.offset]! < cursor) {
          bucket.offset += 1;
        }
        while (bucket.offset < bucket.indexes.length) {
          const outputIndex = bucket.indexes[bucket.offset]!;
          bucket.offset += 1;
          if (claimedOutputIndexes.has(outputIndex)) continue;
          claimedOutputIndexes.add(outputIndex);
          batchOutputs.push(items[outputIndex]);
          break;
        }
      }
      ordered.push(...batch, ...batchOutputs);
      index = cursor;
    }
    return ordered;
  };

  return changed ? { ...body, input: reorderBatchOutputs(repaired) } : body;
}

/**
 * Make unambiguous Responses tool batches contiguous for upstream parsers that require it.
 *
 * [Decision Log]
 * - 목적과 의도: Keep Codex hook-injected developer context without splitting a parallel tool-call turn away from its reasoning or making a strict upstream reject matching results.
 * - 기존 구현 및 제약 조건: The orphan repair verifies only pair presence, while the original pair-by-pair reorder turned `reasoning, call A, call B, output A, output B` into two assistant turns and made DeepSeek reject call B for missing reasoning (#1477).
 * - 검토한 주요 대안: Disable parallel calls (DeepSeek always enables them); duplicate reasoning per call; reorder each pair; or normalize the complete unambiguous call batch.
 * - 선택한 방식: Treat calls emitted before the first matched result as one batch, emit all calls followed by their matched outputs, and preserve intervening non-tool items immediately after the batch.
 * - 다른 대안 대신 이 방식을 선택한 이유: Batch normalization matches the Responses parallel-call shape without fabricating reasoning, while the provider gate and unique-pair requirement keep the blast radius narrow.
 * - 장점, 단점 및 영향: DeepSeek keeps one reasoning-bearing assistant turn for parallel calls and still accepts hook-interleaved single calls; tolerant providers stay byte/order equivalent, and duplicate, missing, or backwards call/result pairs are not guessed.
 */
export function normalizeResponsesToolResultAdjacency(body: unknown): unknown {
  return normalizeAdjacentToolBatches(mergeRepeatedResponsesToolOutputs(body));
}

type ToolOutputContent = string | unknown[];

function toolOutputParts(output: ToolOutputContent): unknown[] {
  if (Array.isArray(output)) return output;
  return output.length > 0 ? [{ type: "input_text", text: output }] : [];
}

/**
 * Join every output recorded for one Responses tool call into that call's first output.
 *
 * Codex code mode records several `custom_tool_call_output` items for one `exec` call: the yield
 * marker (`Script running with cell ID N`), then each `notify()`/late cell output, sometimes after a
 * later `wait` call. Tolerant upstreams accept that history. Strict OpenAI-compatible destinations
 * reject it — DeepSeek answers `Duplicate tool output for call_id`, and OpenGateway's Responses API
 * answers `Messages with role 'tool' must be a response to a preceding message with 'tool_calls'`
 * — so every later turn of the thread fails, and the adjacency pass below refuses the whole body
 * because the pair is not unique.
 *
 * Only an unambiguous shape is merged: exactly one matching call, and every output after it.
 * Outputs are joined once in arrival order at the first output's position (the same rule the
 * ollama-native mapper uses since #6576), so no content is dropped and no call is fabricated.
 * String outputs stay strings when every piece is a string; otherwise all pieces become content
 * parts. Reused call ids, outputs without a call, and outputs before their call stay untouched.
 * An explicit local_shell_call_output stays out of this merge: its output is a JSON string, and
 * joining two of them is not valid JSON.
 */
export function mergeRepeatedResponsesToolOutputs(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  const input = body.input;
  const calls = new Map<string, number[]>();
  const outputs = new Map<string, number[]>();
  const record = (map: Map<string, number[]>, key: string, index: number): void => {
    const existing = map.get(key);
    if (existing) existing.push(index);
    else map.set(key, [index]);
  };
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index];
    if (!isPlainObject(item) || typeof item.call_id !== "string" || item.call_id.length === 0) continue;
    if (item.type === "function_call" || item.type === "local_shell_call") record(calls, `function:${item.call_id}`, index);
    else if (item.type === "custom_tool_call") record(calls, `custom:${item.call_id}`, index);
    else if (item.type === "function_call_output") record(outputs, `function:${item.call_id}`, index);
    else if (item.type === "custom_tool_call_output") record(outputs, `custom:${item.call_id}`, index);
  }

  const merged = new Map<number, unknown>();
  const dropped = new Set<number>();
  for (const [key, outputIndices] of outputs) {
    if (outputIndices.length < 2) continue;
    const callIndices = calls.get(key);
    if (!callIndices || callIndices.length !== 1 || outputIndices[0]! < callIndices[0]!) continue;
    const pieces: ToolOutputContent[] = [];
    let readable = true;
    for (const outputIndex of outputIndices) {
      const output = (input[outputIndex] as Record<string, unknown>).output;
      if (typeof output === "string" || Array.isArray(output)) pieces.push(output);
      else readable = false;
    }
    if (!readable) continue;
    const allText = pieces.every((piece): piece is string => typeof piece === "string");
    const joined = allText
      ? pieces.filter(piece => piece.length > 0).join("\n\n")
      : pieces.flatMap(toolOutputParts);
    const [first, ...rest] = outputIndices;
    merged.set(first!, { ...(input[first!] as Record<string, unknown>), output: joined });
    for (const index of rest) dropped.add(index);
  }
  if (merged.size === 0) return body;

  const next: unknown[] = [];
  for (let index = 0; index < input.length; index += 1) {
    if (dropped.has(index)) continue;
    next.push(merged.has(index) ? merged.get(index) : input[index]);
  }
  return { ...body, input: next };
}

function normalizeAdjacentToolBatches(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  const input = body.input;
  const calls = new Map<string, number[]>();
  const outputs = new Map<string, number[]>();

  const appendIndex = (map: Map<string, number[]>, key: string, index: number): void => {
    const existing = map.get(key);
    if (existing) existing.push(index);
    else map.set(key, [index]);
  };

  // A placeholder for a dangling shell_call is a function_call_output, but the call stays a
  // shell_call. Indexing that output with no call makes this pass return the body unchanged
  // and skips every other batch. Ignore only that placeholder. A real shell_call_output is
  // not indexed here, so a complete hosted pair still does not join the reordering.
  const shellIds = new Set<string>();
  const functionIds = new Set<string>();
  for (const item of input) {
    if (!isPlainObject(item) || typeof item.call_id !== "string" || item.call_id.length === 0) continue;
    if (item.type === "shell_call") shellIds.add(item.call_id);
    else if (item.type === "function_call" || item.type === "local_shell_call") functionIds.add(item.call_id);
  }
  const shellOnly = new Set([...shellIds].filter(id => !functionIds.has(id)));
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index];
    if (!isPlainObject(item) || typeof item.call_id !== "string" || item.call_id.length === 0) continue;
    if (item.type === "function_call" || item.type === "local_shell_call") {
      appendIndex(calls, `function:${item.call_id}`, index);
    } else if (item.type === "custom_tool_call") {
      appendIndex(calls, `custom:${item.call_id}`, index);
    } else if (item.type === "function_call_output" || item.type === "local_shell_call_output") {
      if (shellOnly.has(item.call_id)) continue;
      appendIndex(outputs, `function:${item.call_id}`, index);
    } else if (item.type === "custom_tool_call_output") {
      appendIndex(outputs, `custom:${item.call_id}`, index);
    }
  }

  const pairs: Array<{ callIndex: number; outputIndex: number }> = [];
  for (const [key, callIndices] of calls) {
    const outputIndices = outputs.get(key);
    if (!outputIndices) return body;
    if (callIndices.length !== 1 || outputIndices.length !== 1) return body;
    const callIndex = callIndices[0]!;
    const outputIndex = outputIndices[0]!;
    if (outputIndex <= callIndex) return body;
    pairs.push({ callIndex, outputIndex });
  }
  // Reject any collected output that lacks exactly one matching call. A lone or
  // duplicated output is ambiguous, and normalizing on top of it could sever a
  // result from the reasoning-bearing call turn it belongs to.
  for (const [key, outputIndices] of outputs) {
    const callIndices = calls.get(key);
    if (!callIndices || callIndices.length !== 1 || outputIndices.length !== 1) return body;
  }
  pairs.sort((left, right) => left.callIndex - right.callIndex);

  const movedIndices = new Set<number>();
  const batchAt = new Map<number, unknown[]>();
  for (let cursor = 0; cursor < pairs.length;) {
    const group = [pairs[cursor]!];
    let firstOutputIndex = pairs[cursor]!.outputIndex;
    let next = cursor + 1;
    while (next < pairs.length && pairs[next]!.callIndex < firstOutputIndex) {
      group.push(pairs[next]!);
      firstOutputIndex = Math.min(firstOutputIndex, pairs[next]!.outputIndex);
      next += 1;
    }

    // Within one reasoning turn the outputs must appear in the same order as their
    // calls. If they are reversed, normalizing would fabricate a new output order;
    // leave the ambiguous history untouched instead.
    for (let groupIndex = 1; groupIndex < group.length; groupIndex += 1) {
      if (group[groupIndex]!.outputIndex < group[groupIndex - 1]!.outputIndex) return body;
    }

    const batch = [
      ...group.map(pair => input[pair.callIndex]),
      ...group.map(pair => input[pair.outputIndex]),
    ];
    const anchor = group[0]!.callIndex;
    const alreadyContiguous = batch.every((item, offset) => input[anchor + offset] === item);
    if (!alreadyContiguous) {
      batchAt.set(anchor, batch);
      for (const pair of group) {
        movedIndices.add(pair.callIndex);
        movedIndices.add(pair.outputIndex);
      }
    }
    cursor = next;
  }
  if (batchAt.size === 0) return body;

  const normalized: unknown[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const batch = batchAt.get(index);
    if (batch) normalized.push(...batch);
    if (!movedIndices.has(index)) normalized.push(input[index]);
  }
  return { ...body, input: normalized };
}
