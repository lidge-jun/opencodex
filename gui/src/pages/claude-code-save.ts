import { confirmSidecarOverride, serializeSidecarOverride } from "./claude-code-sidecar";
import type { ClaudeCodeState, MapRow } from "./claude-code-types";
import { newClientId } from "./claude-code-types";

const EDITABLE_KEYS = [
  "authMode",
  "systemEnv",
  "fastMode",
  "autoContext",
  "autoCompactWindow",
  "contextAccounting",
  "injectAgents",
  "smallFastModel",
  "classifierModel",
  "classifierStage1",
  "classifierEffort",
  "classifierStage1Effort",
  "tierModels",
  "webSearchSidecar",
  "visionSidecar",
] as const satisfies readonly (keyof ClaudeCodeState)[];

export type ClaudeCodeEditable = { state: ClaudeCodeState; rows: MapRow[] };

/** Trimmed, non-empty rows; the last duplicate wins, as the server would apply it. Sorted keys. */
export function normalizedModelMap(rows: readonly MapRow[]): Record<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    const from = row.from.trim();
    const to = row.to.trim();
    if (from && to) map.set(from, to);
  }
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export function claudeCodeSaveBody(state: ClaudeCodeState, rows: readonly MapRow[]) {
  return {
    authMode: state.authMode,
    systemEnv: state.systemEnv,
    fastMode: state.fastMode,
    autoContext: state.autoContext,
    autoCompactWindow: state.autoCompactWindow,
    contextAccounting: state.contextAccounting,
    injectAgents: state.injectAgents,
    smallFastModel: state.smallFastModel,
    classifierModel: state.classifierModel ?? "",
    classifierStage1: state.classifierStage1 ?? "",
    classifierEffort: state.classifierEffort ?? null,
    classifierStage1Effort: state.classifierStage1Effort ?? null,
    tierModels: state.tierModels ?? null,
    modelMap: normalizedModelMap(rows),
    webSearchSidecar: serializeSidecarOverride(state.webSearchSidecar),
    visionSidecar: serializeSidecarOverride(state.visionSidecar),
  };
}

function claudeCodeDraftKey(draft: ClaudeCodeEditable): string {
  return JSON.stringify([claudeCodeSaveBody(draft.state, draft.rows), draft.rows.map(row => [row.from, row.to])]);
}

/** Whether the draft differs from what the server last confirmed. */
export function isClaudeCodeDraftDirty(draft: ClaudeCodeEditable, baseline: ClaudeCodeEditable): boolean {
  return claudeCodeDraftKey(draft) !== claudeCodeDraftKey(baseline);
}

function pickEditable(state: ClaudeCodeState): Partial<ClaudeCodeState> {
  return Object.fromEntries(EDITABLE_KEYS.map(key => [key, state[key]])) as Partial<ClaudeCodeState>;
}

/** A fresh server read with the user's unsaved editable fields laid back on top. */
export function mergeServerRead(draft: ClaudeCodeState, next: ClaudeCodeState): ClaudeCodeState {
  return { ...next, ...pickEditable(draft) };
}

/** The draft with every editable field restored from the baseline; live fields stay. */
export function revertEditable(draft: ClaudeCodeState, baseline: ClaudeCodeState): ClaudeCodeState {
  return { ...draft, ...pickEditable(baseline) };
}

export type ClaudeCodeEditState = {
  draft: ClaudeCodeEditable;
  baseline: ClaudeCodeEditable;
  adoptNextRead: boolean;
  savePending?: boolean;
};

/** Fold a successful read into the edit state. */
export function applyServerRead(current: ClaudeCodeEditState | null, next: ClaudeCodeEditable): ClaudeCodeEditState {
  if (!current || current.adoptNextRead || (!current.savePending && !isClaudeCodeDraftDirty(current.draft, current.baseline))) {
    return { draft: next, baseline: next, adoptNextRead: false, savePending: current?.savePending };
  }
  return {
    draft: { state: mergeServerRead(current.draft.state, next.state), rows: current.draft.rows },
    baseline: next,
    adoptNextRead: false,
    savePending: current.savePending,
  };
}

export function savedCopy(serverState: ClaudeCodeState, submitted: ClaudeCodeEditable): ClaudeCodeEditable {
  return {
    state: { ...serverState, ...pickEditable(submitted.state),
      visionSidecar: confirmSidecarOverride(submitted.state.visionSidecar),
      webSearchSidecar: confirmSidecarOverride(submitted.state.webSearchSidecar),
    },
    rows: Object.entries(normalizedModelMap(submitted.rows)).map(([from, to]) => ({ id: newClientId(), from, to })),
  };
}

export function acknowledgeSave(current: ClaudeCodeEditState | null, submitted: ClaudeCodeEditable): ClaudeCodeEditState | null {
  if (!current) return current;
  // The saved copy is the baseline even if the refresh that would show it fails.
  const baseline = savedCopy(current.baseline.state, submitted);
  const rows = baseline.rows;
  const unchanged = claudeCodeDraftKey(current.draft) === claudeCodeDraftKey(submitted);
  if (unchanged) {
    // Untouched since submission: show what was stored.
    return { draft: { state: { ...current.draft.state,
      visionSidecar: baseline.state.visionSidecar, webSearchSidecar: baseline.state.webSearchSidecar,
    }, rows }, baseline, adoptNextRead: true };
  }
  let draft = current.draft;
  for (const key of ["visionSidecar", "webSearchSidecar"] as const) {
    const stored = JSON.stringify(serializeSidecarOverride(submitted.state[key]));
    if (JSON.stringify(serializeSidecarOverride(draft.state[key])) !== stored) continue;
    const confirmed = confirmSidecarOverride(draft.state[key]);
    if (confirmed !== draft.state[key]) draft = { ...draft, state: { ...draft.state, [key]: confirmed } };
  }
  return { draft, baseline, adoptNextRead: false };
}
