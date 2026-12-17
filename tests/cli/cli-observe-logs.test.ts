import { describe, expect, spyOn, test } from "bun:test";
import { handleObserveCommand } from "../../src/cli/observe";
import { queryRequestLogs } from "../../src/server/request-log-filter";
import { log } from "../helpers/request-log-entry";

/**
 * #4057: `ocx logs` gained an `--account` filter so an operator running several accounts behind
 * one provider can ask "which requests did this account serve?" without grepping usage.jsonl.
 *
 * The filter is applied SERVER-side, so these tests assert the query string rather than the rows:
 * filtering client-side after the row cap would silently hide older matches, and a test that only
 * checked the printed output would pass either way.
 */
describe("ocx logs --account", () => {
  function capture(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    return { lines, restore: () => { console.log = original; } };
  }

  test("sends the account label to /api/logs alongside the other filters", async () => {
    const paths: string[] = [];
    const captured = capture();
    try {
      const code = await handleObserveCommand(["logs", "--account", "p3f9a1", "--provider", "openai", "--limit", "5"], {
        baseUrl: "http://cli.test",
        fetchImpl: async input => {
          paths.push(String(input).replace("http://cli.test", ""));
          return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
        },
      });
      expect(code).toBe(0);
    } finally {
      captured.restore();
    }
    expect(paths).toHaveLength(1);
    const query = new URLSearchParams(paths[0]!.split("?")[1] ?? "");
    expect(query.get("account")).toBe("p3f9a1");
    expect(query.get("provider")).toBe("openai");
    expect(query.get("limit")).toBe("5");
  });

  test("omits the parameter entirely when no account is requested", async () => {
    const paths: string[] = [];
    const captured = capture();
    try {
      await handleObserveCommand(["logs"], {
        baseUrl: "http://cli.test",
        fetchImpl: async input => {
          paths.push(String(input).replace("http://cli.test", ""));
          return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
        },
      });
    } finally {
      captured.restore();
    }
    expect(new URLSearchParams(paths[0]!.split("?")[1] ?? "").has("account")).toBe(false);
  });

  test("human output names the account so a filtered result is distinguishable from an empty one", async () => {
    const rows = [
      { id: 1, timestamp: "2026-01-01T00:00:00.000Z", provider: "openai", model: "gpt-test", status: 200, durationMs: 12, accountLogLabel: "p3f9a1" },
      { id: 2, timestamp: "2026-01-01T00:00:01.000Z", provider: "xai", model: "grok-4.6", status: 200, durationMs: 9 },
    ];
    const captured = capture();
    try {
      await handleObserveCommand(["logs"], {
        baseUrl: "http://cli.test",
        fetchImpl: async () => new Response(JSON.stringify({ logs: rows }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      });
    } finally {
      captured.restore();
    }
    expect(captured.lines).toHaveLength(2);
    expect(captured.lines[0]).toContain("acct=p3f9a1");
    // A provider with a single account stamps no label; the column is absent rather than blank.
    expect(captured.lines[1]).not.toContain("acct=");
  });

  test("human output names the inference provider a gateway reported, and nothing for rows without one", async () => {
    const rows = [
      { id: 1, timestamp: "2026-01-01T00:00:00.000Z", provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1214", status: 200, durationMs: 1136, inferenceProvider: "ModelRun" },
      { id: 2, timestamp: "2026-01-01T00:00:01.000Z", provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1214", status: 200, durationMs: 9 },
      { id: 3, timestamp: "2026-01-01T00:00:02.000Z", provider: "openrouter", model: "m", status: 200, durationMs: 9, inferenceProvider: "Model\nRun" },
    ];
    const captured = capture();
    try {
      await handleObserveCommand(["logs"], {
        baseUrl: "http://cli.test",
        fetchImpl: async () => new Response(JSON.stringify({ logs: rows }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      });
    } finally {
      captured.restore();
    }
    expect(captured.lines).toHaveLength(3);
    expect(captured.lines[0]).toContain("1136ms  via=ModelRun");
    expect(captured.lines[1]).not.toContain("via=");
    // A value that could forge a second record in a line-oriented viewer is never printed.
    expect(captured.lines[2]).not.toContain("via=");
  });
});

test("logs round-trips its printed provider/model through the server filter", async () => {
  const rows = [log({ provider: "anthropic", model: "claude-test" }), log({ provider: "other", model: "claude-test" })];
  const captured = spyOn(console, "log").mockImplementation(() => {});
  try {
    const code = await handleObserveCommand(["logs", "--model", "anthropic/claude-test", "--json"], {
      baseUrl: "http://cli.test",
      fetchImpl: async input => Response.json(queryRequestLogs(rows, new URL(String(input)).searchParams).logs),
    });
    expect(code).toBe(0);
    expect(JSON.parse(String(captured.mock.calls[0]![0])).map((row: { provider: string }) => row.provider)).toEqual(["anthropic"]);
  } finally { captured.mockRestore(); }
});

test("an empty filtered window reports no matches only in human output", async () => {
  for (const flags of [[], ["--json"], ["--jsonl"]]) {
    const lines: string[] = [];
    const captured = spyOn(console, "log").mockImplementation((...parts: unknown[]) => { lines.push(parts.map(String).join(" ")); });
    try {
      expect(await handleObserveCommand(["logs", "--model", "missing/model", ...flags], {
        baseUrl: "http://cli.test", fetchImpl: async () => Response.json([]),
      })).toBe(0);
    } finally { captured.mockRestore(); }
    if (!flags.length) expect(lines).toEqual(["No log entry matched the filters."]);
    else if (flags[0] === "--json") expect(JSON.parse(lines.join(""))).toEqual([]);
    else expect(lines).toEqual([]);
  }
});
