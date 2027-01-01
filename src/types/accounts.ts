export interface CodexAccount {
  id: string;
  email: string;
  /** User-owned display label; never participates in routing or identity checks. */
  alias?: string;
  plan?: string;
  /**
   * Provenance of `plan`. WHAM (live quota API) is authoritative; the JWT
   * `chatgpt_plan_type` claim is a fallback that may lag a plan change. A JWT write
   * must never overwrite a WHAM-sourced plan observed for the same credential
   * generation — only a newer generation (token refresh after the WHAM read) may.
   */
  planSource?: "jwt" | "wham";
  /** Credential generation at which `plan`/`planSource` was recorded. */
  planCredentialGeneration?: number;
  chatgptAccountId?: string;
  logLabel?: string;
  isMain: boolean;
  /** This account's own upstream route (proxy / noProxy); absent uses the provider's. */
  egress?: import("./pool-account").PoolAccountEgress;
}

export interface CodexAccountCredentials {
  /** Read-only Orca auth.json link; Orca exclusively owns OAuth refresh. */
  sourceAuthPath?: string;
  /** Bind the link to the originally imported OAuth subject. */
  sourceSubject?: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  chatgptAccountId: string;
}

export interface CodexAccountCredentialRecord {
  credential?: CodexAccountCredentials;
  generation: number;
  refreshGrantFingerprint?: string;
  /** Private non-secret publication identity, stable across same-account token refresh. */
  quotaHistoryIdentity?: string;
  /** Generation that introduced the stored access token. */
  accessTokenGeneration?: number;
  deletedAt?: number;
  replacedAt?: number;
  lastCodexValidatedAt?: number;
  lastCodexValidationStatus?: "ok" | "failed";
  lastCodexValidationError?: string;
  /** OAuth succeeded while quota was exhausted; never route until deferred validation succeeds. */
  codexValidationPending?: boolean;
  /**
   * Set when the recorded failure is TERMINAL: the OAuth grant itself was revoked or has expired, so
   * no retry can recover it and only a re-login will. It distinguishes a dead credential from a
   * transient warmup or probe failure that may clear on its own. An unknown extra key is carried
   * through untouched instead, which keeps a downgrade from deleting the account entry and its
   * credential.
   */
  lastCodexValidationTerminal?: boolean;
  /** Id of the last completed validation. A failure found before it does not count, whenever it is written. */
  codexValidation?: string;
  /** Provider code behind the last failed verdict, from a fixed vocabulary. */
  lastCodexValidationCode?: string;
  /** The refresh grant the token endpoint refused for good. */
  refreshGrantFailedFingerprint?: string;
  /** The token endpoint's reason, kept apart from verdicts about this account or its access token. */
  refreshGrantFailedCode?: string;
  /** When it was refused. An access token that is still valid may be used for a limited time after. */
  refreshGrantFailedAt?: number;
  sameBearer401State?: SameBearer401State;
}

/** Rejections of the stored access token: upstream answered 401 and a refresh returned the same token. */
export interface SameBearer401State {
  /** SHA-256 of the access token. */
  bearerFingerprint: string;
  count: number;
  /** Ids of the counted rounds, oldest first. A 401 to a request sent before the last one belongs to that round. */
  rounds?: string[];
  /** The last rejection of the token on this account, not only on another one that holds it. Each gets its own id. */
  rejected?: string;
  /** The refresh now running for this token. It is replaced only when its owner is proven gone. */
  activeClaim?: {
    claimId: string;
    ownerPid: number;
    processStartTimeMs: number | null;
    /** A file its owner keeps locked for as long as it can still settle the claim. */
    leasePath: string;
    /** For diagnosis only. Age never ends a claim. */
    claimedAtMs: number;
    /** Upstream accepted the token after this round's 401, so the round does not count. */
    accepted?: true;
  };
}

/** `codexAuthMethod`: "auto" keeps the caller's choice; "device-only" forces the device grant. */
export type CodexAuthMethod = "auto" | "device-only";

/** Codex pool login settings of `OcxConfig`, kept here because `config.ts` sits at its file-size cap. */
export interface CodexAccountLoginConfig {
  /** How Codex (ChatGPT) pool account logins authorize. */
  codexAuthMethod?: CodexAuthMethod;
}
