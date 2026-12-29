/** One usage-error contract for every `ocx account` subcommand (structure/cli-management.md). */
import { CliUsageError, RuntimeApiError, terminalSafeText } from "./runtime-api";
import { scrubCredentialOperands } from "./secret-args";

/** Arguments or local input the CLI refuses itself. Exit 4, 5 and 1 report the outcome of the operation. */
export const ACCOUNT_USAGE_EXIT = 2;
const SELECTOR_ERRORS = {
  not_found: { exit: 4, code: "account_not_found" },
  exists: { exit: 5, code: "account_exists" },
  busy: { exit: 5, code: "sign_in_open" },
  ambiguous: { exit: ACCOUNT_USAGE_EXIT, code: "invalid_arguments" },
  reserved: { exit: ACCOUNT_USAGE_EXIT, code: "invalid_arguments" },
  invalid: { exit: ACCOUNT_USAGE_EXIT, code: "invalid_arguments" },
} as const;
const DEFAULT_MESSAGE = "Missing or invalid arguments.";

/** A failed operation whose message is safe to print. It is not a usage error, so it exits 1. */
export class AccountOperationError extends Error {
  override readonly name = "AccountOperationError";
}

/** A policy handler read the roster and the named account is not in it. */
export class AccountNotFoundError extends Error {
  override readonly name = "AccountNotFoundError";
}

/** The synopsis lines of one subcommand out of a longer usage text. */
function synopsis(command: string, usage: string): string {
  const prefix = `ocx account ${command}`;
  return usage.split("\n").map(line => line.replace(/^\s*(?:Usage: )?/, "").trimEnd())
    .filter(line => line === prefix || line.startsWith(`${prefix} `)).join("\n");
}

/** The console scrubber covers stderr only, so a credential typed as an operand is removed here. */
function printJsonError(code: string, message: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ok: false, code, error: scrubCredentialOperands(message.replace(/^Error: /, "")),
    reason: code, hint: null, status: null, ...extra }, null, 2));
}

/** No server-controlled diagnostics are included in the machine-readable error. A caller passes only a `code` it knows. */
export function accountJsonFailure(status: number | null, message?: string, code?: string): number {
  const reason = code ?? (status === 404 ? "not_found" : status === 409 ? "conflict" : status === null ? "unconfirmed" : "management_request_failed");
  printJsonError(reason, message ?? (status === null ? "Unconfirmed management response." : "Management request failed."), {
    status, hint: "Check the selected proxy and read the current state before retrying.",
  });
  return status === 404 ? 4 : status === 409 ? 5 : 1;
}

export type AccountUsageReporter = (message?: string, extra?: Record<string, unknown>) => number;

/**
 * Create the reporter before a handler removes `--json` from `args`. With `--json` a refusal is one
 * object on stdout; otherwise the message and the full usage text go to stderr.
 */
export function accountUsage(command: string, args: readonly string[], usage: string): AccountUsageReporter {
  const json = args.includes("--json");
  return (message, extra) => {
    if (json) {
      const lines = synopsis(command, usage);
      printJsonError("invalid_arguments", message ?? DEFAULT_MESSAGE, { ...(lines ? { usage: lines } : {}), ...extra });
    } else {
      if (message) console.error(message);
      console.error(usage);
    }
    return ACCOUNT_USAGE_EXIT;
  };
}

/** A provider or account argument the CLI cannot use. A missing account exits 4, a taken name or open sign-in 5, any other 2. */
export function reportAccountSelectorError(kind: keyof typeof SELECTOR_ERRORS, message: string, json: boolean): number {
  const { exit, code } = SELECTOR_ERRORS[kind];
  if (json) printJsonError(code, message);
  else console.error(`Error: ${message}`);
  return exit;
}

// Only these management reads reject the provider itself. Other 400s can be failed operations.
function unknownProvider(command: string, error: unknown): boolean {
  if (!(error instanceof RuntimeApiError) || error.status !== 400 || !error.body || typeof error.body !== "object") return false;
  const reason = (error.body as { error?: unknown }).error;
  if (command === "diagnostics") return reason === "unknown oauth provider";
  return (command === "pool" || command === "auto-switch" || command === "failover")
    && reason === "pool settings are only available for the codex, anthropic, generic OAuth and api-key pools";
}

/** Preserve the caller's error boundary for commands without a structured failure contract. */
export async function runAccountAction(
  command: string, args: readonly string[], action: () => Promise<number | void>,
  boundary: (action: () => Promise<void>) => Promise<number>,
): Promise<number> {
  let result = 0;
  const failed = await boundary(async () => {
    try {
      result = (await action()) ?? 0;
    } catch (error) {
      if (unknownProvider(command, error)) {
        result = accountUsage(command, args, "Usage: ocx account " + command + " <provider> ...")(
          "Unknown or unsupported provider for this command.", { status: 400 });
      } else if (error instanceof AccountOperationError) {
        console.error(`Error: ${terminalSafeText(error.message)}`);
        result = 1;
      } else if (error instanceof AccountNotFoundError) {
        result = reportAccountSelectorError("not_found", error.message, args.includes("--json"));
      } else if (error instanceof CliUsageError && args.includes("--json")) {
        result = accountUsage(command, args, error.usage ?? "")(error.message);
      } else if (args.includes("--json") && ["low-quota-events", "quota", "diagnostics", "pool", "failover", "auto-switch"].includes(command)) {
        result = accountJsonFailure(error instanceof RuntimeApiError ? error.status : null);
      } else throw error;
    }
  });
  return failed || result;
}
