/**
 * One token exchange of a Codex pool account, through the credential protocol.
 *
 * account-store.ts decides when an account needs a new access token and shares one refresh between
 * callers. This file sends the refresh token and maps the outcome to the errors of the pool.
 */
import { exchangeCredential, CredentialShutdownError, rowsOfLogin, type CredentialExchangeAttempt, type CredentialRecordNext, type CredentialRow } from "../oauth/credential-protocol";
import { CredentialNotSentError, CredentialUnusableAccessError, isRetryableCredentialRefusal, provenNotSent, reportRotatedToken } from "../oauth/credential-protocol/exchange";
import { CHATGPT_CREDENTIAL_ISSUER, credentialProviderPolicy } from "../oauth/credential-protocol/provider-class";
import { withCredentialStores } from "../oauth/credential-stores";
import { CHATGPT_CLIENT_ID, CHATGPT_TOKEN_URL } from "../oauth/chatgpt";
import { readBoundedResponseBody } from "../lib/bounded-body";
import { assertCodexAccountRoute, codexAccountFetch } from "./account-egress-runtime";
import { bearerFitsWorkspace, CodexCredentialRefreshBusyError, CodexCredentialRefreshLockTimeoutError, recordRefusedGrant, refreshGrantFingerprintForToken, TokenRefreshError } from "./account-store";
import { classifyChatgptRefreshFailure, noteChatgptRefreshFailure } from "./chatgpt-refresh-failure";
import { NativeProfileError } from "./native-profile-types";
import { gatherGrantEvidence, withEvidence } from "./refresh-grant-state";
import { issuedTokenExpiresAt } from "./token-expiry";

export interface PoolExchangeAccount { id: string; generation: number; refreshToken: string; workspace: string }

export interface PoolExchangeOptions {
  signal: AbortSignal;
  label(id: string): string;
  /** Throws when the token must not be sent any more, or when nobody needs the refresh now. */
  assertDue(): void;
  /** Called when a refusal has been stored, or its save waits for a busy lock. */
  onRefused(error: TokenRefreshError): void;
  /** The answer was for another workspace. refreshToken is the valid one of this login now, and it is on disk. */
  onOtherWorkspace(refreshToken: string): Promise<void>;
}

/** Settles when every account that holds the token has the refusal. False: it could not be stored. */
interface PoolRefusal { recorded?: Promise<boolean> }

async function sendPoolRefresh(account: PoolExchangeAccount, attempt: CredentialExchangeAttempt, options: PoolExchangeOptions, refusal: PoolRefusal): Promise<CredentialRecordNext> {
  const { id, refreshToken } = account;
  const { signal } = attempt;
  // A missing or invalid route is a local refusal. The token is unused and may be sent once it is fixed.
  try { assertCodexAccountRoute(id, CHATGPT_TOKEN_URL); }
  catch (cause) { throw cause instanceof Error ? Object.assign(cause, { requestNotSent: true }) : cause; }
  let response: Response;
  try {
    // An account with its own route (codexAccounts[].egress) refreshes through it, like its requests.
    response = await codexAccountFetch(id)(CHATGPT_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ client_id: CHATGPT_CLIENT_ID, grant_type: "refresh_token", refresh_token: refreshToken }),
      redirect: "manual",
      keepalive: false,
      signal,
    });
  } catch (cause) {
    if (provenNotSent(cause, CHATGPT_TOKEN_URL)) throw new CredentialNotSentError("the ChatGPT login service could not be reached", { cause });
    throw cause;
  }
  if (!response.ok) {
    // What is known now, before the body is read. A login or validation that comes later refutes the refusal.
    const holders = gatherGrantEvidence(refreshGrantFingerprintForToken(refreshToken));
    const body = await readBoundedResponseBody(response, { signal, maxBytes: 16_384, fatalUtf8: true }).catch(() => undefined);
    const failure = classifyChatgptRefreshFailure(response.status, body?.displaySafe ? body.text : "");
    const { reason, code } = failure;
    noteChatgptRefreshFailure("pool", response.status, failure, options.label(id));
    const refused = withEvidence(new TokenRefreshError(
      reason, "Codex token refresh failed (" + reason + "); reauthenticate the account.", response.status, code, account.generation,
    ), holders);
    if (reason !== "unknown") {
      refusal.recorded = recordRefusedGrant(refreshToken, { reason, ...(code ? { code } : {}), failedAtMs: Date.now() }, holders);
      options.onRefused(refused);
    }
    throw refused;
  }
  const data = (await response.json()) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown } | null;
  await reportRotatedToken(data?.refresh_token, refreshToken, next => attempt.rotated({ refresh: next, access: "", expires: 0, partial: true }));
  if (typeof data?.access_token !== "string" || !data.access_token.trim()) throw new Error("Codex token refresh response missing access_token");
  if (!bearerFitsWorkspace(data.access_token, account.workspace)) throw new CredentialUnusableAccessError("the new access token is for another workspace");
  return {
    access: data.access_token,
    refresh: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : refreshToken,
    expires: issuedTokenExpiresAt(data.access_token, data.expires_in),
    partial: false,
  };
}

