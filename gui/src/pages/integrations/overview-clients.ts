import { canDisconnectClient, cursorClientState, fileClientState, nativeClientState } from "../../../../src/integrations/client-contract";
import type { TKey } from "../../i18n/translation-context";
import type { VisualIntegrationState } from "./IntegrationStateBadge";
import {
  FILE_INTEGRATION_CLIENTS,
  type FileIntegrationClientId,
  type IntegrationJournalRow,
  type IntegrationStatus,
} from "./integration-api";
import type { NativeIntegrationClientId, NativeStatus } from "./native-api";
import type { CursorIntegrationStatus } from "./cursor-api";

export type OverviewClientId =
  | "codex"
  | "claude"
  | "claudeDesktop"
  | "grok"
  | "cursor"
  | FileIntegrationClientId;

/** How far the `/api/keys` read has got, since the count alone cannot say. */
export type ApiKeyReadPhase = "checking" | "unavailable" | "settled";

// The credential row, deliberately NOT an `OverviewRow`.
export interface ApiKeysOverviewRow {
  hash: "integrations/keys";
  labelKey: TKey;
  state: "checking" | "unavailable" | "none-issued" | "issued";
  detailKey: TKey | null;
  detailVars: Record<string, string> | null;
}

interface OverviewRows {
  keysRow: ApiKeysOverviewRow;
  rows: OverviewRow[];
}

export interface OverviewRow {
  id: OverviewClientId;
  /** Tab this card opens. Claude Desktop opens Claude's nested route. */
  hash: string;
  labelKey: TKey;
  state: VisualIntegrationState;
  /** Detected on this machine — drives the "detected" summary count. */
  installed: boolean;
  /** Drives the "applied" summary count. */
  applied: boolean;
  /** Desired switch position; separate from observed application. */
  toggleOn?: boolean;
  detail: string | null;
  detailKey: TKey | null;
  detailVars: Record<string, string> | null;
  toggle: OverviewClientId | NativeIntegrationClientId | null;
  /** A read-time refusal that disables the switch before a doomed mutation. */
  toggleBlocked: NativeStatus["disableBlocked"];
  settlesOnToggle?: true;
  /** Why a client is recovering. It replaces the detail line. Render it with recoveryText. */
  recovery?: NativeStatus["recovery"];
  recoveryReason?: string;
  /** Live native path used by the consequence dialog and localized refusals. */
  togglePath: string | null;
  /** Set only for a file client whose live status is still needed by the card. */
  status: IntegrationStatus | null;
}

/** Minimal reads. Each route returns far more than the overview needs. */
interface CodexRoutingPayload {
  routingInjected?: boolean;
  status?: string;
  recommendedCommand?: string | null;
}
interface ClaudeCodePayload {
  enabled?: boolean;
  authMode?: string;
}
interface ClaudeDesktopPayload {
  desiredEnabled?: boolean;
  installed?: boolean;
  observedKind?: string;
  applied?: boolean;
  stale?: boolean;
  drift?: boolean;
  driftReason?: string | null;
  activeProfile?: boolean | null;
  appliedAt?: string | null;
}
interface GrokPayload {
  present?: boolean;
  models?: unknown[];
}

export interface OverviewSources {
  /** File-client rows; an empty array means the list has not settled. */
  clients: readonly IntegrationStatus[];
  clientsSettled: boolean;
  codex: CodexRoutingPayload | null;
  keyCount: number | null;
  keyPhase: ApiKeyReadPhase;
  claude: ClaudeCodePayload | null;
  claudeDesktop: ClaudeDesktopPayload | null;
  grok: GrokPayload | null;
  cursor: CursorIntegrationStatus | null;
  native: NativeStatus[] | null;
  nativeSettled: boolean;
}

export const FILE_LABEL_KEY: Record<FileIntegrationClientId, TKey> = {
  opencode: "integrations.tab.opencode",
  pi: "integrations.tab.pi",
  "gentle-shell": "integrations.tab.gentleShell",
  omp: "integrations.tab.omp",
  hermes: "integrations.tab.hermes",
  openclaw: "integrations.tab.openclaw",
  kimi: "integrations.tab.kimi",
  gajae: "integrations.tab.gajae",
  dsh: "integrations.tab.dsh",
  "dsh-tui": "integrations.tab.dshTui",
  mcode: "integrations.tab.mcode",
  zcode: "integrations.tab.zcode",
  commandcode: "integrations.tab.commandcode",
  prime: "integrations.tab.prime",
  aside: "integrations.tab.aside",
  raycast: "integrations.tab.raycast",
  omo: "integrations.tab.omo",
  cline: "integrations.tab.cline",
  kilo: "integrations.tab.kilo",
  droid: "integrations.tab.droid",
  qoder: "integrations.tab.qoder",
  "qoder-cn": "integrations.tab.qoderCn",
  "workbuddy": "integrations.tab.workbuddy",
  "workbuddy-ai": "integrations.tab.workbuddyAi",
  t3code: "integrations.tab.t3code",
  "github-copilot-app": "integrations.tab.githubCopilotApp",
  "github-copilot": "integrations.tab.githubCopilot",
  "gemini-cli": "integrations.tab.geminiCli",
};

