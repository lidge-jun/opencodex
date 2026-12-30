import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";

export const MAX_CURSOR_PROTO_FIELDS = 128;
const MAX_ERROR_DETAIL_VALUE_CHARS = 16_384;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export type BoundedProtoFieldResult = "handled" | "skip" | "reject";

/**
 * Walk wire fields of a bounded protobuf message while rejecting deprecated group tags.
 * `onOverflow: "reject"` fails closed above `maxFields`; `"stop"` returns the partial decode.
 */
export function readBoundedProtoFields(
  bytes: Uint8Array,
  maxFields: number,
  onOverflow: "reject" | "stop",
  visit: (field: number, wire: WireType, reader: BinaryReader) => BoundedProtoFieldResult,
): boolean {
  const reader = new BinaryReader(bytes);
  let fields = 0;
  while (reader.pos < reader.len) {
    if (++fields > maxFields) return onOverflow === "stop";
    const [field, wire] = reader.tag();
    if (wire === WireType.StartGroup || wire === WireType.EndGroup) return false;
    const outcome = visit(field, wire, reader);
    if (outcome === "reject") return false;
    if (outcome === "skip") reader.skip(wire);
  }
  return true;
}

/** Iterate strict-base64 `aiserver.v1.ErrorDetails` payloads from a Connect error envelope. */
export function findCursorErrorDetail<T>(
  error: unknown,
  visit: (bytes: Uint8Array) => T | undefined,
): T | undefined {
  if (!error || typeof error !== "object") return undefined;
  const details = (error as { details?: unknown }).details;
  if (!Array.isArray(details)) return undefined;
  for (const entry of details.slice(0, 8)) {
    if (!entry || typeof entry !== "object") continue;
    const { type, value } = entry as { type?: unknown; value?: unknown };
    if (
      type !== "aiserver.v1.ErrorDetails"
      || typeof value !== "string"
      || value.length === 0
      || value.length > MAX_ERROR_DETAIL_VALUE_CHARS
      || !BASE64_PATTERN.test(value)
    ) continue;
    try {
      const bytes = Buffer.from(value, "base64");
      if (bytes.toString("base64").replace(/=+$/, "") !== value.replace(/=+$/, "")) continue;
      const result = visit(bytes);
      if (result !== undefined) return result;
    } catch {
      /* Unknown/malformed details retain the existing generic Connect error. */
    }
  }
  return undefined;
}