export type PoolTokenExchange =
  | { kind: "changed" }
  | { kind: "held" }
  /** The accounts keep the refresh token of the answer and ask for a login. */
  | { kind: "other-workspace" }
  | {
    kind: "exchanged";
    credential: CredentialRecordNext;
    /** False while the save goes on in the background; durable settles when it ends. */
    stored: boolean;
    durable: Promise<void>;
    /** Every pool account that receives the credential, with the generation it had. */
    accounts: ReadonlyMap<string, number>;
  };

export async function exchangePoolToken(account: PoolExchangeAccount, options: PoolExchangeOptions): Promise<PoolTokenExchange> {
  let targets: CredentialRow[] = [];
  const refusal: PoolRefusal = {};
  try {
    const result = await withCredentialStores(CHATGPT_CREDENTIAL_ISSUER, account.refreshToken, stores => exchangeCredential({
      policy: credentialProviderPolicy("chatgpt"), refreshToken: account.refreshToken, stores, signal: options.signal,
      select(rows) {
        const own = rows.find(row => row.store === "codex" && row.account === account.id);
        // A grant says nothing about whose login it is, so other rows need the same proven identity.
        targets = own?.generation !== account.generation || own.refresh !== account.refreshToken ? []
          : rowsOfLogin(rows, own, own.grant);
        if (targets.length > 0) options.assertDue();
        return targets;
      },
      send: attempt => sendPoolRefresh(account, attempt, options, refusal),
      mark: row => row.store === "codex" ? refusal.recorded : undefined,
      // The pool stops a refused token by itself, and a login or a validation allows one more try. Only a token that
      // upstream calls used, or that another store holds as well, is ended for good.
      mayTryAgain: (error, holders) => error instanceof TokenRefreshError && error.code !== "refresh_token_reused" && holders.every(row => row.store === "codex"),
      onUnusableAccess: next => options.onOtherWorkspace(next.refresh),
    }), options.signal);
    if (result.kind !== "exchanged") return result;
    return { ...result, accounts: new Map(targets.filter(row => row.store === "codex").map(row => [row.account, row.generation as number])) };
  } catch (cause) {
    if (cause instanceof CredentialUnusableAccessError) return { kind: "other-workspace" };
    if (cause instanceof CredentialShutdownError) throw new CodexCredentialRefreshBusyError();
    // Every consumer of the pool knows this error as "nothing learned about the login, try again".
    if (isRetryableCredentialRefusal(cause) || (cause instanceof NativeProfileError && cause.retryable)) {
      throw new CodexCredentialRefreshLockTimeoutError("Codex account refresh did not start: " + cause.message, { cause });
    }
    throw cause;
  }
}
