/** `ocx connections`: one read of GET /api/connections, its wording, --client, --json and its registration. */
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { capabilitiesForRoute, capabilityInvocation } from "../../src/cli/capabilities";
import { handleConnectionsCommand } from "../../src/cli/connections";
import { DISPATCH_COMMANDS } from "../../src/cli/dispatch";
import { resolveHelpPath } from "../../src/cli/help-catalog";
import { skipsCodexShimAutoRestore } from "../../src/cli/preflight-exemptions";
import { findCommand } from "../../src/cli/registry";
import { CONNECTION_DRIFT_REASONS, type ConnectionView } from "../../src/integrations/connection-view";
import { connectionsCopy, type ConnectionsCopyKey } from "../../gui/src/i18n/connections-copy";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";

const ROWS: ConnectionView[] = [
  { client: "codex", configPath: "~/.codex/config.toml", desired: "proxy", observed: "native", owner: "none", driftReasons: ["file_edited"],
    restorePreview: { outcome: "restore", changes: [
      { file: "config.toml", key: "projects.….trust_level", change: "remove" },
      { file: "config.toml", key: "projects.….trust_level", change: "remove" },
      { file: "config.toml", key: "model_provider", change: "update" },
    ] } },
  { client: "claude-code", home: "~/.claude", homeSource: "default", configPath: "~/.claude/settings.json", desired: "native", observed: "foreign",
    owner: "external", ownerPath: "~/.claude/settings.json", driftReasons: ["external_owner"], restorePreview: { outcome: "foreign_env", changes: [] } },
  { client: "claude-code", home: "~/…", homeSource: "extra", homeOrdinal: 1, configPath: "~/…/settings.json", desired: "unset", observed: "missing", owner: "none", driftReasons: [] },
  { client: "claude-desktop", configPath: "~/…", desired: "native", observed: "native", owner: "none", driftReasons: [], restorePreview: { outcome: "restore", changes: [] } },
];

let log: Mock<typeof console.log>;
let error: Mock<typeof console.error>;
beforeEach(() => {
  log = spyOn(console, "log").mockImplementation(() => {});
  error = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { log.mockRestore(); error.mockRestore(); });
const printed = (): string => log.mock.calls.flat().join("\n");

function runtime(body: unknown = { connections: ROWS }, status = 200) {
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
    return Response.json(body, { status });
  }) as typeof fetch;
  return { requests, deps: { baseUrl: "http://127.0.0.1:9", fetchImpl } };
}

