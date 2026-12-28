/**
 * The Google accounts saved for Colab: `ocx colab accounts`, `ocx colab use`, and what sign-in and
 * sign-out say about them.
 *
 * Only the user switches. Colab forbids several accounts used to get around its limits, so nothing
 * calls this by itself, and a run that an agent drives is refused.
 */
import { readLedger } from "../colab/ledger";
import { ColabSettingsError } from "../colab/state";
import { readConfigDiagnostics } from "../config";
import { emailMaskingEnabled } from "../lib/privacy";
import { getLoginStatus, loginOnlySignInEnded } from "../oauth/index";
import { getAccountCredential, setActiveAccountWithPrevious } from "../oauth/store";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import { AccountOperationError } from "./account-usage";
import { isAgentDriven } from "./agent-driven";
import { operatorRequest, PLAN_LABELS, viaProxy } from "./colab-shared";
import { CliUsageError, printData, RuntimeApiError, runtimeRequest, terminalSafeText, type RuntimeApiDeps } from "./runtime-api";

export interface ColabAccountDeps extends RuntimeApiDeps {
  /** Whether an agent or a CI runner drives this process. Defaults to `isAgentDriven`. */
  agentDriven?: () => boolean;
  /** Ask one question. Defaults to a prompt when both ends are a terminal. */
  ask?: (question: string) => Promise<string>;
}

/** One saved account. The JSON output is exactly this. */
export interface SavedAccount {
  /** Its place in the list, which is the order the accounts were saved in. */
  number: number;
  id: string;
  alias: string | null;
  /** Masked unless the user turned `privacy.maskEmails` off. */
  email: string | null;
  /** The plan the last status of this account showed. Null when none did. */
  plan: string | null;
  inUse: boolean;
  signInAgain: boolean;
}

export function savedAccounts(): SavedAccount[] {
  const maskEmails = emailMaskingEnabled(readConfigDiagnostics({ passive: true }).config);
  return (getLoginStatus(GOOGLE_COLAB_PROVIDER_ID, maskEmails).accounts ?? []).map((account, index) => ({
    number: index + 1, id: account.id, alias: account.alias ?? null, email: account.email ?? null, plan: account.plan,
    inUse: account.active, signInAgain: account.needsReauth === true,
  }));
}

function accountLabel({ number, alias, email }: SavedAccount): string {
  if (!alias) return email ?? `Account ${number}`;
  return email ? `${alias} (${email})` : alias;
}

function accountLines(accounts: readonly SavedAccount[]): string[] {
  const width = Math.max(...accounts.map(account => accountLabel(account).length));
  return accounts.map(account => {
    const plan = Object.entries(PLAN_LABELS).find(([name]) => name === account.plan)?.[1];
    const facts = [plan, account.inUse ? "in use" : undefined, account.signInAgain ? "sign-in expired" : undefined].filter(Boolean);
    return `  ${account.number}  ${accountLabel(account).padEnd(width)}  ${facts.join(", ")}`.trimEnd();
  });
}

/**
 * The account `text` means: its number, alias, ID or address, or else a part of its alias or
 * address. Digits alone are a number or an alias, so a wrong number never finds an address.
 */
export function findSavedAccount(text: string, accounts = savedAccounts(), agentDriven = isAgentDriven): SavedAccount | { error: string; status: 404 | 409 } {
  const wanted = text.trim().toLowerCase();
  const names = (account: SavedAccount) => [account.alias, getAccountCredential(GOOGLE_COLAB_PROVIDER_ID, account.id)?.email].flatMap(name => name ? [name.toLowerCase()] : []);
  let matches = accounts.filter(account => [String(account.number), account.id, ...names(account)].includes(wanted));
  if (matches.length === 0 && !/^\d*$/.test(wanted)) matches = accounts.filter(account => names(account).some(name => name.includes(wanted)));
  const [match, ...others] = matches;
  if (!match) return { status: 404, error: "No saved account matches, so nothing was changed. See them with: ocx colab accounts" };
  if (others.length > 0) return { status: 409, error: agentDriven()
    ? "Several saved accounts match, so nothing was changed. Ask the user to identify the account."
    : ["Several saved accounts match, so nothing was changed. Give the number of one:", ...accountLines(matches)].join("\n") };
  return match;
}

