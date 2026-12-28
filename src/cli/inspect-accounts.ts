/** `ocx inspect accounts`: why automatic selection can or cannot pick each account of one OAuth login. */
import { z } from "zod";
import { isLoginOnlyProviderId } from "../providers/login-only";
import { isAgentDriven } from "./agent-driven";
import { AccountOperationError } from "./account-usage";
import { oauthCredentialSlot } from "../oauth/credential-siblings";
import type { AccountDiagnosticsRow } from "../server/management/account-diagnostics-routes";
import { CliUsageError, printData, rejectArgs, runtimeRequest, takeFlag, takeOption, type RuntimeApiDeps } from "./runtime-api";
import { compactAge, compactDuration, tableLines } from "./table-cells";

export const INSPECT_ACCOUNTS_USAGE = "Usage: ocx inspect accounts --provider <id> [--json]";

interface AccountDiagnostics { provider: string; models: string[] | null; accounts: AccountDiagnosticsRow[] }

function refreshCell(refresh: AccountDiagnosticsRow["lastRefresh"], now: number): string {
  if (!refresh) return "-";
  const why = [refresh.reason, refresh.status].filter(value => value !== undefined).join(" ");
  return `${refresh.ok ? "ok" : `failed${why ? ` (${why})` : ""}`} ${compactAge(refresh.at, now)}`;
}

export function accountDiagnosticsLines(result: AccountDiagnostics, now: number): string[] {
  const accounts = result.accounts ?? [];
  if (accounts.length === 0) return [`No stored account for ${result.provider}. Sign in with: ocx login ${result.provider}`];
  return tableLines(["ACCOUNT", "AUTO SELECT", "MODELS", "STATE", "COOLDOWN", "IN FLIGHT", "LAST REFRESH"], accounts.map(account => {
    const state = [account.active && "active", account.paused && "paused", account.needsReauth && "sign in again",
      account.atCapacity && "at capacity"].filter(value => typeof value === "string");
    return [
      account.id,
      account.eligible ? "yes" : "no",
      account.eligibleModels === null ? "list unknown" : `${account.eligibleModels.length} of ${result.models?.length ?? account.eligibleModels.length}`,
      state.join(", ") || "-",
      account.cooldownUntil !== null && account.cooldownUntil > now ? compactDuration(account.cooldownUntil - now) : "-",
      String(account.inFlight),
      refreshCell(account.lastRefresh, now),
    ];
  }));
}

const diagnostics = z.object({
  provider: z.string(), activeAccountId: z.string().nullable(), models: z.array(z.string()).nullable(),
  accounts: z.array(z.object({
    id: z.string(), active: z.boolean(), paused: z.boolean(), needsReauth: z.boolean(), eligible: z.boolean(),
    eligibleModels: z.array(z.string()).nullable(), cooldownUntil: z.number().nullable(),
    inFlight: z.number().int().nonnegative(), atCapacity: z.boolean().optional(),
    lastRefresh: z.object({
      at: z.number(), ok: z.boolean(), status: z.number().int().optional(),
      reason: z.enum(["rejected", "upstream_error", "network", "timeout", "aborted", "error"]).optional(),
    }).nullable(),
  })),
});

/** Runs inside the caller's `runCliAction`, like the other `ocx inspect` reads. */
export async function inspectAccounts(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  const provider = takeOption(args, "--provider")?.trim();
  rejectArgs(args, INSPECT_ACCOUNTS_USAGE);
  if (!provider) throw new CliUsageError("--provider is required", INSPECT_ACCOUNTS_USAGE);
  await showAccountDiagnostics(provider, wantsJson, deps);
}

export async function showAccountDiagnostics(provider: string, wantsJson: boolean, deps: RuntimeApiDeps & { agentDriven?: () => boolean }): Promise<void> {
  // Both inspect accounts and account diagnostics reach this boundary.
  if (isLoginOnlyProviderId(provider.trim().toLowerCase()) && (deps.agentDriven ?? isAgentDriven)()) {
    throw new AccountOperationError("Only the user can inspect saved Google Colab accounts (agent_consent_required). Check availability with: ocx colab status");
  }
  const parsed = diagnostics.safeParse(await runtimeRequest(
    `/api/oauth/accounts/diagnostics?provider=${encodeURIComponent(provider)}`, { redirect: "error" }, deps));
  if (!parsed.success || parsed.data.provider !== oauthCredentialSlot(provider.toLowerCase())) {
    throw new Error("Invalid account diagnostics");
  }
  const result = parsed.data;
  printData(result, wantsJson, wantsJson ? undefined : accountDiagnosticsLines(result, Date.now()));
}
