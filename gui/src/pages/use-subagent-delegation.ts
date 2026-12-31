import { useCallback, useEffect, useState } from "react";
import { requireJson } from "./dashboard-settings";
import { normalizeInjectionSelection } from "./dashboard-core-poll";
import type { SubagentSurfaceMode } from "../subagent-surface";

export type DelegationModelOption = { provider: string; model: string; namespaced: string };

export type DelegationPatch = {
  multiAgentGuidanceEnabled?: boolean;
  syncCodexSubagentDefaults?: boolean;
  subagentAnyModel?: boolean;
  model?: string | null;
  effort?: string | null;
};

/** Ultra mode (Proactive delegation for every model/effort) via /api/v2. */
type UltraModeHintRecommendation = {
  text: string;
  revision: string;
};

export type UltraModeState = {
  loaded?: boolean;
  keepNativeChatGptOnV1?: boolean;
  enabled: boolean;
  hintText: string | null;
  recommendation: UltraModeHintRecommendation | null;
  multiAgentV2Enabled: boolean;
  /** The raw multi-agent mode; Subagents renders the surface switch from it. */
  multiAgentMode: SubagentSurfaceMode;
  /** True only on runtimes new enough to accept 'v2-plaintext'. */
  supportsPlaintextV2Mode?: boolean;
  plaintextAgentMessagesEnabled?: boolean;
};

export type UltraModePatch = {
  multiAgentModeHintText?: string | null;
  /** The surface switch. Models owns the catalog-side copy; this is the delegation-side one. */
  multiAgentMode?: SubagentSurfaceMode;
  /** Answers the one-time surface advisory in the same request as a mode change. */
  multiAgentSurfaceAdvisoryAcknowledged?: true;
  plaintextAgentMessagesAcknowledged?: true;
};

type DelegationResponse = {
  multiAgentGuidanceEnabled?: boolean;
  syncCodexSubagentDefaults?: boolean;
  subagentAnyModel?: boolean;
  model?: string | null;
  effort?: string | null;
  efforts?: string[];
  available?: DelegationModelOption[];
};

export function useSubagentDelegation(apiBase: string) {
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [efforts, setEfforts] = useState<string[]>([]);
  const [available, setAvailable] = useState<DelegationModelOption[]>([]);
  const [guidanceEnabled, setGuidanceEnabled] = useState(true);
  const [syncCodexDefaults, setSyncCodexDefaults] = useState(false);
  /** Undefined until read, and on a proxy too old to know the setting. */
  const [anyModel, setAnyModel] = useState<boolean | undefined>(undefined);

  const apply = useCallback((data: DelegationResponse) => {
    const normalized = normalizeInjectionSelection(data);
    setGuidanceEnabled(normalized.multiAgentGuidanceEnabled);
    setSyncCodexDefaults(normalized.syncCodexSubagentDefaults);
    setAnyModel(data.subagentAnyModel);
    setModel(normalized.injectionModel);
    setEffort(normalized.injectionEffort);
    if (Array.isArray(data.efforts)) setEfforts(data.efforts);
    if (Array.isArray(data.available)) setAvailable(data.available);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`${apiBase}/api/injection-model`);
        const data = await requireJson<DelegationResponse>(res);
        if (cancelled) return;
        apply(data);
      } catch { /* keep defaults; the panel still renders and can be retried by saving */ }
      finally { if (!cancelled) setLoaded(true); }
    })();
    return () => { cancelled = true; };
  }, [apiBase, apply]);

  const save = useCallback(async (patch: DelegationPatch) => {
    if (saving) return;
    setSaving(true);
    try {
      const res = await fetch(`${apiBase}/api/injection-model`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error("injection save failed");
      // Re-read rather than trusting the patch: the server clamps effort to what the chosen
      // model actually supports, so the echo can differ from what was sent.
      const getRes = await fetch(`${apiBase}/api/injection-model`);
      apply(await requireJson<DelegationResponse>(getRes));
    } catch { /* keep the last committed UI state */ }
    finally { setSaving(false); }
  }, [apiBase, apply, saving]);

  return {
    loaded, saving, model, effort, efforts, available,
    guidanceEnabled, syncCodexDefaults, anyModel, save,
  };
}