/** A file client's block is in the file for both `current` and `stale`. */
export const JOURNAL_KIND_KEY: Record<IntegrationJournalRow["kind"], TKey> = {
  apply: "integrations.kind.apply",
  disable: "integrations.kind.disable",
  refresh: "integrations.kind.refresh",
  restore: "integrations.kind.restore",
  overwrite: "integrations.kind.overwrite",
};

function isAppliedState(state: VisualIntegrationState): boolean {
  return state === "on" || state === "modified";
}

function codexRow(
  payload: CodexRoutingPayload | null,
  native: NativeStatus | undefined,
  nativeSettled: boolean,
): OverviewRow {
  const base = {
    id: "codex" as const,
    hash: "integrations/codex",
    labelKey: "integrations.tab.codex" as TKey,
    toggle: "codex" as const,
    settlesOnToggle: true as const,
    recovery: native?.recovery,
    recoveryReason: native?.recoveryReason,
    toggleBlocked: native?.disableBlocked ?? null,
    togglePath: native?.configPath ?? null,
    status: null,
    detail: null,
    detailVars: null,
  };

  if (!nativeSettled) {
    return { ...base, state: "unknown", installed: false, applied: false, detailKey: null };
  }
  if (!native) {
    return { ...base, toggle: null, state: "unknown", installed: false, applied: false, detailKey: null };
  }

  const toggleOn = native.desiredEnabled;
  const nativeState = nativeClientState(native);
  const applied = payload?.routingInjected === true && isAppliedState(nativeState);
  if (!payload) {
    return { ...base, state: nativeState, installed: native.installed, applied, toggleOn, detailKey: null };
  }

  if (payload.routingInjected !== true) {
    return {
      ...base,
      state: nativeState,
      installed: native.installed,
      applied,
      toggleOn,
      // The command that would fix it beats a restatement of the badge.
      detail: payload.recommendedCommand ?? null,
      detailKey: payload.recommendedCommand ? null : "integrations.detail.codexAbsent",
    };
  }
  return {
    ...base,
    state: nativeState,
    installed: native.installed,
    applied,
    toggleOn,
    detailKey: "integrations.detail.codexRouted",
  };
}

/** API keys are issued or not; there is no config file to drift. */
function keysRow(phase: ApiKeyReadPhase, count: number | null): ApiKeysOverviewRow {
  const base = {
    hash: "integrations/keys" as const,
    labelKey: "integrations.tab.keys" as TKey,
  };
  // Every branch names a detail key. The detail line is the ONLY state
  // expression — there is no badge — so a null one would render a row with no
  // state at all.
  if (phase === "checking") {
    return { ...base, state: "checking", detailKey: "integrations.detail.keyChecking", detailVars: null };
  }
  // `count === null` is defensive: a failed read is already `unavailable`, and
  // claiming "no keys issued" because a request failed is a statement about the
  // account of the user that we cannot support.
  if (phase === "unavailable" || count === null) {
    return { ...base, state: "unavailable", detailKey: "integrations.detail.keyUnavailable", detailVars: null };
  }
  return {
    ...base,
    state: count > 0 ? "issued" : "none-issued",
    detailKey: count > 0 ? "integrations.detail.keyCount" : "integrations.detail.keyNone",
    detailVars: count > 0 ? { count: String(count) } : null,
  };
}

/** `enabled` is the connection switch that used to live in the sidebar. */
function claudeDetailKey(payload: ClaudeCodePayload | null): TKey | null {
  if (!payload) return null;
  if (payload.enabled !== true) return "integrations.detail.claudeOff";
  return payload.authMode === "subscription"
    ? "claude.authModeSubscription"
    : payload.authMode === "proxy"
      ? "claude.authModeProxy"
      : payload.authMode === "auto"
        ? "claude.authModeAuto"
        : null;
}

