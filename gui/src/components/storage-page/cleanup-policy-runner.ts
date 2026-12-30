import { formatBytes } from "../../format-bytes";
import type { Locale, TFn } from "../../i18n/translation-context";
import {
  GB,
  policyFieldsFromResponse,
  sleep,
  type CleanupPolicy,
} from "./storage-cleanup-types";

export function buildCleanupPolicyBody(
  policy: CleanupPolicy | null,
  thresholdGb: string,
  targetMode: "percent" | "reduce",
  percent: string,
  reduceGb: string,
): CleanupPolicy | null {
  if (!policy) return null;
  const thresholdRaw = thresholdGb.trim();
  if (thresholdRaw === "") return null;
  const threshold = Number(thresholdRaw);
  if (!Number.isFinite(threshold) || threshold < 0) return null;

  let target: CleanupPolicy["target"];
  if (targetMode === "reduce") {
    const raw = reduceGb.trim();
    if (raw === "") return null;
    const reduce = Number(raw);
    if (!Number.isFinite(reduce) || reduce < 0) return null;
    target = { reduceToBytes: Math.floor(reduce * GB) };
  } else {
    const pct = Number(percent);
    if (!Number.isFinite(pct) || pct < 1 || pct > 100) return null;
    target = { removeOldestPercent: Math.min(100, Math.max(1, Math.floor(pct))) };
  }

  return {
    enabled: policy.enabled,
    trigger: { archivedBytesOver: Math.floor(threshold * GB) },
    target,
    schedule: policy.schedule,
    mode: policy.mode,
  };
}

export async function executeCleanupPolicyRun({
  apiBase,
  base,
  locale,
  t,
  signal,
  applyPolicy,
  setError,
  setStatus,
  onDone,
}: {
  apiBase: string;
  base: CleanupPolicy;
  locale: Locale;
  t: TFn;
  signal: AbortSignal;
  applyPolicy: (json: CleanupPolicy) => void;
  setError: (msg: string | null) => void;
  setStatus: (msg: string | null) => void;
  onDone: () => void;
}): Promise<void> {
  // Persist current drafts only — never flip enabled:true; Run now must not opt
  // the user into recurring cleanup.
  const saveRes = await fetch(`${apiBase}/api/storage/cleanup-policy`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(base),
    signal,
  });
  if (signal.aborted) return;
  if (!saveRes.ok) {
    setError(t("storage.policy.saveFailed"));
    return;
  }
  const saved = await saveRes.json() as { policy?: CleanupPolicy; error?: string };
  if (signal.aborted) return;
  if (!saved.policy) {
    setError(t("storage.policy.saveFailed"));
    return;
  }
  applyPolicy(saved.policy);

  const res = await fetch(`${apiBase}/api/storage/cleanup-policy/run`, {
    method: "POST",
    signal,
  });
  if (signal.aborted) return;
  if (res.status === 409) {
    const conflict = await res.json().catch(() => ({})) as {
      error?: string;
      policy?: CleanupPolicy;
    };
    if (signal.aborted) return;
    if (conflict.policy) applyPolicy(conflict.policy);
    setError(t("storage.policy.alreadyRunning"));
    return;
  }
  if (!res.ok) {
    const failed = await res.json().catch(() => ({})) as {
      error?: string;
      policy?: CleanupPolicy;
    };
    if (signal.aborted) return;
    if (failed.policy) applyPolicy(failed.policy);
    if (failed.error === "already_running") {
      setError(t("storage.policy.alreadyRunning"));
      return;
    }
    setError(t("storage.policy.runFailed"));
    return;
  }
  const startJson = await res.json() as {
    ok?: boolean;
    started?: boolean;
    error?: string;
    job?: CleanupPolicy["job"];
    policy?: CleanupPolicy;
  };
  if (signal.aborted) return;
  if (startJson.policy) applyPolicy(startJson.policy);
  if (startJson.error === "already_running") {
    setError(t("storage.policy.alreadyRunning"));
    return;
  }
  if (!startJson.started || !startJson.job?.startedAt) {
    setError(t("storage.policy.runFailed"));
    return;
  }

  const startedAt = startJson.job.startedAt;
  const deadline = Date.now() + 120_000;
  let outcome: NonNullable<CleanupPolicy["job"]>["lastOutcome"] | undefined;
  let finalPolicy: CleanupPolicy | undefined;

  while (Date.now() < deadline) {
    if (signal.aborted) return;
    await sleep(250);
    if (signal.aborted) return;
    const pollRes = await fetch(`${apiBase}/api/storage/cleanup-policy`, { signal });
    if (signal.aborted) return;
    if (!pollRes.ok) continue;
    const body = await pollRes.json() as CleanupPolicy;
    if (signal.aborted) return;
    finalPolicy = policyFieldsFromResponse(body);
    applyPolicy(body);
    const job = body.job;
    if (!job) continue;
    if (job.status === "running") continue;
    if (job.startedAt === startedAt && job.lastOutcome) {
      outcome = job.lastOutcome;
      break;
    }
    if (job.finishedAt && job.finishedAt >= startedAt && job.lastOutcome) {
      outcome = job.lastOutcome;
      break;
    }
  }

  if (signal.aborted) return;
  if (finalPolicy) applyPolicy(finalPolicy);
  if (!outcome) {
    setError(t("storage.policy.runFailed"));
    return;
  }

  reportCleanupOutcome(outcome, { locale, t, setStatus, setError, onDone });
}

function reportCleanupOutcome(
  outcome: NonNullable<NonNullable<CleanupPolicy["job"]>["lastOutcome"]>,
  { locale, t, setStatus, setError, onDone }: {
    locale: Locale;
    t: TFn;
    setStatus: (message: string) => void;
    setError: (message: string) => void;
    onDone: () => void;
  },
): void {
  if (outcome.skipped === "disabled") {
    setStatus(t("storage.policy.skippedDisabled"));
  } else if (outcome.ok && outcome.metadataPersistenceError) {
    setError(t("storage.policy.metadataSaveWarning"));
    if (outcome.removed !== undefined) onDone();
  } else if (outcome.skipped === "under_threshold") {
    setStatus(t("storage.policy.skippedUnder"));
  } else if (outcome.skipped === "nothing_selected") {
    setStatus(t("storage.policy.skippedEmpty"));
  } else if (outcome.deferred === "codex_busy" || outcome.error === "codex_busy") {
    setError(t("storage.cleanup.err.codex_busy"));
  } else if (!outcome.ok) {
    setError(t("storage.policy.runFailed"));
  } else {
    setStatus(
      outcome.mode === "permanent"
        ? t("storage.policy.donePermanent", {
          count: String(outcome.removed ?? 0),
          size: formatBytes(outcome.freedBytes ?? 0, locale),
        })
        : t("storage.policy.doneQuarantine", {
          count: String(outcome.removed ?? 0),
          size: formatBytes(outcome.freedBytes ?? 0, locale),
        }),
    );
    onDone();
  }
}
