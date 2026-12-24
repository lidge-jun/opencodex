/** `ocx colab setup` and `ocx colab status`, including exit codes and what is never printed. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { handleColabCommand } from "../../src/cli/colab";
import { handleLogoutCommand } from "../../src/cli/logout-command";
import { readColabClient } from "../../src/colab/state";
import type { ColabStatus } from "../../src/colab/status";
import { getCredential } from "../../src/oauth/store";
import { handleManagementAPI } from "../../src/server/management-api";
import { clientFile, ColabFixture, FAKE_CLIENT_ID, googleError, MARKER, proAccountApi } from "../helpers/google-colab-fixture";
import { ManagementRequest } from "../helpers/management-auth";

let google: ColabFixture;
const noProxy = { findLiveProxy: async () => null };

/** Run one command and return its exit code and output. No made-up credential may be printed. */
async function run(args: string[], command: () => Promise<number> = () => handleColabCommand(args, noProxy)) {
  const out: string[] = [];
  const err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...parts) => { out.push(parts.join(" ")); });
  const error = spyOn(console, "error").mockImplementation((...parts) => { err.push(parts.join(" ")); });
  try {
    const code = await command();
    const result = { code, out: out.join("\n"), err: err.join("\n") };
    expect(result.out + result.err).not.toContain(MARKER);
    return result;
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

beforeEach(() => { google = new ColabFixture(); });
afterEach(async () => { await google.dispose(); });

describe("ocx colab setup", () => {
  test("explains the steps, imports a file and forgets it again", async () => {
    const steps = await run(["setup"]);
    expect(steps.code).toBe(0);
    for (const part of [
      "https://console.cloud.google.com/auth/overview/personal", "https://console.cloud.google.com/apis/library/colaboratory.googleapis.com",
      "Desktop app", "Download JSON", "Never paste it into a chat", "ocx login google-colab",
    ]) expect(steps.out).toContain(part);
    // Google's Personal mode needs neither a published app nor test users.
    expect(steps.out).not.toMatch(/external|publish|test user/i);
    const path = google.writeClientFile();
    expect(await run(["setup", path])).toMatchObject({ code: 0, out: "Google client imported (project 123456789012).\nNext: ocx login google-colab" });
    expect(readColabClient()?.clientId).toBe(FAKE_CLIENT_ID);
    const again = await run(["setup", path, "--json"]);
    expect(JSON.parse(again.out)).toEqual({ ok: true, changed: false, client: { source: "imported", projectNumber: "123456789012" } });
    expect((await run(["setup"])).out).toBe("Google client: imported (project 123456789012). There is nothing to set up.\nSign in with: ocx login google-colab");
    expect(await run(["setup", "--remove"])).toMatchObject({ code: 0, out: "Imported Google client removed." });
    expect(readColabClient()).toBeNull();
  });

  test("a built-in client makes the steps disappear", async () => {
    expect(JSON.parse((await run(["setup", "--json"])).out)).toMatchObject({ client: { source: "none" }, steps: expect.arrayContaining([expect.stringContaining("Personal mode")]) });
    google.shipClient();
    expect(JSON.parse((await run(["setup", "--json"])).out)).toEqual({ client: { source: "built_in", projectNumber: "987654321098" }, steps: [] });
    expect((await run(["setup"])).out).toBe("Google client: built in (project 987654321098). There is nothing to set up.\nSign in with: ocx login google-colab");
    expect((await run(["status"])).out.split("\n")).toEqual(["Google client: built in (project 987654321098)", "Signed in:     no", "Next: ocx login google-colab"]);
  });

  test("gives a reason and an exit code for every refusal", async () => {
    const wrong = google.writeClientFile(clientFile({}, "web"), "web.json");
    const cases: [string[], number, string][] = [
      [["setup", join(google.home, "absent.json")], 4, "Could not read the client file"],
      [["setup", google.home], 4, "Could not read the client file"],
      [["setup", google.writeClientFile("x".repeat(70_000), "large.json")], 1, "too large"],
      [["setup", wrong], 1, "Desktop app"],
      [["setup", wrong, "extra"], 2, "Usage:"],
      [["setup", wrong, "--remove"], 2, "Usage:"],
      [["setup", "--unknown"], 2, "Usage:"],
      [["start"], 2, "Usage:"],
      [["status", "extra"], 2, "Usage:"],
    ];
    for (const [args, code, text] of cases) {
      const result = await run(args);
      expect({ args, code: result.code }).toEqual({ args, code });
      expect(result.err).toContain(text);
      expect(result.out).toBe("");
    }
    await run(["setup", google.writeClientFile()]);
    await google.signIn();
    const refused = await run(["setup", "--remove"]);
    expect(refused).toMatchObject({ code: 5, err: expect.stringContaining("ocx logout google-colab") });
  });
});

describe("with a running proxy", () => {
  /** Answers the way the management server does, without opening a port. */
  function proxy(answer?: () => Response) {
    const requests: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      const request = new ManagementRequest(url, init);
      requests.push(`${request.method} ${new URL(url).pathname}`);
      return answer?.() ?? await handleManagementAPI(request, new URL(url), { port: 10100, defaultProvider: "openai", providers: {} }, {}, "admin-token");
    }) as unknown as typeof fetch;
    return { requests, deps: { baseUrl: "http://127.0.0.1:1", fetchImpl } };
  }

  test("setup and status go through its routes", async () => {
    const { requests, deps } = proxy();
    const path = google.writeClientFile();
    expect((await run([], () => handleColabCommand(["setup", path], deps))).out).toContain("Google client imported (project 123456789012).");
    expect((await run([], () => handleColabCommand(["status"], deps))).out).toEndWith("Next: ocx login google-colab");
    await google.signIn();
    expect(await run([], () => handleColabCommand(["setup", "--remove"], deps))).toMatchObject({ code: 5, err: expect.stringContaining("ocx logout google-colab") });
    expect(await run([], () => handleColabCommand(["setup", google.writeClientFile(clientFile({}, "web"), "web.json")], deps)))
      .toMatchObject({ code: 1, err: expect.stringContaining("Desktop app") });
    expect(requests).toEqual(["PUT /api/colab/client", "GET /api/colab", "DELETE /api/colab/client", "PUT /api/colab/client"]);
  });

  test("a proxy that predates Colab is worked around, one that refuses is not", async () => {
    const old = proxy(() => Response.json({ error: "not found" }, { status: 404 }));
    expect((await run([], () => handleColabCommand(["setup", google.writeClientFile()], old.deps))).code).toBe(0);
    expect(readColabClient()?.clientId).toBe(FAKE_CLIENT_ID);
    const locked = proxy(() => Response.json({ error: "unauthorized" }, { status: 401 }));
    expect((await run([], () => handleColabCommand(["setup", "--remove"], locked.deps))).code).toBe(1);
    expect(readColabClient()).not.toBeNull();
  });
});

