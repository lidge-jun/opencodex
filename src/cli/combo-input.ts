import { isComboSpeedTiers, JEV_MAX_CANDIDATE_FIELD_CHARS } from "../combos/types";
import { isCodexReasoningEffort } from "../reasoning-effort";
import { readJsonInput } from "./json-input";
import { CliUsageError, takeOptionWithSyntax, type RuntimeApiDeps } from "./runtime-api";

type ComboInput = {
  targets?: Array<Record<string, unknown>>;
  imageInput?: "auto" | "disabled";
  reasoningEffortMode?: "strict" | "adaptive";
  contextWindowPolicy?: "min" | "max";
  jevEffortMode?: "decide" | "client";
  nativeAlias?: boolean;
  allowMeteredTargets?: boolean;
  jevSubscriptionFallback?: boolean;
  jevQuotaPacing?: boolean;
  quotaOnlyFallback?: boolean;
  preserveFallbackModel?: boolean;
};
const TARGET_KEYS = new Set(["provider", "model", "weight", "reasoningEfforts", "speedTiers", "modelProfile", "lastResort", "metered"]);

export function parseComboTargets(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0) throw new CliUsageError("Targets input must be a nonempty array");
  return value.map(target => {
    if (target === null || typeof target !== "object" || Array.isArray(target)
      || Object.keys(target).some(key => !TARGET_KEYS.has(key))) {
      throw new CliUsageError("Targets input contains an invalid object or unsupported field");
    }
    for (const key of ["provider", "model"]) {
      if (typeof target[key] !== "string" || !target[key].trim() || /[\u0000-\u001f\u007f]/u.test(target[key])) {
        throw new CliUsageError("Each target requires a nonblank provider and raw model ID without control characters");
      }
    }
    if (Object.hasOwn(target, "weight") && (typeof target.weight !== "number"
      || !Number.isInteger(target.weight) || target.weight < 1 || target.weight > 10_000)) {
      throw new CliUsageError("Target weight must be an integer from 1 to 10000");
    }
    if (Object.hasOwn(target, "reasoningEfforts") && (!Array.isArray(target.reasoningEfforts)
      || target.reasoningEfforts.length === 0
      || target.reasoningEfforts.some((effort: unknown) => typeof effort !== "string" || !isCodexReasoningEffort(effort))
      || new Set(target.reasoningEfforts).size !== target.reasoningEfforts.length)) {
      throw new CliUsageError("Target reasoningEfforts must contain unique low, medium, high, xhigh, max or ultra values");
    }
    if (Object.hasOwn(target, "speedTiers") && !isComboSpeedTiers(target.speedTiers)) {
      throw new CliUsageError("Target speedTiers must be an array containing only unique fast or ultrafast values");
    }
    if (Object.hasOwn(target, "modelProfile") && (typeof target.modelProfile !== "string"
      || !target.modelProfile.trim() || target.modelProfile.length > JEV_MAX_CANDIDATE_FIELD_CHARS
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(target.modelProfile))) {
      throw new CliUsageError("Target modelProfile must be nonblank, at most 512 characters, with no controls except tab or newline");
    }
    if (Object.hasOwn(target, "lastResort") && typeof target.lastResort !== "boolean") {
      throw new CliUsageError("Target lastResort must be a boolean");
    }
    if (Object.hasOwn(target, "metered") && typeof target.metered !== "boolean") {
      throw new CliUsageError("Target metered must be a boolean");
    }
    // Preserve raw slashes, target order, explicit false and omitted metadata.
    return { ...target };
  });
}

function takeNativeAlias(args: string[]): boolean | undefined {
  const flag = "--native-alias";
  const positions = args.flatMap((value, index) => value === flag || value.startsWith(`${flag}=`) ? [index] : []);
  if (positions.length === 0) return undefined;
  if (positions.length !== 1) throw new CliUsageError("--native-alias was given more than once");
  const index = positions[0]!;
  const token = args[index]!;
  const inline = token !== flag;
  const next = inline ? token.slice(flag.length + 1) : args[index + 1];
  if (!inline && (next === undefined || next.startsWith("--"))) {
    args.splice(index, 1);
    return true;
  }
  if (next !== "on" && next !== "off") throw new CliUsageError("--native-alias accepts on, off, or the legacy bare flag");
  args.splice(index, inline ? 1 : 2);
  return next === "on";
}

