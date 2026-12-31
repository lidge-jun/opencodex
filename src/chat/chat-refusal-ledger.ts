import type { TranslatorBudget } from "../lib/translator-budget";
import { refusalTranslationError } from "./outbound-errors";
import { appendedUtf8Bytes, isRec, type Rec } from "./outbound-wire";

export function createChatRefusalLedger(translatorBudget: TranslatorBudget) {
  // Raw output/content positions are the ordering authority; IDs only constrain identity.
  // Charge a fixed entry allowance as well as keys/IDs so empty parts remain bounded.
  const refusalEntryBytes = 64;
  const refusalItems = new Map<number, {
    id?: string;
    parts: Map<number, { text: string; bytes: number; present: boolean }>;
  }>();
  const refusalIndexById = new Map<string, number>();
  let refusalMetadataBytes = 0;
  let refusalTextBytes = 0;
  const releaseRefusals = () => {
    refusalItems.clear();
    refusalIndexById.clear();
    translatorBudget.releaseRetained(refusalMetadataBytes, { kind: "item_ids" });
    translatorBudget.releaseRetained(refusalTextBytes, { kind: "retained_collectors" });
    refusalMetadataBytes = 0;
    refusalTextBytes = 0;
  };

  const position = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw refusalTranslationError();
    }
    return value;
  };
  const chargeRefusalMetadata = (bytes: number) => {
    translatorBudget.chargeRetained(bytes, { kind: "item_ids" });
    refusalMetadataBytes += bytes;
  };

  const refusalItem = (outputIndex: unknown, source: Rec, idField: string) => {
    const index = position(outputIndex);
    const hasId = Object.hasOwn(source, idField);
    const candidate = source[idField];
    if (hasId && typeof candidate !== "string") throw refusalTranslationError();
    let item = refusalItems.get(index);
    if (!item) {
      chargeRefusalMetadata(refusalEntryBytes + Buffer.byteLength(String(index)));
      item = { parts: new Map() };
      refusalItems.set(index, item);
    }
    if (hasId && typeof candidate === "string") {
      const knownIndex = refusalIndexById.get(candidate);
      if (knownIndex !== undefined && knownIndex !== index) throw refusalTranslationError();
      if (item.id !== undefined && item.id !== candidate) throw refusalTranslationError();
      if (item.id === undefined) {
        chargeRefusalMetadata(refusalEntryBytes + Buffer.byteLength(candidate));
        item.id = candidate;
        refusalIndexById.set(candidate, index);
      }
    }
    return item;
  };

  const retainRefusal = (outputIndex: unknown, contentIndex: unknown, source: Rec,
    idField: string, evidence: Rec, field: string, delta = false) => {
    const item = refusalItem(outputIndex, source, idField);
    const index = position(contentIndex);
    let part = item.parts.get(index);
    if (!part) {
      chargeRefusalMetadata(refusalEntryBytes + Buffer.byteLength(String(index)));
      part = { text: "", bytes: 0, present: false };
      item.parts.set(index, part);
    }
    if (!Object.hasOwn(evidence, field)) {
      if (delta) throw refusalTranslationError();
      return;
    }
    const candidate = evidence[field];
    if (typeof candidate !== "string") throw refusalTranslationError();
    part.present = true;
    if (!delta) {
      // Equal, empty, and stale-prefix snapshots add no evidence; never erase deltas.
      if (part.text.startsWith(candidate)) return;
      if (!candidate.startsWith(part.text)) throw refusalTranslationError();
    }
    const nextBytes = delta ? appendedUtf8Bytes(part.text, part.bytes, candidate) : Buffer.byteLength(candidate);
    const reservation = translatorBudget.reserveTransient(nextBytes, { kind: "retained_collectors" });
    try {
      const next = delta ? part.text + candidate : candidate;
      reservation.commitRetained();
      translatorBudget.releaseRetained(part.bytes, { kind: "retained_collectors" });
      refusalTextBytes += nextBytes - part.bytes;
      part.text = next;
      part.bytes = nextBytes;
    } catch (error) {
      reservation.release();
      throw error;
    }
  };

  const snapshotRefusalItem = (outputIndex: unknown, item: Rec) => {
    const existing = typeof outputIndex === "number" ? refusalItems.get(outputIndex) : undefined;
    // Sparse final snapshots may omit type/content but cannot change a known ID.
    if (Object.hasOwn(item, "id")
      && (existing || (typeof item.id === "string" && refusalIndexById.has(item.id)))) {
      refusalItem(outputIndex, item, "id");
    }
    if (item.type !== "message") {
      if (existing && existing.parts.size > 0 && item.type !== undefined) throw refusalTranslationError();
      return;
    }
    // Ordinary messages can share an index with a hidden reasoning item.
    // Only refusal evidence makes that index subject to ID consistency checks.
    const hasRefusalPart = Array.isArray(item.content)
      && item.content.some(part => isRec(part) && part.type === "refusal");
    if (!existing && !hasRefusalPart) return;
    const known = refusalItem(outputIndex, item, "id");
    if (!Array.isArray(item.content)) return;
    item.content.forEach((part: unknown, contentIndex: number) => {
      if (!isRec(part)) return;
      if (part.type === "refusal") {
        retainRefusal(outputIndex, contentIndex, item, "id", part, "refusal");
      } else if (part.type !== undefined && known.parts.has(contentIndex)) {
        throw refusalTranslationError();
      }
    });
  };
  const snapshotRefusals = (response: Rec) => {
    if (!Array.isArray(response.output)) return;
    response.output.forEach((item: unknown, outputIndex: number) => {
      if (isRec(item)) snapshotRefusalItem(outputIndex, item);
    });
  };

  function outputItem(data: Rec, item: Rec): void {
    snapshotRefusalItem(data.output_index, item);
    if (item.type === "message" && Object.hasOwn(data, "item_id")
      && typeof data.output_index === "number" && refusalItems.has(data.output_index)) {
      refusalItem(data.output_index, data, "item_id");
    }
  }

  function contentPart(data: Rec): void {
    const part = isRec(data.part) ? data.part : null;
    if (part?.type === "refusal") {
      retainRefusal(data.output_index, data.content_index, data, "item_id", part, "refusal");
    } else if (typeof data.output_index === "number" && refusalItems.has(data.output_index)) {
      const item = refusalItem(data.output_index, data, "item_id");
      if (part?.type !== undefined && item.parts.has(position(data.content_index))) throw refusalTranslationError();
    }
  }

  function refusal(data: Rec, delta: boolean): void {
    retainRefusal(data.output_index, data.content_index, data, "item_id", data, delta ? "delta" : "refusal", delta);
  }

  function flush(emit: (text: string) => void): void {
    for (const [, item] of [...refusalItems.entries()].sort(([a], [b]) => a - b)) {
      for (const [, part] of [...item.parts.entries()].sort(([a], [b]) => a - b)) {
        if (part.present) emit(part.text);
      }
    }
  }

  return { outputItem, contentPart, refusal, snapshotRefusals, flush, release: releaseRefusals };
}
