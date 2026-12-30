/** `ocx account grok-legacy-oauth`: device sign-in and quota of the separate xAI Grok (Legacy OAuth) provider. */
import { writeLoginInstructions } from "./account-auth";
import { cell, isRecord, joined, quotaText, records, runProviderAccounts, statusText, table, type JsonRecord, type ProviderCall } from "./account-local-provider";
import { AccountOperationError } from "./account-usage";
import { modelSelectionGuidance } from "./model-selection-guidance";
import { CliUsageError, takeBooleanOption, takeFlag, takeOption, type RuntimeApiDeps } from "./runtime-api";

const TITLE = "xAI Grok (Legacy OAuth)";
const LOGIN = "/api/grok-legacy-oauth/login";
const USAGE = `Usage:
  ocx account grok-legacy-oauth [status] [--flow <flow-id>] [--json]
  ocx account grok-legacy-oauth login [--id <account-id>] [--add-account <on|off>] [--no-wait] [--json]
  ocx account grok-legacy-oauth cancel [--flow <flow-id>] [--json]
  ocx account grok-legacy-oauth quota [--id <account-id>] [--no-monthly-fallback] [--json]`;

/** xAI limits a device code to 30 minutes. The wait ends shortly after that, also when the proxy stops answering. */
const POLL_MS = 2_000;
const WAIT_MS = 31 * 60_000;
const REQUEST_MS = 10_000;
/** Starting also waits for xAI. */
const START_MS = 60_000;

const isTimeout = (error: unknown): boolean => error instanceof DOMException && error.name === "TimeoutError";

function nonBlankOption(call: ProviderCall, flag: string): string | undefined {
  const value = takeOption(call.args, flag)?.trim();
  if (value === "") throw new CliUsageError(`${flag} requires a value`);
  return value;
}

function statusLines(answer: JsonRecord): string[] {
  const hint = isRecord(answer.hint) ? answer.hint : {};
  return [
    `${TITLE}: ${answer.loggedIn === true ? "signed in" : "not signed in"}`,
    ...(answer.status === "pending" ? [
      `Sign-in in progress${typeof answer.flowId === "string" ? `, flow ${cell(answer.flowId)}` : ""}.`,
      ...(typeof hint.url === "string" ? [`Open: ${cell(hint.url)}`] : []),
      ...(typeof hint.deviceCode === "string" ? [`Code: ${cell(hint.deviceCode)}`] : []),
    ] : answer.status === "error" ? [`The last sign-in failed: ${cell(answer.error)}`] : []),
    ...(records(answer.accounts).length === 0 ? [] : table(["ACCOUNT", "EMAIL", "STATUS"], records(answer.accounts).map(row => [
      cell(row.id), cell(row.email), joined([row.active === true && "selected", row.paused === true && "paused", row.needsReauth === true && "sign-in needed"]),
    ]))),
  ];
}

