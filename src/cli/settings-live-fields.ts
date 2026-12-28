/**
 * Block-shaped options of `ocx system settings`: Auto speed, the main-account lock fallback, compaction
 * instructions and recovery, and reasoning retention. Options are checked against the config schemas
 * before a proxy is contacted. A partial edit reads the stored block first and changes only the named
 * parts. The recovery block always carries the revision that was read, so the server refuses the write
 * when somebody else saved in between.
 */
import { isDeepStrictEqual } from "node:util";
import { autoSpeedSchema } from "../config/schema/auto-speed";
import { compactionRecoverySchema } from "../config/schema/compaction-recovery";
import {
  compactionAdditionalInstructionsSchema, MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS, reasoningRetentionSchema,
} from "../config/schema/leaf-validators";
import { mainAccountHardLockFallbackSchema } from "../config/schema/main-account-hard-lock-fallback";
import { CliUsageError, RuntimeApiError, takeOptionWithSyntax } from "./runtime-api";

export const LIVE_SETTINGS_OPTIONS = [
  "--replay-refusal-retryable",
  "--auto-speed", "--auto-speed-default", "--auto-speed-reserve",
  "--main-account-hard-lock-fallback", "--main-account-hard-lock-fallback-model", "--main-account-hard-lock-fallback-effort",
  "--compaction-instructions",
  "--compaction-recovery", "--compaction-recovery-model", "--compaction-recovery-devin-invalid-argument", "--expected-revision",
  "--reasoning-retention", "--reasoning-retention-max-percent", "--reasoning-retention-max-tokens",
] as const;

/** Fixed operator text for refusals this module raises or the settings route returns. */
export const LIVE_SETTINGS_ERRORS: Readonly<Record<string, string>> = {
  compaction_recovery_conflict: "Compaction recovery changed since the expected revision, so nothing was written. Read it with: ocx system settings --json",
  config_unavailable: "The proxy could not read its settings file, so nothing was written.",
  live_setting_unsupported: "The running proxy does not report this setting in a usable form, so nothing was written. Update and restart the proxy, then try again.",
};

type Block = Record<string, unknown>;
type Parser = { safeParse(value: unknown): { success: true; data: unknown } | { success: false } };
/** `undefined` in a patch removes that part. */
type BlockEdit = "clear" | { patch: Block };

/** Settings compared as a whole against the server's answer. Null is a valid observation for each. */
const WHOLE_FIELDS: Readonly<Record<string, Parser>> = {
  codexMainAccountHardLockFallback: mainAccountHardLockFallbackSchema,
  compactionAdditionalInstructions: compactionAdditionalInstructionsSchema,
  compactionRecovery: compactionRecoverySchema,
  reasoningRetention: reasoningRetentionSchema,
};
const EXPECTED_REVISION = "expectedCompactionRecoveryRevision";
const REVISION = "compactionRecoveryRevision";

export function isLiveSettingsField(key: string): boolean {
  return key === "autoSpeed" || key === EXPECTED_REVISION || Object.hasOwn(WHOLE_FIELDS, key);
}