/** Why a run that an agent or a script drives may not do `command`, which changes the account in use. Undefined for a person. */
export function agentRefusal(command: string, agentDriven = isAgentDriven): string | undefined {
  return agentDriven() ? `Which Google account Colab uses is the user's decision (agent_consent_required). The user can run this in a terminal of their own: ${command}` : undefined;
}

/** Ending a sign-in also gives back any runtimes it owns, even with one account. */
export function agentLogoutRefusal(provider: string): string {
  return `Only the user can sign out of Google Colab (agent_consent_required). The user can run this in a terminal of their own: ocx logout ${provider}`;
}

const say = (...lines: string[]): void => printData(null, false, lines);

export function accountsCommand(json: boolean, agentDriven = isAgentDriven): void {
  if (agentDriven()) throw new RuntimeApiError("Only the user can list saved Google Colab accounts (agent_consent_required). Check availability with: ocx colab status", 403, null);
  const accounts = savedAccounts();
  printData({ accounts }, json, accounts.length === 0 ? ["No account is saved for Google Colab.", "Sign in with: ocx login google-colab"] : [
    ...accountLines(accounts),
    ...(accounts.length > 1 ? ["Switch with: ocx colab use <number, alias or part of the address>"] : []),
    "Save another account with: ocx login google-colab",
  ]);
}

async function askInTerminal(question: string): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await terminal.question(question);
  } finally {
    terminal.close();
  }
}

/** Show the list and ask for one. Undefined when the user leaves it as it is. */
async function askForAccount(accounts: readonly SavedAccount[], ask: (question: string) => Promise<string>): Promise<string | undefined> {
  if (accounts.length === 1) {
    say(`${accountLabel(accounts[0]!)} is the only saved account, and it is in use.`, "Save another account with: ocx login google-colab");
    return undefined;
  }
  say(...accountLines(accounts));
  const answer = (await ask("Number of the account to use (Enter changes nothing): ")).trim();
  if (answer !== "") return answer;
  say("Nothing was changed.");
  return undefined;
}

interface SelectionReceipt {
  /** Older proxies did not return the account that was active at commit. */
  previousActiveAccountId?: string;
  needsReauth?: boolean;
}

async function switchLocally(accountId: string): Promise<SelectionReceipt> {
  const selection = await setActiveAccountWithPrevious(GOOGLE_COLAB_PROVIDER_ID, accountId);
  if (!selection) throw new RuntimeApiError("This account is not saved any more, so nothing was changed.", 404, null);
  return { ...selection, needsReauth: await loginOnlySignInEnded(GOOGLE_COLAB_PROVIDER_ID, accountId) };
}

/** Runtimes go on in the account that started them, so the user hears of those that are left in the one before. */
function runtimesOf(accountId: string): string[] {
  try {
    return readLedger().filter(row => row.account === accountId).map(row => row.id);
  } catch (error) {
    if (error instanceof ColabSettingsError) return [];
    throw error;
  }
}