describe("ocx colab status", () => {
  test("leads from setup to sign-in to the plan and back out, without a proxy", async () => {
    expect((await run([])).out.split("\n")).toEqual(["Google client: none", "Signed in:     no", "Next: ocx colab setup"]);
    await run(["setup", google.writeClientFile()]);
    expect((await run(["status"])).out).toEndWith("Next: ocx login google-colab");
    await google.signIn();
    google.api = proAccountApi;
    expect((await run(["status"])).out.split("\n")).toEqual([
      "Google client: imported (project 123456789012)",
      expect.stringMatching(/^Signed in: {5}yes \(p\*+e@example\.com\)$/),
      "Colab plan:    Pro",
      "Hardware:      CPU, GPU T4 (high memory)",
    ]);
    const json = JSON.parse((await run(["status", "--json"])).out) as ColabStatus;
    expect(json).toMatchObject({ plan: "pro", problem: null, agentAccess: true });
    const loggedOut = await run([], () => handleLogoutCommand(["google-colab"]));
    expect(loggedOut).toMatchObject({ code: 0, out: "Logged out of google-colab." });
    expect(getCredential("google-colab")).toBeNull();
    // Signing out keeps the client, so the next sign-in needs no setup.
    expect(readColabClient()).not.toBeNull();
  });

  test("prints the link that enables the API", async () => {
    await run(["setup", google.writeClientFile()]);
    await google.signIn();
    google.api = () => googleError(403, { status: "PERMISSION_DENIED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED", metadata: {} }] });
    const { out } = await run(["status"]);
    expect(out).toContain("Problem:       The Colab API is not enabled");
    expect(out).toContain("https://console.cloud.google.com/apis/library/colaboratory.googleapis.com?project=123456789012");
  });
});