describe("ocx connections", () => {
  test("says that switching back keeps a Codex profile OpenCodex did not generate", async () => {
    const row: ConnectionView = { ...ROWS[0]!, restorePreview: { outcome: "restore", changes: [], profilePreserved: true } };
    expect(await handleConnectionsCommand([], runtime({ connections: [row] }).deps)).toBe(0);
    expect(printed()).toContain("  Switching it back would keep opencodex.config.toml, which holds content OpenCodex did not generate.");
  });

  test("prints every row with its state, owner, reasons and what switching back would change", async () => {
    const { requests, deps } = runtime();
    expect(await handleConnectionsCommand([], deps)).toBe(0);
    expect(requests).toEqual(["GET /api/connections"]);
    expect(printed()).toBe([
      "Codex",
      "  Wanted: Through OpenCodex",
      "  Now: Native",
      "  Owner: Nobody",
      "  File: ~/.codex/config.toml",
      "  Attention: The file no longer matches the switch: it was edited, rewritten by the app, or left over from an earlier change.",
      "  Switching it back would change:",
      "    config.toml projects.….trust_level (removed) x2",
      "    config.toml model_provider (changed)",
      "",
      "Claude Code (default home)",
      "  Wanted: Native",
      "  Now: Another proxy or provider",
      "  Owner: Someone else (~/.claude/settings.json)",
      "  File: ~/.claude/settings.json",
      "  Attention: Another program, OpenCodex home or service owns these files, so OpenCodex leaves them alone.",
      "  Switching it back would be refused first: foreign_env",
      "",
      "Claude Code (registered home 1)",
      "  Wanted: Not managed by OpenCodex",
      "  Now: Not set up",
      "  Owner: Nobody",
      "  File: ~/…/settings.json",
      "",
      "Claude Desktop",
      "  Wanted: Native",
      "  Now: Native",
      "  Owner: Nobody",
      "  File: ~/…",
      "  Switching it back would change no settings keys.",
    ].join("\n"));
  });

  test("--json prints the payload unchanged, and --client keeps only that client's rows", async () => {
    expect(await handleConnectionsCommand(["--json"], runtime().deps)).toBe(0);
    expect(JSON.parse(printed())).toEqual({ connections: ROWS });
    log.mockClear();
    expect(await handleConnectionsCommand(["--client", "claude-code", "--json"], runtime().deps)).toBe(0);
    expect(JSON.parse(printed())).toEqual({ connections: [ROWS[1], ROWS[2]] });
  });

  test.each([
    ["an unknown client", ["--client", "cursor"]],
    ["an inherited object name as client", ["--client", "constructor"]],
    ["a client flag without a value", ["--client"]],
    ["the same flag twice", ["--client", "codex", "--client", "codex"]],
    ["a stray argument", ["codex"]],
  ])("%s is usage (exit 2) and sends nothing", async (_label, argv) => {
    const { requests, deps } = runtime();
    expect(await handleConnectionsCommand(argv, deps)).toBe(2);
    expect(requests).toEqual([]);
  });

  test("a failed or unrecognized answer is an error, never an empty success", async () => {
    expect(await handleConnectionsCommand([], runtime({ error: "connection status could not be read", code: "connections_failed" }, 500).deps)).toBe(1);
    expect(error.mock.calls.flat().join("\n")).toContain("connection status could not be read");
    for (const body of [{}, null, { connections: {} }]) {
      expect(await handleConnectionsCommand(["--json"], runtime(body).deps)).toBe(1);
    }
    expect(log).not.toHaveBeenCalled();
  });

  test("a word from a newer proxy is printed as sent", async () => {
    const row = { ...ROWS[3], observed: "relayed", driftReasons: ["new_reason"] };
    expect(await handleConnectionsCommand([], runtime({ connections: [row] }).deps)).toBe(0);
    expect(printed()).toContain("Now: relayed");
    expect(printed()).toContain("Attention: new_reason");
  });

  test("every state, owner and drift reason has the dashboard's words", async () => {
    const copy = connectionsCopy("en");
    const say = (key: string) => copy[`connections.${key}` as ConnectionsCopyKey];
    const states = ["proxy", "native", "remote-home", "unset", "foreign", "missing", "unknown"] as const;
    const owners = ["opencodex", "external", "hub", "none", "unknown"] as const;
    const rows = [
      ...states.map(state => ({ ...ROWS[3], observed: state })),
      ...owners.map(owner => ({ ...ROWS[3], owner })),
      { ...ROWS[3], driftReasons: [...CONNECTION_DRIFT_REASONS] },
    ];
    expect(await handleConnectionsCommand([], runtime({ connections: rows }).deps)).toBe(0);
    const lines = printed().split("\n");
    for (const state of states) expect(lines).toContain(`  Now: ${say(`state.${state}`)}`);
    for (const owner of owners) expect(lines).toContain(`  Owner: ${say(`owner.${owner}`)}`);
    for (const reason of CONNECTION_DRIFT_REASONS) expect(lines).toContain(`  Attention: ${say(`reason.${reason}`)}`);
  });
});

test("neither spelling repairs the Codex shim first, and the other integration commands still do", () => {
  for (const argv of [["connections"], ["integration", "connections"]]) {
    for (const rest of [[], ["--json"], ["--client", "bogus"]]) {
      expect(skipsCodexShimAutoRestore(argv[0], [...argv, ...rest])).toBe(true);
    }
  }
  for (const argv of [["integration"], ["integration", "client", "status"], ["integration", "native"], ["integration", "client", "connections"]]) {
    expect(skipsCodexShimAutoRestore("integration", argv)).toBe(false);
  }
});

test("the route has a command and no exemption, and both spellings reach it", () => {
  expect(MANAGEMENT_ROUTES.find(route => route.path === "/api/connections")?.exempt).toBeUndefined();
  expect(capabilitiesForRoute("/api/connections").map(cap => [capabilityInvocation(cap), cap.mutates])).toEqual([["ocx integration connections", false]]);
  expect(findCommand("connections")?.name).toBe("connections");
  expect(DISPATCH_COMMANDS.has("connections")).toBe(true);
  expect(resolveHelpPath(["connections"])).toMatchObject({ kind: "entry", capability: { command: ["integration", "connections"] } });
});
