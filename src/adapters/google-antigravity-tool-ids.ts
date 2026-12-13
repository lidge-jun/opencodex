/**
 * Antigravity Claude missing tool-call ID synthesis (ported from CLIProxyAPI 0037714).
 *
 * Gemini-shaped payloads may omit `functionCall.id` and `functionResponse.id`, because Gemini
 * pairs calls and responses by position/name. Antigravity translates Claude targets to Anthropic
 * Messages where every `tool_use.id` and `tool_result.tool_use_id` is required and must match.
 *
 * Preserves every existing non-empty string ID verbatim and synthesizes unique paired `call_<N>`
 * IDs across single, parallel, partial-ID, nameless-result, and consecutive-call exchanges.
 */

interface ToolPartRef {
  part: Record<string, unknown>;
  fieldKey: "functionCall" | "functionResponse";
  target: Record<string, unknown>;
  name: string;
  id: string;
  hasId: boolean;
}

interface ToolExchange {
  calls: ToolPartRef[];
  responses: ToolPartRef[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readToolRef(
  part: Record<string, unknown>,
  fieldKey: "functionCall" | "functionResponse",
): ToolPartRef | undefined {
  const target = part[fieldKey];
  if (!isPlainRecord(target)) return undefined;
  const rawId = typeof target.id === "string" && target.id.trim().length > 0 ? target.id : "";
  const rawName = typeof target.name === "string" ? target.name.trim() : "";
  return {
    part,
    fieldKey,
    target,
    name: rawName,
    id: rawId,
    hasId: rawId.length > 0,
  };
}

/**
 * Fill missing `functionCall.id` and `functionResponse.id` in place for Antigravity Claude models.
 * Returns true if any part was modified; non-Claude models and already-complete payloads return false.
 */
export function ensureAntigravityClaudeToolCallIds(modelName: string, contents: unknown[]): boolean {
  if (!/claude/i.test(modelName) || !Array.isArray(contents) || contents.length === 0) {
    return false;
  }

  const usedIds = new Set<string>();
  const exchanges: ToolExchange[] = [];
  let hasMissing = false;
  let current: ToolExchange | undefined;

  for (const rawContent of contents) {
    if (!isPlainRecord(rawContent) || !Array.isArray(rawContent.parts)) {
      current = undefined;
      continue;
    }
    const callsInTurn: ToolPartRef[] = [];
    const responsesInTurn: ToolPartRef[] = [];
    for (const rawPart of rawContent.parts) {
      if (!isPlainRecord(rawPart)) continue;
      const callRef = readToolRef(rawPart, "functionCall");
      if (callRef) {
        if (callRef.hasId) {
          usedIds.add(callRef.id);
        } else {
          hasMissing = true;
        }
        callsInTurn.push(callRef);
      }
      const respRef = readToolRef(rawPart, "functionResponse");
      if (respRef) {
        if (respRef.hasId) usedIds.add(respRef.id);
        else hasMissing = true;
        responsesInTurn.push(respRef);
      }
    }

    if (callsInTurn.length > 0 && responsesInTurn.length === 0) {
      if (current && current.responses.length === 0) {
        current.calls.push(...callsInTurn);
      } else {
        current = { calls: [...callsInTurn], responses: [] };
        exchanges.push(current);
      }
    } else if (responsesInTurn.length > 0 && callsInTurn.length === 0) {
      if (current) {
        current.responses.push(...responsesInTurn);
      } else {
        exchanges.push({ calls: [], responses: [...responsesInTurn] });
      }
    } else if (callsInTurn.length > 0 && responsesInTurn.length > 0) {
      current = { calls: [...callsInTurn], responses: [...responsesInTurn] };
      exchanges.push(current);
    } else {
      current = undefined;
    }
  }

  if (!hasMissing || exchanges.length === 0) return false;

  let seq = 0;
  const nextSyntheticId = (): string => {
    while (true) {
      seq += 1;
      const candidate = `call_${seq}`;
      if (!usedIds.has(candidate)) {
        usedIds.add(candidate);
        return candidate;
      }
    }
  };

  let modified = false;
  for (const exchange of exchanges) {
    // Pass 0: reserve existing exact call<->response ID matches first.
    const claimedCallIndices = new Set<number>();
    const claimedResponseIndices = new Set<number>();
    for (let ri = 0; ri < exchange.responses.length; ri++) {
      const resp = exchange.responses[ri]!;
      if (!resp.hasId) continue;
      const ci = exchange.calls.findIndex((call, i) => !claimedCallIndices.has(i) && call.hasId && call.id === resp.id);
      if (ci >= 0) {
        claimedCallIndices.add(ci);
        claimedResponseIndices.add(ri);
      }
    }

    // Pass 0b: named reverse partial-ID pairing — reuse an unmatched explicit response ID on a
    // matching ID-less functionCall by tool name before any positional pairing.
    for (let ri = 0; ri < exchange.responses.length; ri++) {
      const resp = exchange.responses[ri]!;
      if (!resp.hasId || !resp.name || claimedResponseIndices.has(ri)) continue;
      const ci = exchange.calls.findIndex((call, i) => !claimedCallIndices.has(i) && !call.hasId && call.name === resp.name);
      if (ci >= 0) {
        const call = exchange.calls[ci]!;
        call.id = resp.id;
        call.target.id = resp.id;
        call.hasId = true;
        claimedCallIndices.add(ci);
        claimedResponseIndices.add(ri);
        modified = true;
      }
    }

    // Pass 0c: reserve unclaimed calls that match an ID-less named response so positional reverse
    // pairing below cannot steal a call owned by a later named response.
    const reservedForNamedResponses = new Set<number>();
    for (let ri = 0; ri < exchange.responses.length; ri++) {
      const resp = exchange.responses[ri]!;
      if (resp.hasId || !resp.name || claimedResponseIndices.has(ri)) continue;
      const ci = exchange.calls.findIndex(
        (call, i) => !claimedCallIndices.has(i) && !reservedForNamedResponses.has(i) && call.name === resp.name,
      );
      if (ci >= 0) reservedForNamedResponses.add(ci);
    }

    // Pass 0d: positional reverse partial-ID pairing for remaining unmatched explicit response IDs.
    for (let ri = 0; ri < exchange.responses.length; ri++) {
      const resp = exchange.responses[ri]!;
      if (!resp.hasId || claimedResponseIndices.has(ri)) continue;
      const ci = exchange.calls.findIndex(
        (call, i) => !claimedCallIndices.has(i) && !reservedForNamedResponses.has(i) && !call.hasId,
      );
      if (ci >= 0) {
        const call = exchange.calls[ci]!;
        call.id = resp.id;
        call.target.id = resp.id;
        call.hasId = true;
        claimedCallIndices.add(ci);
        claimedResponseIndices.add(ri);
        modified = true;
      }
    }

    // Pass 1: assign synthetic IDs to any remaining functionCall missing an ID.
    for (const call of exchange.calls) {
      if (!call.hasId) {
        call.id = nextSyntheticId();
        call.target.id = call.id;
        call.hasId = true;
        modified = true;
      }
    }

    // Pass 2: match missing-ID responses by tool name first (FIFO).
    for (const resp of exchange.responses) {
      if (resp.hasId || !resp.name) continue;
      const idx = exchange.calls.findIndex((call, i) => !claimedCallIndices.has(i) && call.name === resp.name);
      if (idx >= 0) {
        claimedCallIndices.add(idx);
        resp.id = exchange.calls[idx]!.id;
        resp.target.id = resp.id;
        resp.hasId = true;
        modified = true;
      }
    }

    // Pass 3: match remaining missing-ID responses (including nameless ones) positionally.
    for (const resp of exchange.responses) {
      if (resp.hasId) continue;
      const idx = exchange.calls.findIndex((_, i) => !claimedCallIndices.has(i));
      if (idx >= 0) {
        claimedCallIndices.add(idx);
        resp.id = exchange.calls[idx]!.id;
      } else {
        resp.id = nextSyntheticId();
      }
      resp.target.id = resp.id;
      resp.hasId = true;
      modified = true;
    }
  }

  return modified;
}
