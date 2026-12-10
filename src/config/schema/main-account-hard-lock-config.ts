import { resolveMainAccountHardLockThresholds } from "../../codex/main-account-hard-lock";
import { redactSecretString } from "../../lib/redact";

export function mainAccountHardLockConfigWarnings(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const config = raw as Record<string, unknown>;
  const warnings: string[] = [];
  if (Object.hasOwn(config, "codexMainAccountHardLock") && typeof config.codexMainAccountHardLock !== "boolean") {
    warnings.push("codexMainAccountHardLock ignored: expected true or false; protection stays on");
  }
  if (!Object.hasOwn(config, "codexMainAccountHardLockThresholds")) return warnings;
  const thresholds = config.codexMainAccountHardLockThresholds;
  const defaults = resolveMainAccountHardLockThresholds(undefined);
  if (!thresholds || typeof thresholds !== "object" || Array.isArray(thresholds)) {
    warnings.push(`codexMainAccountHardLockThresholds ignored: expected an object with short and long; using ${defaults.short}/${defaults.long}`);
    return warnings;
  }
  const fields = thresholds as Record<string, unknown>;
  const valid = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 80 && value <= 100;
  const short = valid(fields.short) ? fields.short : undefined;
  const long = valid(fields.long) ? fields.long : undefined;
  const effective = resolveMainAccountHardLockThresholds({ codexMainAccountHardLockThresholds: { short, long } });
  for (const key of ["short", "long"] as const) {
    if (Object.hasOwn(fields, key) && !valid(fields[key])) {
      warnings.push(`codexMainAccountHardLockThresholds.${key} ignored: expected an integer 80-100; using ${effective[key]}`);
    }
  }
  for (const key of Object.keys(fields)) {
    if (key !== "short" && key !== "long") warnings.push(`codexMainAccountHardLockThresholds.${redactSecretString(key)} ignored: unknown field`);
  }
  if (short !== undefined && long !== undefined && short > long) {
    warnings.push(`codexMainAccountHardLockThresholds.short ${short} exceeds long ${long}; short is clamped to ${long}`);
  }
  return warnings;
}
