import { useCallback, useEffect, useRef, useState } from "react";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { readJsonOrThrow } from "../fetch-json";
import type { TKey } from "../i18n/translation-context";
import type { ModelRow } from "../pages/model-options";
import type { NoticeTone } from "../ui";
import { LIMIT_KEYS, limitChanges, parsePersistentView, withListedEfforts, type LimitChanges, type LimitDrafts, type PersistentView } from "./model-persistent-state";
import { isRecord } from "./model-price-cost";

const REQUEST_TIMEOUT_MS = 60_000;

type Phase = "loading" | "loadFailed" | "ready" | "saving" | "unknown";
interface Feedback { tone: NoticeTone; key: TKey; level?: string }

const FAILED_READ: Feedback = { tone: "err", key: "models.persistent.loadFailed" };
const OWNED_ELSEWHERE: Feedback = { tone: "warn", key: "models.persistent.ownedElsewhere" };

/** A 4xx is answered before anything is written, so nothing changed. */
async function refusalOf(response: Response): Promise<Feedback> {
  const answer: unknown = await response.json().catch(() => null);
  switch (isRecord(answer) ? answer.code : undefined) {
    case "runtime_role_client":
    case "link_child_read_only":
      return OWNED_ELSEWHERE;
    case "changed":
    case "unavailable":
      return { tone: "warn", key: "models.persistent.changed" };
    case "config_not_loaded":
      return { tone: "warn", key: "models.persistent.notLoaded" };
    default:
      return { tone: "warn", key: "models.settingsRejected" };
  }
}

export interface PersistentSettingOptions {
  row: ModelRow;
  apiBase: string;
  disabled: boolean;
  onRefresh: (signal: AbortSignal) => Promise<boolean>;
  onSavingChange: (saving: boolean) => void;
  /** Limits were typed for a mode that is on, and are not saved yet. */
  onUnsavedChange: (unsaved: boolean) => void;
}

export function usePersistentSetting({ row, apiBase, disabled, onRefresh, onSavingChange, onUnsavedChange }: PersistentSettingOptions) {
  const requestRef = useRef<BoundedFetch | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [answer, setAnswer] = useState<PersistentView | null>(null);
  const [choice, setChoice] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<LimitDrafts>({});
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const endpoint = `${apiBase}/api/provider-persistent`;
  const { provider, id: model } = row;
  // Judged against the row on screen, so a reloaded list counts at once.
  const view = answer && withListedEfforts(answer, row.reasoningEfforts);
  const typed = view && limitChanges(view, drafts);
  const unsaved = !!view?.enabled && !!typed && (typed.invalid.length > 0 || Object.keys(typed.changes).length > 0);
  useEffect(() => {
    onUnsavedChange(unsaved);
    return () => onUnsavedChange(false);
  }, [onUnsavedChange, unsaved]);

  /** With `refresh` the list is read first. If that fails, no choice is offered from the old one. */
  const read = useCallback((after: Feedback | null, refresh?: PersistentSettingOptions["onRefresh"]) => {
    const bounded = createBoundedFetch(REQUEST_TIMEOUT_MS);
    requestRef.current = bounded;
    void (async () => {
      if (refresh && !await refresh(bounded.signal)) throw new Error("model list refresh failed");
      const response = await fetch(`${endpoint}?${new URLSearchParams({ provider, model })}`, { signal: bounded.signal, cache: "no-store" });
      if (response.status === 403 && await refusalOf(response.clone()) === OWNED_ELSEWHERE) return null;
      return parsePersistentView(await readJsonOrThrow<unknown>(response), provider, model);
    })()
      .then(next => {
        bounded.signal.throwIfAborted();
        if (requestRef.current !== bounded) return;
        setAnswer(next);
        setChoice(null);
        setDrafts({});
        setFeedback(next ? after : OWNED_ELSEWHERE);
        setPhase("ready");
      })
      .catch(() => {
        if (requestRef.current !== bounded) return;
        setAnswer(null);
        setFeedback(FAILED_READ);
        setPhase("loadFailed");
      })
      .finally(() => {
        bounded.clear();
        if (requestRef.current === bounded) requestRef.current = null;
      });
  }, [endpoint, model, provider]);

  useEffect(() => {
    read(null);
    return () => {
      requestRef.current?.controller.abort();
      requestRef.current?.clear();
      requestRef.current = null;
    };
  }, [read]);

  /** "Saved" would be wrong beside a number that is not. */
  const editLimits = (next: LimitDrafts) => {
    setDrafts(next);
    setFeedback(current => current?.tone === "ok" ? null : current);
  };

  const reload = () => {
    if (requestRef.current) return;
    setPhase("loading");
    setFeedback(null);
    read(null, onRefresh);
  };

  const write = async (enabled: boolean, effort: string, limits?: LimitChanges) => {
    if (disabled || !view || phase !== "ready" || requestRef.current) return;
    const bounded = createBoundedFetch(REQUEST_TIMEOUT_MS);
    requestRef.current = bounded;
    setPhase("saving");
    setFeedback(null);
    onSavingChange(true);
    let refusal: Feedback | null = null;
    let saved = false;
    try {
      const response = await fetch(endpoint, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider, model, enabled, ...(enabled ? { effort } : {}), ...(limits ? { limits } : {}), revision: view.revision }),
        signal: bounded.signal,
      });
      if (response.status >= 400 && response.status < 500) {
        refusal = await refusalOf(response);
        throw new Error("provider persistent refused");
      }
      const result = await readJsonOrThrow<unknown>(response);
      const next = parsePersistentView(result, provider, model);
      if (!isRecord(result) || result.ok !== true || next.enabled !== enabled || (enabled && next.effort !== effort)
        || limits && LIMIT_KEYS.some(key => limits[key] !== undefined && next.limits[key].value !== (limits[key] ?? next.limits[key].default))) {
        throw new Error("invalid provider-persistent receipt");
      }
      if (requestRef.current !== bounded) return;
      saved = true;
      setAnswer(next);
      setChoice(null);
      if (limits || !enabled) setDrafts({});
      const codexStale = result.catalogRefreshPending === true;
      if (!await onRefresh(bounded.signal)) throw new Error("model list refresh failed");
      if (requestRef.current !== bounded) return;
      setFeedback(codexStale ? { tone: "warn", key: "models.settingsSavedCodexStale" }
        : enabled && view.enabled && limits ? { tone: "ok", key: "models.persistent.limitsSaved" }
        : enabled ? { tone: "ok", key: "models.persistent.savedOn", level: effort } : { tone: "ok", key: "models.persistent.savedOff" });
      setPhase("ready");
    } catch {
      if (requestRef.current !== bounded) return;
      if (refusal) {
        // Nothing is confirmed twice from an old view.
        read(refusal, onRefresh);
        return;
      }
      setFeedback(saved ? { tone: "warn", key: "models.settingsRefreshFailed" } : { tone: "err", key: "models.persistent.outcomeUnknown" });
      setPhase(saved ? "ready" : "unknown");
    } finally {
      bounded.clear();
      if (requestRef.current === bounded) requestRef.current = null;
      onSavingChange(false);
    }
  };

  const reloadable = phase === "loadFailed" || phase === "unknown" || phase === "ready" && feedback?.key === "models.settingsRefreshFailed";
  return { phase, view, choice, setChoice, drafts, editLimits, typed, feedback, reloadable, reload, write };
}
