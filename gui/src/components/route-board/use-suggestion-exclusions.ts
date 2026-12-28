/**
 * The providers the suggested combos leave out, kept in config.json
 * (`comboSuggestionExcludedProviders`, `GET|PUT /api/combo-suggestions`) so the choice follows
 * the operator across browsers.
 */
import { useEffect, useRef, useState } from "react";
import { isUnreadableConflict } from "../../combo-save-reconcile";
import type { ComboItem } from "../../combo-workspace-data";
import type { ComboWriteGuard, ComboWriteSender } from "../../combo-write-marker";

interface SuggestionPolicy {
  excludedProviders: string[];
  meteredComboIds: string[];
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function parse(body: unknown): SuggestionPolicy | null {
  if (!body || typeof body !== "object" || !("excludedProviders" in body) || !("meteredComboIds" in body)) return null;
  const { excludedProviders, meteredComboIds } = body;
  return isStringList(excludedProviders) && isStringList(meteredComboIds) ? { excludedProviders, meteredComboIds } : null;
}

export function useSuggestionExclusions(
  apiBase: string,
  guardWrite: ComboWriteGuard,
  sendWrite: ComboWriteSender,
  combos?: readonly ComboItem[],
  onUnknownOutcome?: () => void,
) {
  const retry = () => setAttempt((value) => value + 1);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ base: string; attempt: number; combos?: readonly ComboItem[]; policy: SuggestionPolicy | null }>();
  const cached = loaded?.base === apiBase ? loaded : undefined;
  const current = cached?.attempt === attempt && cached.combos === combos ? cached : undefined;
  // Only the latest policy read can publish.
  const generation = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const started = ++generation.current;
    void fetch(`${apiBase}/api/combo-suggestions`, { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => {
        const list = parse(body);
        if (controller.signal.aborted || generation.current !== started) return;
        setLoaded({ base: apiBase, attempt, combos, policy: list });
      })
      .catch(() => {
        if (!controller.signal.aborted && generation.current === started) {
          setLoaded({ base: apiBase, attempt, combos, policy: null });
        }
      });
    return () => controller.abort();
  }, [apiBase, attempt, combos]);

  const put = async (signal: AbortSignal, provider: string, excluded: boolean) => {
    if (saving || !current?.policy) return false;
    setSaving(true);
    try {
      const response = await sendWrite("/api/combo-suggestions", {
        method: "PUT",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, excluded }),
      });
      const responseStatus = response.status;
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as unknown;
        const knownClientError = responseStatus >= 400 && responseStatus < 500 && !isUnreadableConflict(responseStatus, payload)
          && !(payload && typeof payload === "object" && (payload as Record<string, unknown>).published === true);
        if (!knownClientError) onUnknownOutcome?.();
        return false;
      }
      const payload = await response.json().catch(() => null) as unknown;
      const succeeded = payload && typeof payload === "object" && !Array.isArray(payload)
        && Array.isArray((payload as { excludedProviders?: unknown }).excludedProviders)
        && Array.isArray((payload as { meteredComboIds?: unknown }).meteredComboIds)
        && (payload as { excludedProviders: unknown[] }).excludedProviders.every(entry => typeof entry === "string")
        && (payload as { meteredComboIds: unknown[] }).meteredComboIds.every(entry => typeof entry === "string")
        && (payload as { excludedProviders: string[] }).excludedProviders.includes(provider) === excluded;
      if (succeeded) return true;
      onUnknownOutcome?.();
      return false;
    } catch {
      onUnknownOutcome?.();
      return false;
    } finally {
      retry();
      setSaving(false);
    }
  };

  const save = async (provider: string, excluded: boolean) =>
    (await guardWrite(signal => put(signal, provider, excluded)))?.value ?? false;

  return {
    excluded: cached?.policy?.excludedProviders ?? [],
    meteredComboIds: cached?.policy?.meteredComboIds ?? [],
    available: cached?.policy != null,
    ready: !saving && current?.policy != null,
    failed: !saving && current?.policy === null,
    retry,
    save,
  };
}
