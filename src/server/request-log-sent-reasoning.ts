/** Reasoning facts of one outbound request, kept on the request context and on its attempt. */
type SentReasoningFields = {
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  reasoningOmitted?: boolean;
};

/** Forget the previous request's wire facts. When given, `omitted` replaces the omission marker. */
export function clearSentReasoning(target: SentReasoningFields, omitted?: boolean): void {
  delete target.effectiveEffort;
  delete target.reasoningWireField;
  delete target.reasoningWireValue;
  if (omitted === undefined) return;
  if (omitted) target.reasoningOmitted = true;
  else delete target.reasoningOmitted;
}

/**
 * Record the exact reasoning parameter this request sent. That send omitted nothing, so an attempt's
 * marker is cleared. The request context keeps the omission normalization found for the target,
 * because a later rebuilt send of that target can lose an inherited effort again.
 */
export function setSentReasoning(
  target: SentReasoningFields,
  sent: Required<Pick<SentReasoningFields, "effectiveEffort" | "reasoningWireField" | "reasoningWireValue">>,
  scope: "attempt" | "request",
): void {
  if (scope === "attempt") delete target.reasoningOmitted;
  target.effectiveEffort = sent.effectiveEffort;
  target.reasoningWireField = sent.reasoningWireField;
  target.reasoningWireValue = sent.reasoningWireValue;
}
