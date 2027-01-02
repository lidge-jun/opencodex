import { normalizePersistedJevDecision } from "../usage/jev-stats";
import { normalizeClaudeCompatibilityUsageLog } from "../usage/log";
import { isKnownClassifierStage } from "../usage/log-normalize";
import { persistentVerificationField } from "../usage/persistent-verification";
import type { RequestLogContext, RequestLogEntry } from "./request-log";

export function requestEvidenceFields(source: Pick<RequestLogContext, "jevDecision" | "claudeCompatibility" | "persistentVerification">) {
  const jevDecision = normalizePersistedJevDecision(source.jevDecision);
  const claudeCompatibility = normalizeClaudeCompatibilityUsageLog(source.claudeCompatibility);
  return {
    ...(jevDecision ? { jevDecision } : {}),
    ...(claudeCompatibility ? { claudeCompatibility } : {}),
    ...persistentVerificationField(source.persistentVerification),
  };
}

export function withKnownEvidence(entry: RequestLogEntry): RequestLogEntry {
  if (Object.hasOwn(entry, "classifierStage") && !isKnownClassifierStage(entry.classifierStage)) {
    const { classifierStage: _dropped, ...rest } = entry; entry = rest;
  }
  if (!Object.hasOwn(entry, "persistentVerification")) return entry;
  const { persistentVerification, ...rest } = entry;
  return { ...rest, ...persistentVerificationField(persistentVerification) };
}
