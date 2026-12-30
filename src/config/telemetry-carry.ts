import type { OcxConfig } from "../types";
import { telemetryConfigSchema } from "./schema/leaf-validators";
import { knownConfigBlock } from "./unknown-config-fields";

// Telemetry consent is owned by `config.json` on disk: `ocx telemetry`, the start prompt and the
// consent route write it there, often while another process holds an older snapshot.
export function carryPersistedTelemetry(
  target: OcxConfig,
  onDisk: Record<string, unknown> | undefined,
): { carried: boolean; value: OcxConfig["telemetry"] } {
  if (onDisk === undefined) {
    if (target.telemetry?.decision === "declined") return { carried: true, value: target.telemetry };
    delete target.telemetry;
    return { carried: true, value: undefined };
  }
  const parsed = onDisk.telemetry === undefined ? undefined
    : telemetryConfigSchema.safeParse(knownConfigBlock(onDisk, "telemetry"));
  const value = parsed?.success ? (structuredClone(parsed.data) as OcxConfig["telemetry"]) : undefined;
  if (value === undefined) delete target.telemetry;
  else target.telemetry = value;
  return { carried: true, value };
}
