/** Connectors that point a Google client at OpenCodex's gateway (Antigravity app, agy CLI). */
import type { GatewayClientId, GatewaySafetyState } from "../client-contract";

export type { GatewayClientId } from "../client-contract";

export interface GatewayClientContext {
  home: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** OpenCodex config dir; stash files live in `<stateDir>/gateway-clients/`. */
  stateDir: string;
  /** Override for tests; defaults to the platform's admin_settings.json location. */
  adminSettingsPath?: string;
  /** Isolated lifecycle lock for tests. Production uses the effective user lock. */
  lifecycleLockPath?: string;
}

export interface GatewayTarget {
  url: string;
  apiKey: string;
  defaultModel?: string;
}

/**
 * Every note a connector can attach, keyed by a stable code. The CLI prints `text`; the dashboard
 * translates `code`, so the English here is the source for both and no caller parses it.
 */
export const GATEWAY_NOTE_TEXT = {
  "restart-app": "Restart Antigravity to apply a change.",
  "no-google-sign-in": "In gateway mode the app does not use the Google sign-in.",
  "agy-follows-app": "agy follows this file unless it is connected on its own.",
  "settings-not-json": "The Antigravity settings file must contain strict JSON. Remove comments, trailing commas or syntax errors, then connect again.",
  "settings-not-utf8": "The Antigravity settings file is not UTF-8 text, and changing it would damage the characters in it. Save it as UTF-8, then try again.",
  "settings-not-object": "The Antigravity settings file must contain a JSON object.",
  "no-restore-record": "No restore record exists (connected outside OpenCodex), so disconnect cannot restore your previous settings.",
  "new-terminal": "Open a new terminal to pick up the agy function.",
  "agy-version": "Gateway support needs agy 1.2.15 or newer.",
  "windows-unverified": "Google documents the agy gateway for macOS and Linux. The Windows build also reads the AGY_LLM_GATEWAY_* settings, but this path has not been verified end to end on Windows.",
  "agy-env-exported": "AGY_LLM_GATEWAY_URL is exported globally in the environment OpenCodex sees; the agy function overrides it for agy only.",
} as const;
export type GatewayNoteCode = keyof typeof GATEWAY_NOTE_TEXT;
export interface GatewayNote { code: GatewayNoteCode; text: string }
export const gatewayNote = (code: GatewayNoteCode): GatewayNote => ({ code, text: GATEWAY_NOTE_TEXT[code] });

/** `code` names the override for the dashboard; `detail` is the CLI's English line and never echoes a secret. */
export interface GatewayOverride {
  source: "admin_settings" | "env";
  code: "admin-gateway" | "admin-unreadable" | "env-gateway";
  detail: string;
}

export interface GatewayClientStatus {
  id: GatewayClientId;
  label: string;
  state: GatewaySafetyState;
  unifiedState: import("../unified-state").UnifiedIntegrationState;
  safetyState: GatewaySafetyState;
  pending?: boolean;
  unavailableEvidence?: boolean;
  files: { path: string; role: string; exists: boolean }[];
  overrides: GatewayOverride[];
  notes: GatewayNote[];
  /** Antigravity only: `models.defaultModelId` as the settings file holds it now. */
  defaultModel?: string;
}

export interface GatewayClientSafetyStatus extends Omit<GatewayClientStatus, "state" | "safetyState" | "unifiedState"> {
  state: GatewaySafetyState;
}

type GatewayRefusalCode = "unsupported-file" | "agy-profile-restore-required" | "io-error";

export interface GatewayClientResult {
  ok: boolean;
  code?: GatewayRefusalCode;
  /** Home-relative display path for an agy profile that needs repair. */
  profilePath?: string;
  message: string;
  changed: boolean;
  changedFiles: string[];
  restore?: "exact" | "path-wise" | "none";
  notes: GatewayNote[];
}

export interface GatewayClientConnector {
  id: GatewayClientId;
  label: string;
  status(ctx: GatewayClientContext, target?: GatewayTarget): GatewayClientSafetyStatus;
  connect(ctx: GatewayClientContext, target: GatewayTarget): GatewayClientResult;
  disconnect(ctx: GatewayClientContext): GatewayClientResult;
}
