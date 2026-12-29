import { WireType } from "@bufbuild/protobuf/wire";
import { findCursorErrorDetail, MAX_CURSOR_PROTO_FIELDS, readBoundedProtoFields } from "./wire-decode";

const POLICY_TITLE = "Review Data Policy";
const POLICY_DETAIL = "You must acknowledge Claude Fable 5's data retention policy to use the model.";
const POLICY_REVIEW_URL = "https://cursor.com/dashboard/restricted_models/claude-fable-5";

// Minimal read-only projection of Cursor's aiserver.v1.ErrorDetails: error=1 (MODEL_BLOCKED=58),
// details=2; CustomErrorDetails title=1, detail=2.
function isFablePolicyError(bytes: Uint8Array, custom = false): boolean {
  let error: number | undefined;
  let details: Uint8Array | undefined;
  let title: string | undefined;
  let detail: string | undefined;
  const ok = readBoundedProtoFields(bytes, MAX_CURSOR_PROTO_FIELDS, "reject", (field, wire, reader) => {
    if (!custom && field === 1) {
      if (wire !== WireType.Varint || error !== undefined) return "reject";
      error = reader.uint32();
      return "handled";
    }
    if (!custom && field === 2) {
      if (wire !== WireType.LengthDelimited || details !== undefined) return "reject";
      details = reader.bytes();
      return "handled";
    }
    if (custom && (field === 1 || field === 2)) {
      if (wire !== WireType.LengthDelimited) return "reject";
      const value = reader.bytes();
      if (value.length > 256) return "reject";
      const text = new TextDecoder("utf-8", { fatal: true }).decode(value);
      if (field === 1) {
        if (title !== undefined) return "reject";
        title = text;
      } else {
        if (detail !== undefined) return "reject";
        detail = text;
      }
      return "handled";
    }
    return "skip";
  });
  if (!ok) return false;
  return custom
    ? title === POLICY_TITLE && detail === POLICY_DETAIL
    : error === 58 && details !== undefined && isFablePolicyError(details, true);
}

/** Recognize this policy gate, but never forward arbitrary upstream text or consent actions. */
export function cursorPolicyErrorExplanation(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  if ((error as { code?: unknown }).code !== "failed_precondition") return undefined;
  return findCursorErrorDetail(error, bytes => {
    if (!isFablePolicyError(bytes)) return undefined;
    // Code-owned copy cannot inject credentials or alter downstream keyword classification.
    return `${POLICY_TITLE}: ${POLICY_DETAIL} Review and accept using the same Cursor account at ${POLICY_REVIEW_URL}, then retry.`;
  });
}