async function login(call: ProviderCall): Promise<void> {
  const accountId = nonBlankOption(call, "--id");
  const addAccount = takeBooleanOption(call.args, "--add-account");
  const noWait = takeFlag(call.args, "--no-wait");
  call.done();
  if (accountId !== undefined && addAccount !== undefined) throw new CliUsageError("--id signs in to an existing account again, so --add-account does not apply.");
  if (call.json && !noWait) throw new CliUsageError("--json requires --no-wait. Follow the returned flow with: ocx account grok-legacy-oauth status --flow <flow-id>");
  await call.pin();
  let start: JsonRecord;
  try { start = await call.send("POST", LOGIN, accountId === undefined ? { addAccount: addAccount ?? true } : { accountId }, START_MS); }
  catch (error) {
    if (!isTimeout(error)) throw error;
    throw new AccountOperationError("The proxy did not answer in time, so a sign-in may have started. Check: ocx account grok-legacy-oauth status");
  }
  const { flowId } = start;
  if (typeof flowId !== "string" || typeof start.verificationUri !== "string") throw new AccountOperationError("The proxy did not start a device sign-in.");
  if (call.json) return call.print(start, []);
  writeLoginInstructions([
    `Open this URL to sign in:\n${cell(start.verificationUri)}`,
    typeof start.userCode === "string" ? `Device code: ${cell(start.userCode)}` : "",
    `Flow: ${cell(flowId)}`,
  ]);
  if (noWait) return;
  const read = (timeoutMs: number) => call.send("GET", `${LOGIN}?flowId=${encodeURIComponent(flowId)}`, undefined, timeoutMs);
  /** Report this flow's outcome, or return false while it is pending. */
  const settled = (state: JsonRecord): boolean => {
    if (state.status === "error") throw new AccountOperationError(`The sign-in failed: ${cell(state.error)}`);
    if (state.status !== "complete") return false;
    // The proxy saves nothing when the account was removed during the wait.
    if (accountId !== undefined && Array.isArray(state.accounts) && !records(state.accounts).some(row => row.id === accountId)) {
      throw new AccountOperationError("The proxy no longer has this account, so the sign-in is not saved.");
    }
    // `email` in the answer is the active account's, which need not be the one that signed in.
    call.print(state, [`Signed in to ${TITLE}.`, ...modelSelectionGuidance("grok-legacy-oauth")]);
    return true;
  };
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    await Bun.sleep(Math.max(0, Math.min(POLL_MS, deadline - Date.now())));
    const left = deadline - Date.now();
    if (left <= 0) break;
    let state: JsonRecord;
    try { state = await read(Math.min(REQUEST_MS, left)); }
    catch (error) {
      if (isTimeout(error)) continue;
      throw error;
    }
    if (state.flowId !== flowId || state.status === "idle") throw new AccountOperationError("The proxy no longer has this sign-in. Start it again.");
    if (settled(state)) return;
  }
  let cancelled = false;
  let last: JsonRecord = {};
  try {
    cancelled = (await call.send("POST", LOGIN, { action: "cancel", flowId }, REQUEST_MS)).cancelled === true;
    // Nothing was left to cancel, so the sign-in may have finished after the last read.
    if (!cancelled) last = await read(REQUEST_MS);
  } catch { /* The outcome stays unknown. */ }
  // The proxy also answers `cancelled` when it only cleared a sign-in that had already failed.
  if (cancelled) throw new AccountOperationError("The sign-in timed out and is no longer running.");
  if (last.flowId === flowId && settled(last)) return;
  throw new AccountOperationError(`The sign-in timed out and the proxy did not confirm that it was cancelled, so it may have completed. Check: ocx account grok-legacy-oauth status --flow ${flowId}`);
}

const ACTIONS: Record<string, (call: ProviderCall) => Promise<void>> = {
  status: async call => {
    const flowId = nonBlankOption(call, "--flow");
    call.done();
    const answer = await call.send("GET", `${LOGIN}${flowId === undefined ? "" : `?flowId=${encodeURIComponent(flowId)}`}`);
    call.print(answer, statusLines(answer));
  },
  login,
  cancel: async call => {
    const flowId = nonBlankOption(call, "--flow");
    call.done();
    const answer = await call.send("POST", LOGIN, { action: "cancel", ...(flowId === undefined ? {} : { flowId }) });
    call.print(answer, [answer.cancelled === true ? `The ${TITLE} sign-in is no longer running.` : "No matching sign-in was running."]);
  },
  quota: async call => {
    const accountId = nonBlankOption(call, "--id");
    const weeklyOnly = takeFlag(call.args, "--no-monthly-fallback");
    call.done();
    const query = new URLSearchParams({ ...(accountId === undefined ? {} : { accountId }), ...(weeklyOnly ? { allowMonthlyFallback: "false" } : {}) });
    const answer = await call.send("GET", `/api/grok-legacy-oauth/quota${query.size ? `?${query}` : ""}`);
    call.print(answer, [
      `${TITLE}: ${statusText(answer.status)}`,
      ...(typeof answer.accountId === "string" ? [`account: ${joined([typeof answer.email === "string" && cell(answer.email), cell(answer.accountId)])}`] : []),
      `quota: ${quotaText(answer.quota)}`,
      ...(typeof answer.detail === "string" ? [cell(answer.detail)] : []),
    ]);
  },
};

export const cmdGrokLegacyAccounts = (args: string[], deps: RuntimeApiDeps): Promise<number> =>
  runProviderAccounts("grok-legacy-oauth", USAGE, args, deps, ACTIONS);
