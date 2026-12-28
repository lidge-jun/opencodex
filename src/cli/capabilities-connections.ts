import type { Capability } from "./capability-types";

/** The read-only Connections view. `ocx connections` is the top-level spelling of the same command. */
export const CONNECTION_CAPABILITIES: readonly Capability[] = [
  {
    command: ["integration", "connections"],
    usage: "ocx integration connections [--client <codex|claude-code|claude-desktop>] [--json]",
    summary: "Show where Codex, Claude Code and Claude Desktop are wanted to go, where their files point now, and why the two differ.",
    routes: [{ method: "GET", path: "/api/connections" }],
    flags: [
      { name: "--client", value: "string", summary: "Show one client: codex, claude-code or claude-desktop." },
      { name: "--json", value: "boolean", summary: "Emit the connection rows as JSON." },
    ],
    mutates: false,
    json: "payload",
    details: [
      "ocx connections is the same command.",
      "Each row has desired, observed, owner, driftReasons and, where a switch exists, restorePreview with the keys that switching back would change. Paths are masked and no setting value is returned.",
      "Claude Code has one row per registered home. For the file integrations use ocx integration client status, and for the native switches ocx integration native.",
    ],
  },
];