function takeOnOff(args: string[], flag: string): boolean | undefined {
  const option = takeOptionWithSyntax(args, flag);
  if (!option) return undefined;
  if (option.value !== "on" && option.value !== "off") throw new CliUsageError(`${flag} must be on or off`);
  return option.value === "on";
}

/** Consume only extension options, before the parent set flow resolves a target or reads HTTP. */
export async function prepareComboInput(args: string[], deps: RuntimeApiDeps = {}): Promise<ComboInput> {
  const file = takeOptionWithSyntax(args, "--targets-file")?.value;
  const image = takeOptionWithSyntax(args, "--image-input")?.value;
  const reasoning = takeOptionWithSyntax(args, "--reasoning-effort-mode")?.value;
  const contextWindowPolicyRaw = takeOptionWithSyntax(args, "--context-window-policy")?.value;
  const jevEffort = takeOptionWithSyntax(args, "--jev-effort-mode")?.value;
  const nativeAlias = takeNativeAlias(args);
  const metered = takeOnOff(args, "--allow-metered-targets");
  const jevSubscriptionFallback = takeOnOff(args, "--jev-subscription-fallback");
  const jevQuotaPacing = takeOnOff(args, "--jev-quota-pacing");
  const quotaOnlyFallback = takeOnOff(args, "--quota-only-fallback");
  const preserveFallbackModel = takeOnOff(args, "--preserve-fallback-model");
  if (file !== undefined && args.some(arg => arg === "--targets" || arg.startsWith("--targets="))) {
    throw new CliUsageError("--targets-file cannot be combined with --targets");
  }
  if (image !== undefined && image !== "auto" && image !== "disabled") {
    throw new CliUsageError("--image-input must be auto or disabled");
  }
  if (reasoning !== undefined && reasoning !== "strict" && reasoning !== "adaptive") {
    throw new CliUsageError("--reasoning-effort-mode must be strict or adaptive");
  }
  if (contextWindowPolicyRaw !== undefined
    && contextWindowPolicyRaw !== "min"
    && contextWindowPolicyRaw !== "max"
    && contextWindowPolicyRaw !== "-") {
    throw new CliUsageError("--context-window-policy must be min, max, or -");
  }
  const contextWindowPolicy = contextWindowPolicyRaw === undefined
    ? undefined
    : contextWindowPolicyRaw === "-" ? "min" : contextWindowPolicyRaw;
  if (jevEffort !== undefined && jevEffort !== "decide" && jevEffort !== "client") {
    throw new CliUsageError("--jev-effort-mode must be decide or client");
  }
  return {
    ...(file === undefined ? {} : { targets: parseComboTargets(await readJsonInput(file, deps)) }),
    ...(image === undefined ? {} : { imageInput: image }),
    ...(reasoning === undefined ? {} : { reasoningEffortMode: reasoning }),
    ...(contextWindowPolicy === undefined ? {} : { contextWindowPolicy }),
    ...(jevEffort === undefined ? {} : { jevEffortMode: jevEffort }),
    ...(nativeAlias === undefined ? {} : { nativeAlias }),
    ...(metered === undefined ? {} : { allowMeteredTargets: metered }),
    ...(jevSubscriptionFallback === undefined ? {} : { jevSubscriptionFallback }),
    ...(jevQuotaPacing === undefined ? {} : { jevQuotaPacing }),
    ...(quotaOnlyFallback === undefined ? {} : { quotaOnlyFallback }),
    ...(preserveFallbackModel === undefined ? {} : { preserveFallbackModel }),
  };
}