function claudeRow(
  payload: ClaudeCodePayload | null,
  native: NativeStatus | undefined,
  nativeSettled: boolean,
): OverviewRow {
  const base = {
    id: "claude" as const,
    hash: "claude/code",
    labelKey: "integrations.tab.claude" as TKey,
    toggle: "claude" as const,
    settlesOnToggle: true as const,
    recovery: native?.recovery,
    recoveryReason: native?.recoveryReason,
    toggleBlocked: native?.disableBlocked ?? null,
    togglePath: native?.configPath ?? null,
    status: null,
    detail: null,
    detailVars: null,
  };
  const detailKey = claudeDetailKey(payload);
  if (!nativeSettled) {
    return { ...base, state: "unknown", installed: false, applied: false, detailKey };
  }
  if (!native) {
    return { ...base, toggle: null, state: "unknown", installed: false, applied: false, detailKey };
  }
  const state = nativeClientState(native);
  return {
    ...base,
    state,
    installed: native.installed,
    applied: isAppliedState(state),
    toggleOn: native.desiredEnabled,
    detailKey,
  };
}

function claudeDesktopRow(
  payload: ClaudeDesktopPayload | null,
  native: NativeStatus | undefined,
  nativeSettled: boolean,
): OverviewRow {
  const base = {
    id: "claudeDesktop" as const,
    hash: "claude/desktop",
    // "Desktop" alone is ambiguous next to ten other client names.
    labelKey: "claudeDesktop.title" as TKey,
    toggle: "claude-desktop" as const,
    toggleBlocked: native?.disableBlocked ?? null,
    togglePath: native?.configPath ?? null,
    status: null,
    detail: null,
    detailVars: null,
  };
  if (!payload || !nativeSettled || !native || typeof payload.desiredEnabled !== "boolean") {
    return { ...base, toggle: null, state: "unknown", installed: false, applied: false, detailKey: null };
  }
  const toggleOn = payload.desiredEnabled;
  const nativeState = nativeClientState(native);
  const applied = isAppliedState(nativeState);
  const detailDrifted = payload.stale === true || payload.activeProfile === false;
  // Desired OFF keeps the switch off, but a still-selected gateway is not
  // "absent": Desktop is still routing through OpenCodex until cleanup lands.
  if (!toggleOn) {
    const gatewayStillSelected = payload.applied === true
      || payload.driftReason === "desired_off_gateway_selected";
    if (gatewayStillSelected) {
      return {
        ...base,
        state: nativeState === "on" && detailDrifted ? "modified" : nativeState,
        installed: native.installed,
        applied,
        toggleOn: false,
        detailKey: "integrations.detail.desktopDesiredOffCleanupPending",
      };
    }
    return {
      ...base,
      state: nativeState === "on" && detailDrifted ? "modified" : nativeState,
      installed: native.installed,
      applied,
      toggleOn: false,
      detailKey: "integrations.detail.desktopDesiredOff",
    };
  }
  if (payload.applied !== true) {
    return {
      ...base,
      state: nativeState === "on" && detailDrifted ? "modified" : nativeState,
      installed: native.installed,
      applied,
      toggleOn,
      detailKey: "integrations.detail.desktopDesiredOnNotApplied",
    };
  }
  const drifted = payload.stale === true || payload.activeProfile === false;
  return {
    ...base,
    state: nativeState === "on" && detailDrifted ? "modified" : nativeState,
    installed: native.installed,
    applied,
    toggleOn,
    // Separate sentences: a drifted file and a profile Desktop is not serving
    // are different problems with different fixes.
    detailKey: payload.activeProfile === false
      ? "integrations.detail.desktopNotServed"
      : drifted
        ? "integrations.detail.desktopStale"
        : "integrations.detail.desktopCurrent",
  };
}

function grokDetail(payload: GrokPayload | null): Pick<OverviewRow, "detailKey" | "detailVars"> {
  if (!payload) return { detailKey: null, detailVars: null };
  const present = payload.present === true;
  return {
    detailKey: present ? "integrations.detail.grokModels" : "integrations.detail.grokAbsent",
    detailVars: present ? { count: String(payload.models?.length ?? 0) } : null,
  };
}

