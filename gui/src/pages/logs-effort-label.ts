import type { TFn } from "../i18n/shared";

/** The reasoning fields every request row and attempt carries. Raw values are never rewritten. */
export interface ReasoningLogFields {
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
}

/**
 * How a logged `disabled` effort reads (#9733).
 *
 * Codex Persistent is `persistent` in the catalog and `disabled` on the Responses wire, both at the
 * top level and inside `configuration_update` items. Only Codex sends `configuration_update`, so
 * `disabled` there is Persistent. A top-level `reasoning.effort` of `disabled` may be Persistent too,
 * but an operator's effort map can also send `disabled` for an ordinary level, and the row records
 * neither the route nor the map, so it keeps the raw value and gets a hint. `thinking.type=disabled`
 * and chat-style fields really turn reasoning off and are left alone.
 */
export type PersistentEffortReading = "codex" | "possible";

const CHAIN_SEPARATOR = " → ";

const isPersistentSpelling = (value: string) => value === "persistent" || value === "disabled";

export function persistentEffortReading(log: ReasoningLogFields): PersistentEffortReading | undefined {
  const wire = typeof log.reasoningWireValue === "string" ? log.reasoningWireValue.trim().toLowerCase() : undefined;
  if (wire !== "disabled") return undefined;
  if (log.reasoningWireField === "configuration_update") return "codex";
  return log.reasoningWireField === "reasoning.effort" ? "possible" : undefined;
}

/**
 * The effort chain as shown, for example `max → high`. With a `codex` reading, `persistentLabel`
 * replaces whole steps that spell Persistent, so `xhigh → disabled` reads `xhigh → Persistent` and
 * `persistent → disabled` reads `Persistent`.
 */
export function effortLabel(log: ReasoningLogFields, persistentLabel?: string): string {
  const requested = log.requestedEffort?.replace(/\s*->\s*/g, CHAIN_SEPARATOR);
  const effective = log.effectiveEffort;
  let label: string;
  if (!requested) label = effective ?? "-";
  // requestedEffort may already contain a cap/clamp chain (for example max->high).
  // Only append the adapter result when it differs from that chain's terminal value.
  else if (!effective || requested === effective || requested.split(CHAIN_SEPARATOR).at(-1) === effective) label = requested;
  else label = `${requested}${CHAIN_SEPARATOR}${effective}`;
  if (!persistentLabel) return label;
  const steps = label.split(CHAIN_SEPARATOR).map(step => (isPersistentSpelling(step.trim().toLowerCase()) ? persistentLabel : step));
  return steps.filter((step, index) => index === 0 || step !== steps[index - 1]).join(CHAIN_SEPARATOR);
}

/** The protocol detail, for example `configuration_update=disabled`. Always the raw logged value. */
export function reasoningWireLabel(log: ReasoningLogFields): string | undefined {
  if (!log.reasoningWireField || log.reasoningWireValue === undefined) return undefined;
  return `${log.reasoningWireField}=${log.reasoningWireValue}`;
}

/** Display text and tooltip for one row or attempt. The tooltip keeps the raw protocol detail first. */
export function reasoningEffortDisplay(log: ReasoningLogFields, t: TFn): { label: string; wire?: string; title?: string } {
  const reading = persistentEffortReading(log);
  const wire = reasoningWireLabel(log);
  const hint = reading === "codex" ? t("logs.effort.persistentHint")
    : reading === "possible" ? t("logs.effort.persistentPossibleHint") : undefined;
  return {
    label: effortLabel(log, reading === "codex" ? t("logs.effort.persistent") : undefined),
    ...(wire ? { wire } : {}),
    ...(wire || hint ? { title: [wire, hint].filter(Boolean).join("\n") } : {}),
  };
}
