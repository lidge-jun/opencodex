/** A versioned, content-free identity for one kind of request failure. */
import { createHash } from "node:crypto";
import type { RequestFailureCause } from "../lib/request-failure-model";
import type { RequestCloseReason, RequestTerminalStatus } from "./request-outcome";
import type { PersistedUsageEntry } from "./log";

/** The tuple layout and its meaning are one contract. */
export const FAILURE_FINGERPRINT_VERSION = 1 as const;

/** The status reduced to its class. */
export const FAILURE_STATUS_CLASSES = Object.freeze([
  "1xx", "2xx", "3xx", "4xx", "5xx", "unknown",
] as const);

export type FailureStatusClass = typeof FAILURE_STATUS_CLASSES[number];

export type FailureFingerprint = `v${typeof FAILURE_FINGERPRINT_VERSION}:${string}`;

/** Everything a fingerprint is allowed to read, and nothing else. */
export interface FailureFingerprintFacts {
  readonly cause: RequestFailureCause;
  readonly statusClass: FailureStatusClass;
  readonly providerClass: string | null;
  readonly inboundProtocol: NonNullable<PersistedUsageEntry["inboundProtocol"]> | null;
  readonly terminalStatus: RequestTerminalStatus | null;
  readonly closeReason: RequestCloseReason | null;
  readonly transportPhase: NonNullable<PersistedUsageEntry["transportPhase"]> | null;
  readonly terminalSource: NonNullable<PersistedUsageEntry["terminalSource"]> | null;
}

/** Fixed positions, with every absent fact written as an explicit `null`. */
export type FailureFingerprintTuple = readonly [
  version: typeof FAILURE_FINGERPRINT_VERSION,
  cause: FailureFingerprintFacts["cause"],
  statusClass: FailureFingerprintFacts["statusClass"],
  providerClass: FailureFingerprintFacts["providerClass"],
  inboundProtocol: FailureFingerprintFacts["inboundProtocol"],
  terminalStatus: FailureFingerprintFacts["terminalStatus"],
  closeReason: FailureFingerprintFacts["closeReason"],
  transportPhase: FailureFingerprintFacts["transportPhase"],
  terminalSource: FailureFingerprintFacts["terminalSource"],
];

export function failureStatusClass(status: unknown): FailureStatusClass {
  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
    return "unknown";
  }
  const index = Math.floor(status / 100) - 1;
  return FAILURE_STATUS_CLASSES[index] ?? "unknown";
}

export function canonicalFailureFingerprintTuple(
  facts: FailureFingerprintFacts,
): FailureFingerprintTuple {
  return [
    FAILURE_FINGERPRINT_VERSION,
    facts.cause,
    facts.statusClass,
    facts.providerClass,
    facts.inboundProtocol,
    facts.terminalStatus,
    facts.closeReason,
    facts.transportPhase,
    facts.terminalSource,
  ];
}

/** The version travels in the value, not only in the hashed input. */
export function computeFailureFingerprint(facts: FailureFingerprintFacts): FailureFingerprint {
  const digest = createHash("sha256")
    .update(JSON.stringify(canonicalFailureFingerprintTuple(facts)))
    .digest("hex");
  return `v${FAILURE_FINGERPRINT_VERSION}:${digest}`;
}
