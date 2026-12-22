import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { repoPath } from "../helpers/repo-root";
import { formatModelFeedStatus, resolveModelFeedStatus } from "../../src/cli/model-feed-status";
import type { ModelFeedStatus } from "../../src/model-feed/reader";

const status = (state: ModelFeedStatus["state"]): ModelFeedStatus => ({
  state,
  revision: state === "current" || state === "stale" || state === "unchecked" ? 7 : null,
  issuedAt: "2027-02-10T09:00:00.000Z",
  ageMs: 0,
  lastSuccessfulCheck: "2027-02-10T09:00:00.000Z",
  lastError: null,
  ignored: {},
});

describe("CLI model-feed runtime status", () => {
  test("human status shows issue time, age and last check", () => {
    expect(formatModelFeedStatus({ ...status("current"), ageMs: 7200000 })).toContain("issued 2027-02-10T09:00:00.000Z, age 2h; last check 2027-02-10T09:00:00.000Z");
  });
  test("uses the running proxy's management API answer", async () => {
    let calls = 0;
    const result = await resolveModelFeedStatus({ enabled: true }, {
      baseUrl: "http://127.0.0.1:10100",
      fetchImpl: async () => {
        calls++;
        return Response.json({ ok: true, modelFeed: status("current") });
      },
    }, { readLocal: () => status("stale") });
    expect(calls).toBe(1);
    expect(result).toEqual(status("current"));
  });

  test("reports a stored revision as unchecked when no proxy answers", async () => {
    let calls = 0;
    const result = await resolveModelFeedStatus({ enabled: true }, {
      findLiveProxy: async () => null,
      fetchImpl: async () => { calls++; throw new Error("fixture network"); },
    }, { readLocal: () => status("stale") });
    expect(calls).toBe(0);
    expect(result).toMatchObject({ state: "unchecked", revision: 7 });
    expect(result.state).not.toBe("stale");
  });

  test("both CLI entrypoints use the shared runtime status reader", () => {
    const models = readFileSync(repoPath("src", "cli", "models.ts"), "utf8");
    const statusCli = readFileSync(repoPath("src", "cli", "status.ts"), "utf8");
    expect(models).toContain("resolveModelFeedStatus");
    expect(statusCli).toContain("resolveModelFeedStatus");
  });
});
