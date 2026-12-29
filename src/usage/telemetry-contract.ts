/**
 * The telemetry vocabulary both the proxy and the dashboard read. Importing these names from `./log`
 * therefore dragged `node:fs`, `node:crypto` and the config barrel into the browser build, where a
 * parameter property in `src/config/atomic-write.ts` fails to compile.
 */

/** Public, opaque account labels used by the usage log and dashboard. */
export const ACCOUNT_LOG_LABEL_RE = /^(?:main|[po][a-f0-9]{6}|k[a-f0-9]{32})$/;

/** Recovery kinds recorded per attempt in the usage log; the dashboard renders localized labels for these wire values. */
export const ATTEMPT_RECOVERY_KIND_ROSTER = Object.freeze([
  "transient-5xx",
  "connection-reset",
  "offline-resend",
  "oauth-401",
  "oauth-account-403",
  "key-401",
  "key-429",
  "rate-limit-429",
  "anthropic-oauth-429",
  "oauth-account-429",
  "oauth-account-402",
  "image-413",
  "console-go-upload-retry",
  "opaque-blob-rejection",
  "empty-completion",
  "reasoning-effort-downgrade",
  "anthropic-fast-downgrade",
] as const);

export type AttemptRecoveryKind = typeof ATTEMPT_RECOVERY_KIND_ROSTER[number];

/** Why a recovery this request was otherwise willing to make did not happen. */
export const ATTEMPT_RECOVERY_WITHHELD_ROSTER = Object.freeze([
  "retry-send-budget",
  "rotation-send-budget",
] as const);

export type AttemptRecoveryWithheld = typeof ATTEMPT_RECOVERY_WITHHELD_ROSTER[number];

/** How far a failed exchange got, ordered by how much the DOWNSTREAM CLIENT observed. */
export const REQUEST_FAILURE_STAGES = Object.freeze([
  /** No response head exists. Whether the origin began the turn is not known from the stage alone. */
  "pre-header",
  /** A status line and headers exist, and no protocol body event has been parsed yet. */
  "headers-only",
  /** The protocol body began with control events only -- `response.created`, quota frames. */
  "protocol-prelude",
  /** At least one output-bearing event reached the caller. */
  "semantic-output",
  /** A tool call or other externally visible effect was emitted. */
  "side-effect",
  /** A terminal event settled the turn after its answer reached the caller. */
  "terminal",
] as const);

export type RequestFailureStage = typeof REQUEST_FAILURE_STAGES[number];

/**
 * Why the request failed, as one closed dictionary for every layer. Bounded on purpose: these are
 * wire values a maintainer reads and a metric labels by, never a credential, an account identifier,
 * an upstream body or prompt content.
 */
export const REQUEST_FAILURE_CAUSES = Object.freeze([
  /** The bytes provably never reached the origin: connect refused, DNS failure, TLS handshake. */
  "transport-unsent",
  /** The bytes left and the connection died before a head. The origin may be running the turn. */
  "transport-ambiguous",
  /** The origin answered that it would not start the turn now: 503, overloaded, backpressure. */
  "upstream-declined",
  /** A 429 rate limit. Capacity is momentarily gone; waiting is the remedy. */
  "rate-limit",
  /** Plan or credit quota is gone. Waiting out a retry window does not help; the account must change. */
  "quota-exhausted",
  /** Credentials were rejected: 401, 403 on identity. */
  "credential-rejected",
  /** The origin evaluated the content and refused it. Identical bytes get the identical refusal. */
  "policy-refusal",
  // The origin rejected a request PARAMETER rather than the content: an unsupported reasoning effort, an
  // unknown field.
  "parameter-rejected",
  /** Opaque replay state was rejected as unverifiable. Only a request without it can succeed. */
  "ciphertext-refusal",
  /** The payload exceeded a size the origin accepts. */
  "payload-too-large",
  /** The payload was rejected on its merits: unsupported media, malformed part. No repair helps. */
  "payload-rejected",
  /** The origin returned a server-side fault. */
  "upstream-fault",
  /** The turn settled carrying no usable output. */
  "empty-output",
  /** The caller went away. */
  "client-cancelled",
  /** This proxy refused before dispatch: send budget, route policy, replay refusal. */
  "local-refusal",
] as const);

export type RequestFailureCause = typeof REQUEST_FAILURE_CAUSES[number];

/** Whether this proxy may send the request again. */
export const RESEND_PERMISSIONS = Object.freeze([
  /** The same request may be sent again. */
  "permitted",
  /** Only a modified request may be sent: rotated credential, stripped ciphertext. */
  "permitted-after-repair",
  /** Upstream execution state is unknown. No AUTOMATIC resend. */
  "refused-ambiguous",
  /** The caller already observed output or an externally visible effect. */
  "refused-committed",
  /** Identical bytes would get the identical answer. */
  "refused-futile",
] as const);

export type ResendPermission = typeof RESEND_PERMISSIONS[number];

/** Where a terminal or failure was observed on the wire. */
export const REQUEST_TRANSPORT_PHASES = Object.freeze([
  "pre_headers",
  "mid_stream",
  "terminal_sse",
] as const);

export type RequestTransportPhase = typeof REQUEST_TRANSPORT_PHASES[number];

/** What an attempt actually delivered, as five bounded counts. */
export interface AttemptDeliverySummary {
  /** Events this attempt's adapter produced. */
  adapterEvents: number;
  /** Frames that reached the client transport, after a successful enqueue. */
  relayedEvents: number;
  /** UTF-8 bytes of output-bearing delta actually relayed. Never the content itself. */
  semanticBytes: number;
  /** Externally visible effects relayed: a tool call or a search call starting. */
  sideEffectEvents: number;
  /** Terminal frames relayed. Zero on a delivered stream is the missing-terminal signal. */
  terminalEvents: number;
}

/** What one logical request spent upstream, decomposed by how much of it is explained. */
export interface RequestSpendTotals {
  /** Physical upstream sends summed across every attempt, combo children included. */
  sends: number;
  /** Sends whose attempt reached a terminal status, so the spend has a known outcome. */
  settled: number;
  /**
   * Sends charged with no terminal outcome behind them: an attempt abandoned mid-flight, or a budget
   * charge no attempt row ever accounted for.
   */
  unresolved: number;
  /** Model sends the request execution budget charged. Absent when no budget was attached. */
  reserved?: number;
}
