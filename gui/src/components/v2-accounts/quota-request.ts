import { useEffect, useState } from "react";
import { isApiTargetCaptureCurrent, targetFetch, type ApiTargetCapture } from "../../api";
import { withFetchDeadline } from "../../bounded-fetch";
import type { TKey } from "../../i18n/translation-context";

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export class QuotaConflict extends Error {}

export async function quotaRequest(capture: ApiTargetCapture, path: string, signal: AbortSignal, body?: object) {
  return withFetchDeadline(20_000, signal, async bounded => {
    const response = await targetFetch(capture, `${capture.apiBase}/api/codex-auth/${path}`, {
      signal: bounded,
      ...(body ? { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    if (response.status === 409) throw new QuotaConflict();
    if (!response.ok) throw new Error("Account request failed");
    const payload: unknown = await response.json();
    if (!record(payload)) throw new Error("Invalid account response");
    return payload;
  });
}

type Read<T> = { value?: T; error?: TKey };

/** An expanded diagnostic belongs to one roster snapshot. Even the same slot id can
 * now refer to a new credential. Retire its data synchronously on replacement. */
export function useQuotaRead<T>(capture: ApiTargetCapture, path: string, snapshot: object,
  parse: (data: Record<string, unknown>) => T) {
  const [revision, setRevision] = useState(0);
  const [read, setRead] = useState<Read<T> & { snapshot: object; revision: number }>();
  const current = read?.snapshot === snapshot && read.revision === revision ? read : undefined;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    function publish(result: Read<T>) {
      if (!signal.aborted && isApiTargetCaptureCurrent(capture)) setRead({ ...result, snapshot, revision });
    }
    void quotaRequest(capture, path, signal).then(data => publish({ value: parse(data) }))
      .catch(error => publish({ error: error instanceof QuotaConflict ? "accountsV2.conflict" : "accountsV2.loadError" }));
    return () => controller.abort();
  }, [capture, path, snapshot, revision, parse]);
  return { ...current, reload: () => setRevision(value => value + 1) };
}