function record(value: unknown): value is Block {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function settingBoolean(raw: string, option: string, expected = "on or off"): boolean {
  if (["on", "true", "yes", "1", "enabled"].includes(raw.toLowerCase())) return true;
  if (["off", "false", "no", "0", "disabled"].includes(raw.toLowerCase())) return false;
  throw new CliUsageError(`${option} must be ${expected}`);
}

function checked(schema: Parser, value: unknown, message: string): unknown {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CliUsageError(message);
  return parsed.data;
}

/** A block cannot exist without its model, so - has no part to remove and must not be saved as a name. */
function modelOption(schema: Parser, raw: string, option: string, block: string): unknown {
  if (raw.trim() === "-") throw new CliUsageError(`${option} cannot be cleared on its own. Use ${block} clear to remove the setting`);
  return checked(schema, raw, `${option} requires a model selector without spaces`);
}

function decimal(raw: string): number {
  return /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
}

/** Combine a block's on/off/clear switch with its other parts. */
function blockEdit(option: string, state: string | undefined, parts: Block): BlockEdit | undefined {
  if (state === "clear") {
    if (Object.keys(parts).length) throw new CliUsageError(`${option} clear cannot be combined with its other options`);
    return "clear";
  }
  const patch = { ...(state === undefined ? {} : { enabled: settingBoolean(state, option, "on, off or clear") }), ...parts };
  return Object.keys(patch).length ? { patch } : undefined;
}

function unsupported(): never {
  throw new RuntimeApiError("Setting unavailable", 400, { code: "live_setting_unsupported" });
}

function storedBlock(key: string, current: Block): Block | null {
  const value = current[key];
  if (value === null) return null;
  const parsed = WHOLE_FIELDS[key]!.safeParse(value);
  return parsed.success ? parsed.data as Block : unsupported();
}

function mergedBlock(key: string, edit: BlockEdit, current: Block, missing: (merged: Block) => string): Block | null {
  if (edit === "clear") return null;
  const merged = Object.fromEntries(Object.entries({ ...storedBlock(key, current), ...edit.patch })
    .filter(([, value]) => value !== undefined));
  return checked(WHOLE_FIELDS[key]!, merged, missing(merged)) as Block;
}

export interface LiveSettingsPlan {
  /** Whether `body` needs the running proxy's current settings. */
  needsCurrent: boolean;
  body(current: Block): Block;
}

/** Take and validate this module's options. Undefined means none was given. */
export function takeLiveSettings(args: string[]): LiveSettingsPlan | undefined {
  const take = (option: typeof LIVE_SETTINGS_OPTIONS[number]) => takeOptionWithSyntax(args, option)?.value;
  const fixed: Block = {};

  const retryable = take("--replay-refusal-retryable");
  if (retryable !== undefined) fixed.replayRefusalRetryable = settingBoolean(retryable, "--replay-refusal-retryable");

  const instructions = take("--compaction-instructions");
  if (instructions !== undefined) {
    if (!instructions.trim()) throw new CliUsageError("--compaction-instructions requires text, or - to clear");
    fixed.compactionAdditionalInstructions = instructions === "-" ? null : checked(compactionAdditionalInstructionsSchema, instructions,
      `--compaction-instructions accepts at most ${MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS} characters`);
  }

  const speedState = take("--auto-speed"), speedDefault = take("--auto-speed-default"), reserve = take("--auto-speed-reserve");
  const speed: Block = {
    ...(speedState === undefined ? {} : { enabled: settingBoolean(speedState, "--auto-speed") }),
    ...(speedDefault === undefined ? {} : { defaultSpeed: checked(autoSpeedSchema.shape.defaultSpeed, speedDefault, "--auto-speed-default must be inherit or auto") }),
    ...(reserve === undefined ? {} : { quotaReservePercent: checked(autoSpeedSchema.shape.quotaReservePercent, decimal(reserve), "--auto-speed-reserve must be an integer from 0 to 99") }),
  };
  const editsSpeed = Object.keys(speed).length > 0;

  const fallbackModel = take("--main-account-hard-lock-fallback-model"), fallbackEffort = take("--main-account-hard-lock-fallback-effort");
  const fallback = blockEdit("--main-account-hard-lock-fallback", take("--main-account-hard-lock-fallback"), {
    ...(fallbackModel === undefined ? {} : { model: modelOption(mainAccountHardLockFallbackSchema.shape.model, fallbackModel, "--main-account-hard-lock-fallback-model", "--main-account-hard-lock-fallback") }),
    ...(fallbackEffort === undefined ? {} : { reasoningEffort: fallbackEffort === "-" ? undefined
      : checked(mainAccountHardLockFallbackSchema.shape.reasoningEffort, fallbackEffort, "--main-account-hard-lock-fallback-effort requires a supported reasoning effort, or - to clear") }),
  });

  const recoveryModel = take("--compaction-recovery-model"), devin = take("--compaction-recovery-devin-invalid-argument");
  const recovery = blockEdit("--compaction-recovery", take("--compaction-recovery"), {
    ...(recoveryModel === undefined ? {} : { model: modelOption(compactionRecoverySchema.shape.model, recoveryModel, "--compaction-recovery-model", "--compaction-recovery") }),
    ...(devin === undefined ? {} : { allowDevinInvalidArgument: settingBoolean(devin, "--compaction-recovery-devin-invalid-argument") }),
  });
  const expected = take("--expected-revision");
  if (expected !== undefined && !expected.trim()) throw new CliUsageError("--expected-revision requires a value");
  if (expected !== undefined && !recovery) throw new CliUsageError("--expected-revision needs a --compaction-recovery option");

  const percent = take("--reasoning-retention-max-percent"), tokens = take("--reasoning-retention-max-tokens");
  const retention = blockEdit("--reasoning-retention", take("--reasoning-retention"), {
    ...(percent === undefined ? {} : { maxContextPercent: percent === "-" ? undefined
      : checked(reasoningRetentionSchema.shape.maxContextPercent, decimal(percent), "--reasoning-retention-max-percent must be above 0 and at most 100, or - to clear") }),
    ...(tokens === undefined ? {} : { maxTokens: tokens === "-" ? undefined
      : checked(reasoningRetentionSchema.shape.maxTokens, decimal(tokens), "--reasoning-retention-max-tokens must be a positive integer, or - to clear") }),
  });

  if (!Object.keys(fixed).length && !editsSpeed && !fallback && !recovery && !retention) return undefined;
  return {
    needsCurrent: (editsSpeed && speed.enabled === undefined) || recovery !== undefined
      || (fallback !== undefined && fallback !== "clear") || (retention !== undefined && retention !== "clear"),
    body(current) {
      const body: Block = { ...fixed };
      if (editsSpeed) {
        // The server keeps omitted parts but always requires the switch.
        const enabled = speed.enabled ?? (record(current.autoSpeed) ? current.autoSpeed.enabled : undefined);
        if (typeof enabled !== "boolean") unsupported();
        body.autoSpeed = { enabled, ...speed };
      }
      if (fallback) {
        body.codexMainAccountHardLockFallback = mergedBlock("codexMainAccountHardLockFallback", fallback, current,
          () => "No fallback model is stored. Add --main-account-hard-lock-fallback-model");
      }
      if (recovery) {
        const revision = current[REVISION];
        // A proxy without revisions would ignore the check and overwrite a concurrent save.
        if (typeof revision !== "string" || !revision) unsupported();
        if (expected !== undefined && expected !== revision) {
          throw new RuntimeApiError("Compaction recovery changed", 409, { code: "compaction_recovery_conflict" });
        }
        body.compactionRecovery = mergedBlock("compactionRecovery", recovery, current, merged => merged.model === undefined
          ? "No recovery model is stored. Add --compaction-recovery-model"
          : "No recovery setting is stored. Add --compaction-recovery on or off");
        body[EXPECTED_REVISION] = revision;
      }
      if (retention) {
        body.reasoningRetention = mergedBlock("reasoningRetention", retention, current, () => "Invalid reasoning retention limits");
      }
      return body;
    },
  };
}

/** Copy what the server reports for each live field that was sent, and name the ones it does not confirm. */
export function observeLiveSettings(body: Block, response: Block, observed: Block, unverified: string[]): void {
  if (record(body.autoSpeed)) {
    const actual = autoSpeedSchema.safeParse(response.autoSpeed);
    if (actual.success) observed.autoSpeed = actual.data;
    const stored: Block = actual.success ? actual.data : {};
    if (Object.entries(body.autoSpeed).some(([key, value]) => stored[key] !== value)) unverified.push("autoSpeed");
  }
  for (const [key, schema] of Object.entries(WHOLE_FIELDS)) {
    if (!Object.hasOwn(body, key)) continue;
    const parsed = schema.safeParse(response[key]);
    const actual = parsed.success ? parsed.data : response[key] === null ? null : undefined;
    if (actual !== undefined) observed[key] = actual;
    if (!isDeepStrictEqual(actual, body[key])) unverified.push(key);
  }
  if (Object.hasOwn(body, "compactionRecovery")) {
    if (typeof response[REVISION] === "string" && response[REVISION]) observed[REVISION] = response[REVISION];
    else unverified.push(REVISION);
  }
}
