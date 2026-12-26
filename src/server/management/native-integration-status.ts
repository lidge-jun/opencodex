/**
 * Native integration status rows. Toggle routes stay in native-integration-routes.ts.
 */
import { inspectDesktop3pConfigLibrary } from "../../claude/desktop-3p";
import {
  inspectDesktopFirstParty,
  observeClaudeDesktopMode,
  resolveClaudeDesktopApplyMode,
} from "../../claude/desktop-first-party";
import { inspectGrokConfig } from "../../grok/inspect";
import { grokConfigPath } from "../../grok/status";
import { assertNativeTeardownOwned } from "../../integrations/native/ownership-preflight";
import type { ManagementContext } from "./context";
import type { NativeStatus } from "./native-integration-routes";

export function desktopStatus(config: ManagementContext["config"]): NativeStatus {
  const seen = inspectDesktop3pConfigLibrary({
    appliedFingerprint: config.claudeCode?.desktopProfile?.appliedFingerprint ?? null,
  });
  const gatewayState: NativeStatus["state"] = seen.kind === "gateway_ours"
    ? "current"
    : seen.kind === "unsafe" || seen.kind === "broken" ? "unsafe" : "absent";
  const disableBlocked = seen.kind === "unsafe" || seen.kind === "broken" || seen.kind === "foreign"
    ? {
        reason: seen.kind === "unsafe" && seen.reason === "metadata_unreadable" ? "metadata_unreadable" as const : "write_failed" as const,
        message: "Claude Desktop configuration cannot be changed safely.",
      }
    : null;
  // First-party mode lives in Claude Code's settings.json, not in Desktop's library. A leftover
  // gateway profile still counts as current (it is what Desktop is actually running).
  const firstParty = resolveClaudeDesktopApplyMode(config, observeClaudeDesktopMode(config)) === "first-party" && gatewayState === "absent"
    ? inspectDesktopFirstParty(config)
    : null;
  const state: NativeStatus["state"] = firstParty
    ? firstParty.settings.kind === "unreadable" ? "unsafe" : firstParty.applied ? "current" : "absent"
    : gatewayState;
  return {
    clientId: "claude-desktop",
    state,
    installed: seen.kind !== "not_installed",
    configPath: seen.libraryPath,
    desiredEnabled: config.clientIntegrations?.["claude-desktop"] !== false,
    disableBlocked,
  };
}

/** Absent means ON: the six read sites all treat only an explicit `false` as off. */
export function claudeCodeEnabled(config: ManagementContext["config"]): boolean {
  return config.claudeCode?.enabled !== false;
}

export function claudeStatus(config: ManagementContext["config"], configPath: string): NativeStatus {
  return {
    clientId: "claude",
    state: claudeCodeEnabled(config) ? "current" : "absent",
    // The surface exists wherever the proxy does; there is no separate install.
    installed: true,
    configPath,
    desiredEnabled: claudeCodeEnabled(config),
    // Nothing can refuse this disable: no external file, no shared teardown.
    disableBlocked: null,
  };
}

/**
 * The state the latest Codex toggle in this process reported, keyed by the intent it
 * applied. Intent alone cannot describe an apply or restore that did not complete: the
 * PUT reports `absent` for a skipped or failed enable and `unsafe` for an incomplete
 * restore, and the next GET must not turn those into `current` or `absent`. It applies
 * only while the persisted intent still matches; a restart re-runs startup convergence.
 */
let codexLastToggle: { desiredEnabled: boolean; state: NativeStatus["state"] } | null = null;

export function rememberCodexToggle(desiredEnabled: boolean, state: NativeStatus["state"]): NativeStatus["state"] {
  codexLastToggle = { desiredEnabled, state };
  return state;
}

export function codexStatus(config: ManagementContext["config"], configPath: string): NativeStatus {
  const desiredEnabled = config.clientIntegrations?.codex !== false;
  const reported = codexLastToggle?.desiredEnabled === desiredEnabled ? codexLastToggle.state : null;
  return {
    clientId: "codex",
    state: reported ?? (desiredEnabled ? "current" : "absent"),
    installed: true,
    configPath,
    desiredEnabled,
    disableBlocked: null,
  };
}

/**
 * Grok's GET row (030 §field table). `disableBlocked` is ADVISORY — the file
 * can change before the PUT, which re-checks with the same inspector and whose
 * answer is authoritative.
 */
export function grokStatus(config: ManagementContext["config"]): NativeStatus {
  const seen = inspectGrokConfig();
  let disableBlocked: NativeStatus["disableBlocked"] = null;
  if (seen.kind === "orphaned_marker") {
    disableBlocked = {
      reason: "orphaned_marker",
      message: "The managed block in the Grok config is ambiguous (a begin marker with no end marker), so opencodex cannot tell where it ends and will not touch it. Remove the opencodex markers by hand, then retry.",
    };
  } else {
    const owned = assertNativeTeardownOwned();
    if (!owned.ok) disableBlocked = { reason: "home_mismatch", message: owned.message };
  }
  // A switch with a `never` guard, not a ternary: a future fifth GrokInspection
  // kind must fail to COMPILE here, not silently read as `absent` (C-gate nit).
  let state: NativeStatus["state"];
  switch (seen.kind) {
    case "present": state = "current"; break;
    case "orphaned_marker": state = "unsafe"; break;
    case "absent": case "not_installed": state = "absent"; break;
    default: {
      const exhaustive: never = seen;
      throw new Error(`unhandled Grok inspection kind: ${JSON.stringify(exhaustive)}`);
    }
  }
  return {
    clientId: "grok",
    state,
    installed: seen.kind !== "not_installed",
    configPath: grokConfigPath(),
    desiredEnabled: config.clientIntegrations?.grok !== false,
    disableBlocked,
  };
}
