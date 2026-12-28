/**
 * `ocx connections`, declared as `ocx integration connections`: the terminal view of the dashboard's
 * Client connections panel. It reads `GET /api/connections` and writes nothing. The projection, its
 * masking and its drift rules belong to the server (structure/clients/connections.md); this file
 * only words them.
 */
import type {
  ConnectionClient,
  ConnectionDesired,
  ConnectionDriftReason,
  ConnectionKeyChange,
  ConnectionObserved,
  ConnectionOwner,
  ConnectionView,
} from "../integrations/connection-view";
import { CliUsageError, printData, rejectArgs, runCliAction, runtimeRequest, takeFlag, takeOption, type RuntimeApiDeps } from "./runtime-api";

export const CONNECTIONS_USAGE = `Usage:
  ocx connections [--client <codex|claude-code|claude-desktop>] [--json]
  ocx integration connections [--client <codex|claude-code|claude-desktop>] [--json]`;

// The words match gui/src/i18n/connections-copy.ts, so both views describe one state alike.
const CLIENTS: Record<ConnectionClient, string> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
};
const STATES: Record<ConnectionDesired | ConnectionObserved, string> = {
  proxy: "Through OpenCodex",
  native: "Native",
  "remote-home": "Through the Remote Link Home",
  unset: "Not managed by OpenCodex",
  foreign: "Another proxy or provider",
  missing: "Not set up",
  unknown: "Unknown",
};
const OWNERS: Record<ConnectionOwner, string> = {
  opencodex: "Managed by OpenCodex",
  external: "Someone else",
  hub: "Hub mode",
  none: "Nobody",
  unknown: "Unknown",
};
const REASONS: Record<ConnectionDriftReason, string> = {
  external_owner: "Another program, OpenCodex home or service owns these files, so OpenCodex leaves them alone.",
  account_mode: "Claude Desktop is pinned to one account mode but runs the other.",
  hub_gated: "This machine is a hub, so it does not rewrite its own clients unless the loopback listener is enabled.",
  intercept_disabled: "First-party is on, but the interception proxy is disabled here.",
  file_edited: "The file no longer matches the switch: it was edited, rewritten by the app, or left over from an earlier change.",
  pending_restart: "The settings are written, but the listener they point at is stopped or on another port. Start OpenCodex or run ocx ensure.",
};
const CHANGES: Record<ConnectionKeyChange["change"], string> = { add: "added", update: "changed", remove: "removed" };

/** A newer proxy may send a word this CLI does not know. Print it as sent. */
function word(table: Readonly<Record<string, string>>, value: string): string {
  return Object.hasOwn(table, value) ? table[value]! : value;
}

/** Masked keys can repeat, so equal lines are printed once with a count. */
function changeLines(changes: readonly ConnectionKeyChange[]): string[] {
  const counts = new Map<string, number>();
  for (const change of changes) {
    const line = `${change.file} ${change.key} (${word(CHANGES, change.change)})`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return [...counts].map(([line, count]) => `    ${line}${count > 1 ? ` x${count}` : ""}`);
}

export function connectionLines(view: ConnectionView): string[] {
  const home = view.homeSource === "default" ? " (default home)"
    : view.homeSource === "extra" ? ` (registered home ${view.homeOrdinal ?? "?"})` : "";
  const lines = [
    `${word(CLIENTS, view.client)}${home}`,
    `  Wanted: ${word(STATES, view.desired)}`,
    `  Now: ${word(STATES, view.observed)}`,
    `  Owner: ${word(OWNERS, view.owner)}${view.ownerPath ? ` (${view.ownerPath})` : ""}`,
    `  File: ${view.configPath}`,
    ...view.driftReasons.map(reason => `  Attention: ${word(REASONS, reason)}`),
  ];
  const preview = view.restorePreview;
  if (!preview) return lines;
  if (preview.outcome !== "restore") lines.push(`  Switching it back would be refused first: ${preview.outcome}`);
  else if (preview.changes.length === 0) lines.push("  Switching it back would change no settings keys.");
  if (preview.changes.length > 0) lines.push("  Switching it back would change:", ...changeLines(preview.changes));
  if (preview.profilePreserved) lines.push("  Switching it back would keep opencodex.config.toml, which holds content OpenCodex did not generate.");
  return lines;
}

export async function handleConnectionsCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  return runCliAction(async () => {
    const args = [...argv];
    const wantsJson = takeFlag(args, "--json");
    const client = takeOption(args, "--client");
    rejectArgs(args, CONNECTIONS_USAGE);
    if (client !== undefined && !Object.hasOwn(CLIENTS, client)) {
      throw new CliUsageError("--client must be codex, claude-code or claude-desktop", CONNECTIONS_USAGE);
    }
    const result = await runtimeRequest<{ connections?: ConnectionView[] } | null>("/api/connections", {}, deps, { readTimeoutMs: 10_000 });
    if (!Array.isArray(result?.connections)) {
      throw new Error("The running proxy did not return a connection list. Upgrade the proxy and retry.");
    }
    const connections = client === undefined ? result.connections : result.connections.filter(view => view.client === client);
    printData({ ...result, connections }, wantsJson, connections.length === 0
      ? ["No client connections reported."]
      : connections.flatMap((view, index) => [...(index > 0 ? [""] : []), ...connectionLines(view)]));
  });
}
