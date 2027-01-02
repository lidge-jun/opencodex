type SentReasoningFields = {
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  reasoningOmitted?: boolean;
};

export function clearSentReasoning(target: SentReasoningFields, omitted?: boolean): void {
  delete target.effectiveEffort;
  delete target.reasoningWireField;
  delete target.reasoningWireValue;
  if (omitted === undefined) return;
  if (omitted) target.reasoningOmitted = true;
  else delete target.reasoningOmitted;
}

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