function grokRow(
  payload: GrokPayload | null,
  native: NativeStatus | undefined,
  nativeSettled: boolean,
): OverviewRow {
  const base = {
    id: "grok" as const,
    hash: "integrations/grok",
    labelKey: "integrations.tab.grok" as TKey,
    toggle: "grok" as const,
    toggleBlocked: native?.disableBlocked ?? null,
    togglePath: native?.configPath ?? null,
    status: null,
    detail: null,
  };
  const detail = grokDetail(payload);
  if (!nativeSettled) {
    return { ...base, state: "unknown", installed: false, applied: false, ...detail };
  }
  if (!native) {
    return { ...base, toggle: null, state: "unknown", installed: false, applied: false, ...detail };
  }
  const state = nativeClientState(native);
  // "Modified" is a block that stayed after Grok was turned off. It counts as applied, so the switch removes it.
  return { ...base, state, installed: native.installed, applied: isAppliedState(state), ...detail };
}

function cursorRow(payload: CursorIntegrationStatus | null): OverviewRow {
  const base = {
    id: "cursor" as const,
    hash: "integrations/cursor",
    labelKey: "integrations.tab.cursor" as TKey,
    toggle: null,
    toggleBlocked: null,
    togglePath: null,
    status: null,
    detail: null,
    detailVars: null,
  };
  if (!payload) return { ...base, state: "unknown", installed: false, applied: false, detailKey: null };
  const state = cursorClientState(payload);
  if (!payload.privateInference.installed) {
    return { ...base, state, installed: false, applied: false, detailKey: "integrations.detail.cursorAbsent" };
  }
  return {
    ...base,
    state,
    installed: true,
    applied: state === "on" || state === "modified",
    detailKey: state === "on" ? "integrations.detail.cursorSeen" : "integrations.detail.cursorNeverSeen",
  };
}

function fileRow(status: IntegrationStatus): OverviewRow {
  const state = fileClientState(status);
  return {
    id: status.clientId,
    hash: `integrations/${status.clientId}`,
    labelKey: FILE_LABEL_KEY[status.clientId],
    // The badge collapses an uninstalled client to "not installed" regardless
    // of its file state; do the same here so the grid and the count agree.
    state,
    installed: status.installed,
    applied: status.installed && (isAppliedState(state) || canDisconnectClient(status)),
    detail: status.configPath,
    detailKey: null,
    detailVars: null,
    toggle: status.clientId,
    toggleBlocked: null,
    togglePath: status.configPath,
    status,
  };
}

export function buildOverviewRows(sources: OverviewSources): OverviewRows {
  const nativeCodex = sources.native?.find(status => status.clientId === "codex");
  const nativeClaude = sources.native?.find(status => status.clientId === "claude");
  const nativeGrok = sources.native?.find(status => status.clientId === "grok");
  // One lookup table, not a find per client (react-doctor js-index-maps).
  const statusByClient = new Map(sources.clients.map(status => [status.clientId, status]));
  const rows: OverviewRow[] = [
    codexRow(sources.codex, nativeCodex, sources.nativeSettled),
    claudeRow(sources.claude, nativeClaude, sources.nativeSettled),
    claudeDesktopRow(
      sources.claudeDesktop,
      sources.native?.find(client => client.clientId === "claude-desktop"),
      sources.nativeSettled,
    ),
    grokRow(sources.grok, nativeGrok, sources.nativeSettled),
    cursorRow(sources.cursor),
  ];
  for (const clientId of FILE_INTEGRATION_CLIENTS) {
    const status = statusByClient.get(clientId);
    if (status) {
      rows.push(fileRow(status));
      continue;
    }
    // A file client missing from a SETTLED list is a server-side omission and
    // is dropped, as before. Before the list settles every one of them is
    // unknown rather than silently absent.
    if (!sources.clientsSettled) {
      rows.push({
        id: clientId,
        hash: `integrations/${clientId}`,
        labelKey: FILE_LABEL_KEY[clientId],
        state: "unknown",
        installed: false,
        applied: false,
        detail: null,
        detailKey: null,
        detailVars: null,
        toggle: null,
        toggleBlocked: null,
        togglePath: null,
        status: null,
      });
    }
  }
  return { keysRow: keysRow(sources.keyPhase, sources.keyCount), rows };
}

interface OverviewCounts {
  detected: number;
  applied: number;
  stale: number;
  unknown: number;
}

export function countOverviewRows(rows: readonly OverviewRow[]): OverviewCounts {
  return {
    detected: rows.filter(row => row.installed).length,
    applied: rows.filter(row => row.applied).length,
    stale: rows.filter(row => row.state === "modified").length,
    unknown: rows.filter(row => row.state === "unknown").length,
  };
}
