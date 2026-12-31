/**
 * Shared parts of `ocx account <provider> <action>` for providers whose sign-ins live on the proxy
 * host: one way to read arguments, send a management request, and report a refusal.
 */
import { MAX_PROFILE_LABEL_LENGTH, normalizeOptionalProfileLabel, ProfileLabelError } from "../adapters/acp-core/profile-metadata";
import { validAcpProfileName } from "../adapters/acp-core/profiles";
import { remainingPercentFromUsed } from "../providers/quota-unified/types";
import { formatColumns, isoTime } from "./account-table";
import {
  accountJsonFailure, AccountNotFoundError, AccountOperationError, accountUsage, reportAccountSelectorError,
} from "./account-usage";
import {
  CliUsageError, printData, rejectArgs, RuntimeApiError, runtimeBaseUrl, runtimeRequest, takeFlag, terminalSafeText,
  type RuntimeApiDeps,
} from "./runtime-api";

export type JsonRecord = Record<string, unknown>;

/** Refusal codes these routes send, with fixed text. Only these codes reach `--json` output. */
const REFUSALS: Readonly<Record<string, string>> = {
  local_only: "These accounts can only be used on the machine that runs the proxy, and only while that is a standalone proxy listening on 127.0.0.1 or ::1.",
  unknown_profile: "No account has that name.",
  profile_exists: "An account with that name already exists.",
  profile_signed_out: "That account is not signed in. Sign in to it first, then select it.",
  profile_in_use: "The account is still serving requests or is being changed. Try again shortly.",
  profile_pinned: "The pool is pinned, so this change is refused. Change the strategy or the pinned account with the settings action first.",
  keychain_cleanup_failed: "The macOS Keychain item of this account could not be deleted, so the change was not made.",
  profile_create_failed: "The account directory could not be created or secured.",
  profile_remove_failed: "The account was not removed completely. If it is no longer listed, delete what is left of it in the provider's account directory on the proxy host.",
  invalid_label: "The proxy refused the account label.",
  codex_app_server_siwc_rotation_blocked:
    "Codex (App Server) does not rotate or fail over between ChatGPT sign-ins. Select one account by name.",
};

export const NAME_RULE = "Use a lowercase account name starting with a letter (up to 32 letters, digits or hyphens).";

export function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export const records = (value: unknown): JsonRecord[] => Array.isArray(value) ? value.filter(isRecord) : [];

/** A table cell or value for a person. Anything that is not text prints as `-`. */
export function cell(value: unknown): string {
  return typeof value === "string" && value.trim() ? terminalSafeText(value) : "-";
}
export const table = (header: readonly string[], rows: ReadonlyArray<readonly string[]>): string[] =>
  formatColumns(header, rows).split("\n");
export const joined = (parts: readonly (string | false | undefined)[]): string => parts.filter(Boolean).join(", ") || "-";

/** One running action: its remaining arguments, output mode and request target. */
export class ProviderCall {
  readonly json: boolean;
  constructor(readonly args: string[], readonly usage: string, private deps: RuntimeApiDeps) {
    this.json = takeFlag(args, "--json");
  }

  /** The next operand. An option in its place is left for `done` to refuse; a lone `-` is an operand. */
  operand(): string | undefined {
    const next = this.args[0];
    return next === undefined || (next.startsWith("-") && next !== "-") ? undefined : this.args.shift();
  }

  /** A required account name. `default` is the CLI's own sign-in, which only some actions accept. */
  name(allowDefault: boolean): string {
    const name = this.optionalName(allowDefault);
    if (name === undefined) {
      this.done();
      throw new CliUsageError("An account name is required.");
    }
    return name;
  }

  optionalName(allowDefault: boolean): string | undefined {
    const name = this.operand();
    if (name === undefined || validAcpProfileName(name) || (allowDefault && name === "default")) return name;
    throw new CliUsageError(name === "default" ? `"default" cannot be used here. ${NAME_RULE}` : NAME_RULE);
  }

  /** A required label operand, or null when `-` asks to clear it. */
  label(maxLength?: number): string | null {
    const raw = this.operand();
    if (raw === "-") return null;
    const label = checkedLabel(raw, maxLength);
    if (label === undefined) {
      this.done();
      throw new CliUsageError("A label is required. Use - to clear it.");
    }
    return label;
  }

  /** Refuse whatever the action did not consume. Nothing has been sent at this point. */
  done(): void {
    rejectArgs(this.args, "");
  }

  /** Keep every request of this action on the proxy that answers the first one. */
  async pin(): Promise<void> {
    this.deps = { ...this.deps, baseUrl: await runtimeBaseUrl(this.deps) };
  }

  /** With `timeoutMs` a request that is not answered in time throws a `TimeoutError`. */
  async send(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: JsonRecord, timeoutMs?: number): Promise<JsonRecord> {
    const result = await runtimeRequest(path, {
      method, redirect: "error", ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
    }, this.deps);
    if (!isRecord(result)) throw new AccountOperationError("The proxy returned an unexpected answer.");
    return result;
  }

  /** The proxy's answer as JSON, or lines for a person. */
  print(answer: JsonRecord, lines: readonly string[]): void {
    printData(answer, this.json, [...lines]);
  }