/** Switch to the account `text` means. Without a text a person is asked, and anybody else gets the usage. */
export async function useAccount(text: string | undefined, json: boolean, deps: ColabAccountDeps, usage?: string): Promise<void> {
  const refusal = agentRefusal("ocx colab use", deps.agentDriven);
  if (refusal) throw new RuntimeApiError(refusal, 403, null);
  const accounts = savedAccounts();
  if (accounts.length === 0) throw new RuntimeApiError("No account is saved for Google Colab. Sign in with: ocx login google-colab", 404, null);
  const ask = json ? undefined : deps.ask ?? (process.stdin.isTTY && process.stdout.isTTY ? askInTerminal : undefined);
  if (text === undefined && !ask) throw new CliUsageError("Say which account to use. See the numbers with: ocx colab accounts", usage);
  const wanted = text ?? await askForAccount(accounts, ask!);
  if (wanted === undefined) return;
  const account = findSavedAccount(wanted, accounts, deps.agentDriven);
  if ("error" in account) throw new RuntimeApiError(account.error, account.status, null);

  const path = "/api/oauth/accounts/active";
  const body = JSON.stringify({ provider: GOOGLE_COLAB_PROVIDER_ID, accountId: account.id });
  const target = await operatorRequest(deps, "PUT", path, body);
  const { previousActiveAccountId: before, needsReauth = false } = await viaProxy<SelectionReceipt>(target.deps, path, {
    method: "PUT", body, headers: target.headers, redirect: "error",
  }, () => switchLocally(account.id));
  const changed = typeof before === "string" && before.length > 0 ? account.id !== before : null;
  const left = changed && before ? runtimesOf(before) : [];
  printData({ ok: true, provider: GOOGLE_COLAB_PROVIDER_ID, type: "oauth", activeId: account.id, changed, account: { ...account, inUse: true, signInAgain: needsReauth } }, json, [
    `Google Colab ${changed === null ? "" : changed ? "now " : "already "}uses ${accountLabel(account)}.`,
    ...(needsReauth ? ["Its sign-in has expired. Sign in to this account again with: ocx login google-colab"] : []),
    ...(left.length > 0 ? [`Still running in the account before, until idle: ${left.join(", ")}. Stop one now with: ocx colab stop <runtime>`] : []),
  ]);
}

/**
 * Wait for a sign-in that the proxy runs for `ocx account login`. Whether somebody is signed in says
 * nothing about it, because the account in use stays the same.
 */
export async function waitForSignIn(json: boolean, deps: ColabAccountDeps, flowId?: string): Promise<number> {
  if (!flowId?.trim()) throw new AccountOperationError("The proxy did not identify the started sign-in. Check ocx colab accounts before retrying.");
  const path = `/api/oauth/status?provider=${GOOGLE_COLAB_PROVIDER_ID}&flowId=${encodeURIComponent(flowId)}`;
  // A little longer than the sign-in itself may take, so that the reason it ended with arrives.
  const deadline = performance.now() + 470 * 2_000;
  for (let attempt = 0; attempt < 470; attempt += 1) {
    await Bun.sleep(Math.max(0, Math.min(2_000, Math.ceil(deadline - performance.now()))));
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    const state = await runtimeRequest<{ done?: boolean; error?: unknown; flowId?: string; status?: string }>(
      path, { redirect: "error" }, deps, { readTimeoutMs: Math.min(30_000, remaining) },
    );
    if (performance.now() >= deadline) break;
    if (state.flowId !== flowId || state.status === "idle") throw new AccountOperationError("This Colab sign-in is unavailable. Check ocx colab accounts before retrying.");
    const { done, error } = state;
    if (error) {
      // The proxy sends fixed texts only, for example that the time ran out and how to start again.
      console.error(`Error: ${terminalSafeText(String(error))}`);
      return 1;
    }
    if (done === true) {
      const agent = (deps.agentDriven ?? isAgentDriven)();
      printData(agent ? { ok: true } : { ok: true, accounts: savedAccounts() }, json,
        [`Logged in to ${GOOGLE_COLAB_PROVIDER_ID}. Check it with: ocx colab status`, ...linesAfterSignIn(() => agent)]);
      return 0;
    }
  }
  throw new CliUsageError("login timed out");
}

/** After a sign-in, which never changes the account in use. Nothing to say while only one is saved. */
export function linesAfterSignIn(agentDriven = isAgentDriven): string[] {
  if (agentDriven()) return [];
  const accounts = savedAccounts();
  const inUse = accounts.find(account => account.inUse);
  if (!inUse || accounts.length < 2) return [];
  return [`Google Colab uses ${accountLabel(inUse)}. Signing in does not change that.`, ...accountLines(accounts), "Switch with: ocx colab use <number>"];
}
