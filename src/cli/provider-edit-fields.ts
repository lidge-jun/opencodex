import { transientRetryOn5xxPolicyConfigError } from "../config/load-degrade";
import { autoReviewModelOverridesConfigError, autoReviewModelTargetConfigError } from "../config/provider-validation";
import { ACCOUNT_POOL_STRATEGIES, isAccountPoolStrategy } from "../providers/account-pool/selector";
import { isConcreteCodexDaybreakModelId } from "../providers/model-discovery-limits";
import { openRouterRoutingPreferenceError } from "../providers/openrouter-routing";
import { onOff } from "./provider-settings";
import { CliUsageError, takeOptionWithSyntax } from "./runtime-api";

/** Read a scalar option, mapping `-` to null. `parse` throws a usage error on a bad value. */
function takeClearable<T>(args: string[], flag: string, parse: (value: string, flag: string) => T): T | null | undefined {
  const value = takeOptionWithSyntax(args, flag)?.value;
  if (value === undefined) return undefined;
  return value === "-" ? null : parse(value, flag);
}

/** Every value of a repeatable option, in either `--flag value` or `--flag=value` form. */
function takeRepeated(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (;;) {
    const index = args.findIndex(arg => arg === flag || arg.startsWith(`${flag}=`));
    if (index === -1) return values;
    const inline = args[index] !== flag;
    const value = inline ? args[index]!.slice(flag.length + 1) : args[index + 1];
    if (!value || (!inline && value.startsWith("--"))) throw new CliUsageError(`${flag} requires a value`);
    args.splice(index, inline ? 1 : 2);
    values.push(value);
  }
}

/**
 * Per-model edits. `model=-` removes one entry and a lone `-` clears the map, matching the server's
 * null entry and null map. `shape` captures the model id and the value, so each option decides how an
 * `=` inside a model id is read.
 */
function takeModelMap<T>(
  args: string[], flag: string, shape: RegExp, expected: string, parse: (value: string) => T,
): Record<string, T | null> | null | undefined {
  const values = takeRepeated(args, flag);
  if (values.length === 0) return undefined;
  if (values.includes("-")) {
    if (values.length > 1) throw new CliUsageError(`${flag} - clears every model and cannot be combined with model entries`);
    return null;
  }
  const entries = new Map<string, T | null>();
  for (const entry of values) {
    const [, model, value] = shape.exec(entry) ?? [];
    if (!model || !value || model !== model.trim()) throw new CliUsageError(`${flag} must be ${expected}`);
    if (entries.has(model)) throw new CliUsageError(`${flag} names the same model more than once`);
    entries.set(model, value === "-" ? null : parse(value));
  }
  // fromEntries defines own properties, so a model named __proto__ is sent instead of dropped.
  return Object.fromEntries(entries);
}

function reject(error: string | null): void {
  if (error) throw new CliUsageError(error);
}

function parseJson(value: string, flag: string): unknown {
  try { return JSON.parse(value) as unknown; }
  catch { throw new CliUsageError(`${flag} must be valid JSON`); }
}

function routing(value: string, flag: string): unknown {
  const parsed = parseJson(value, flag);
  reject(openRouterRoutingPreferenceError(parsed, flag));
  return parsed;
}

/**
 * Consume the connection, behavior, routing, reviewer and Antigravity CLI options of `provider edit`.
 * Values are checked with the validators the management API uses. Rules that depend on the stored
 * provider, such as its adapter, stay with the server.
 */
export function takeProviderEditFields(name: string, args: string[]): Record<string, unknown> {
  const text = (value: string): string => value;
  // The server clears these two with an empty string and refuses null.
  const project = takeClearable(args, "--project", text);
  const location = takeClearable(args, "--location", text);
  const fields: Record<string, unknown> = {
    project: project === null ? "" : project,
    location: location === null ? "" : location,
    preserveResponsesReasoningContent: takeClearable(args, "--preserve-responses-reasoning", onOff),
    transientRetryOn5xx: takeClearable(args, "--transient-retry", (value, flag) => {
      const policy = parseJson(value, flag);
      reject(transientRetryOn5xxPolicyConfigError(policy));
      return policy;
    }),
    codexDaybreakModel: takeClearable(args, "--daybreak-model", (value, flag) => {
      if (!isConcreteCodexDaybreakModelId(value)) throw new CliUsageError(`${flag} must be a concrete GPT model ID or -`);
      return value;
    }),
    modelContextWindows: takeModelMap(args, "--model-context-window", /^(.+)=(-|\d+)$/s, "model=tokens, model=- or -", value => {
      const tokens = Number(value);
      if (!Number.isSafeInteger(tokens) || tokens <= 0) throw new CliUsageError("--model-context-window tokens must be a positive safe integer");
      return tokens;
    }),
    openRouterRouting: takeClearable(args, "--openrouter-routing", routing),
    modelOpenRouterRouting: takeModelMap(args, "--model-openrouter-routing", /^(.+?)=(-|\{.*)$/s, "model=<json>, model=- or -",
      value => routing(value, "--model-openrouter-routing")),
    autoReviewModel: takeClearable(args, "--auto-review-model", (value, flag) => {
      reject(autoReviewModelTargetConfigError(value, flag));
      return value;
    }),
    autoReviewModelOverrides: takeModelMap(args, "--auto-review-override", /^([^=]+)=([^=]+)$/, "model=selector, model=- or -", text),
    restrictToLocalInteractive: takeClearable(args, "--restrict-to-local-interactive", onOff),
    quotaPolling: takeClearable(args, "--quota-polling", onOff),
    accountPoolStrategy: takeClearable(args, "--account-pool-strategy", (value, flag) => {
      if (!isAccountPoolStrategy(value)) throw new CliUsageError(`${flag} must be one of: ${ACCOUNT_POOL_STRATEGIES.join(", ")}, or -`);
      return value;
    }),
  };
  const patch = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  reject(autoReviewModelOverridesConfigError(patch.autoReviewModelOverrides, "--auto-review-override", true));
  if (Object.hasOwn(patch, "codexDaybreakModel") && name !== "openai") {
    throw new CliUsageError("--daybreak-model is valid only for provider openai");
  }
  if (name === "openai" && (Object.hasOwn(patch, "autoReviewModel") || Object.hasOwn(patch, "autoReviewModelOverrides"))) {
    throw new CliUsageError("--auto-review-model and --auto-review-override are not available for provider openai");
  }
  return patch;
}