  requireListed(provider: string, name: string, names: readonly unknown[]): void {
    if (!names.includes(name)) throw new AccountNotFoundError(`${provider} has no account named ${name}.`);
  }

  /** Remove a listed account after `--yes`. Nothing is sent for a name the proxy does not list. */
  async remove(provider: string, list: string, names: (answer: JsonRecord) => unknown[], send: (name: string) => Promise<JsonRecord>): Promise<void> {
    const confirmed = takeFlag(this.args, "--yes");
    const name = this.name(false);
    this.done();
    if (!confirmed) throw new CliUsageError("Removing an account deletes its sign-in and files. Add --yes to confirm.");
    await this.pin();
    this.requireListed(provider, name, names(await this.send("GET", list)));
    this.print(await send(name), [`Removed ${name} from ${provider}.`]);
  }
}

/** A label the store keeps as typed, or undefined when it is blank. Some stores cut a longer label without saying so. */
export function checkedLabel(value: string | undefined, maxLength = MAX_PROFILE_LABEL_LENGTH): string | undefined {
  let label: string | undefined;
  try { label = normalizeOptionalProfileLabel(value); }
  catch (error) {
    if (!(error instanceof ProfileLabelError)) throw error;
    throw new CliUsageError(`An account label can have at most ${maxLength} characters.`);
  }
  if (label && label.length > maxLength) throw new CliUsageError(`An account label can have at most ${maxLength} characters.`);
  return label;
}

/** Remaining percentages, with reset times, from the shared provider quota shape. */
export function quotaText(value: unknown): string {
  if (!isRecord(value)) return "-";
  const parts: string[] = [];
  const add = (label: string, percent: unknown, resetAt: unknown): void => {
    if (typeof percent !== "number" || !Number.isFinite(percent)) return;
    const left = remainingPercentFromUsed(percent);
    if (left === null) return;
    const reset = isoTime(resetAt);
    parts.push(`${label} ${left}% left${reset === "-" ? "" : ` (resets ${reset})`}`);
  };
  add("5h", value.fiveHourPercent, value.fiveHourResetAt);
  add("weekly", value.weeklyPercent, value.weeklyResetAt);
  add("monthly", value.monthlyPercent, value.monthlyResetAt);
  for (const window of records(value.customWindows)) add(cell(window.displayLabel ?? window.label), window.percent, window.resetAt);
  const usd = value.creditsUsd;
  if (isRecord(usd) && typeof usd.limit === "number") {
    const rem = typeof usd.remaining === "number"
      ? usd.remaining
      : typeof usd.used === "number"
        ? Math.max(0, usd.limit - usd.used)
        : undefined;
    if (rem !== undefined) parts.push(`credits $${rem.toFixed(2)} of $${usd.limit.toFixed(2)} left`);
  }
  return parts.join(", ") || "-";
}

const STATUS_TEXT: Readonly<Record<string, string>> = {
  ok: "ok", needs_login: "sign-in needed", not_eligible: "account not eligible", unavailable: "unavailable",
  error: "quota read failed", quota_exhausted: "limit reached", unknown: "not checked",
};
export const statusText = (value: unknown): string => STATUS_TEXT[String(value)] ?? cell(value);

function reportRequestFailure(error: RuntimeApiError, json: boolean): number {
  const body = isRecord(error.body) ? error.body : {};
  const code = [body.code, body.error].find((value): value is string => typeof value === "string" && Object.hasOwn(REFUSALS, value));
  if (json) {
    // A discovery refusal is this command's own text. A failure without an answer leaves the outcome unknown.
    if (error.code) return accountJsonFailure(null, error.message, error.code);
    if (error.status === 503 && error.body === null) return accountJsonFailure(null);
    return accountJsonFailure(error.status, code ? REFUSALS[code] : undefined, code);
  }
  const text = code ? REFUSALS[code]! : error.message.split("\n").map(terminalSafeText).join("\n");
  console.error(`Error: ${text}`);
  return error.status === 404 ? 4 : error.status === 409 ? 5 : 1;
}

/** Run one action. Without an action name the first entry runs. */
export async function runProviderAccounts(
  command: string, usage: string, argv: readonly string[], deps: RuntimeApiDeps,
  actions: Readonly<Record<string, (call: ProviderCall) => Promise<void>>>,
): Promise<number> {
  const args = [...argv];
  const json = args.includes("--json");
  const refuse = accountUsage(command, args, usage);
  const action = args[0] === undefined || args[0].startsWith("-") ? Object.keys(actions)[0]! : args.shift()!;
  if (!Object.hasOwn(actions, action)) return refuse(`Unknown action: ${terminalSafeText(action)}`);
  try {
    await actions[action]!(new ProviderCall(args, usage, deps));
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) return refuse(error.message);
    if (error instanceof AccountNotFoundError) return reportAccountSelectorError("not_found", error.message, json);
    if (error instanceof RuntimeApiError) return reportRequestFailure(error, json);
    const message = error instanceof AccountOperationError ? error.message : undefined;
    if (json) return accountJsonFailure(null, message);
    console.error(`Error: ${terminalSafeText(message ?? (error instanceof Error ? error.message : String(error)))}`);
    return 1;
  }
}
