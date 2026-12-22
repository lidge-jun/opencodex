import { CliUsageError, takeOptionWithSyntax } from "./runtime-api";

export const MAIN_HARD_LOCK_OPTIONS = ["--main-account-hard-lock-short", "--main-account-hard-lock-long", "--main-account-hard-lock-unlock", "--main-account-hard-lock-resume"] as const;

export function takeMainHardLockSettings(args: string[], body: Record<string, unknown>): void {
  const thresholds: Record<string, number> = {};
  for (const kind of ["short", "long"] as const) {
    const option = `--main-account-hard-lock-${kind}`;
    const raw = takeOptionWithSyntax(args, option)?.value;
    if (raw === undefined) continue;
    if (!/^(8\d|9\d|100)$/.test(raw)) throw new CliUsageError(`${option} must be an integer from 80 to 100`);
    thresholds[kind] = Number(raw);
  }
  if (thresholds.short !== undefined && thresholds.long !== undefined && thresholds.short > thresholds.long) {
    throw new CliUsageError("The short threshold must not exceed the long threshold");
  }
  if (Object.keys(thresholds).length) body.codexMainAccountHardLockThresholds = thresholds;
  for (const operation of ["unlock", "resume"] as const) {
    const option = `--main-account-hard-lock-${operation}`;
    const raw = takeOptionWithSyntax(args, option)?.value;
    if (raw === undefined) continue;
    if (!["short", "long", "both"].includes(raw)) throw new CliUsageError(`${option} must be short, long, or both`);
    body[operation === "unlock" ? "codexMainAccountHardLockUnlock" : "codexMainAccountHardLockResume"] = raw;
  }
  if ((body.codexMainAccountHardLockUnlock !== undefined || body.codexMainAccountHardLockResume !== undefined)
    && Object.keys(body).length !== 1) throw new CliUsageError("Unlock or resume must be sent alone");
}
