/** `ocx colab` except its MCP server, including exit codes and what is never printed. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleColabCommand } from "../../src/cli/colab";
import { offerColabClients } from "../../src/cli/colab-clients";
import { handleLogoutCommand } from "../../src/cli/logout-command";
import { listColabClients } from "../../src/colab/client-connect";
import { getColabStatePath, readColabClient, readColabState, updateColabSettings } from "../../src/colab/state";
import type { ColabStatus } from "../../src/colab/status";
import { getAccountSet, getCredential, setActiveAccount } from "../../src/oauth/store";
import { managementPrincipal, requireManagementAuth, type ManagementAuthState } from "../../src/server/management-auth";
import { COLAB_OPERATOR_HEADER, colabOperatorHeaders } from "../../src/lib/colab-operator";
import { createLocalAttestationSecret } from "../../src/lib/local-management-attestation";
import { handleManagementAPI } from "../../src/server/management-api";
import type { LiveProxy } from "../../src/server/proxy-liveness";
import { clientFile, ColabFixture, FAKE_CLIENT_ID, googleError, MARKER, proAccountApi } from "../helpers/google-colab-fixture";
import { ManagementRequest } from "../helpers/management-auth";
import { colabHome } from "../helpers/colab-route-stand-in";
import { repoPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

let google: ColabFixture;
const noProxy = { findLiveProxy: async () => null, agentDriven: () => false };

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
    // Google's Personal mode needs neither a published app nor test users. Only the last line is about another mode.
    const [exception, ...others] = steps.out.split("\n").filter(line => /external|publish|test user/i.test(line));
    expect(exception).toMatch(/only for its organization.*Audience.*External.*test user.*7 days.*Personal mode/);
    expect(others).toEqual([]);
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

describe("a client file given by its content", () => {
  // An agent that runs `ocx colab setup "$(cat file)"` has not seen the secret until the command repeats it.
  const content = clientFile();
  // PowerShell hands over one argument per line of the file.
  const lines = JSON.stringify(JSON.parse(content), null, 2).split("\n");

  test.each([
    ["in place of the path", ["setup", content], 4],
    ["line by line", ["setup", ...lines], 2],
    ["after the path", ["setup", "client.json", content], 2],
    ["as a made-up option", ["setup", `--file=${content}`], 2],
    ["without setup", [content], 2],
    ["after status", ["status", content], 2],
    ["as a client to connect", ["connect", content], 2],
    ["as a folder", ["connect", "--root", content], 2],
    ["after agents", ["agents", content], 2],
    ["after stop", ["stop", "ocx-one", content], 2],
  ] as [string, string[], number][])("is not repeated: %s", async (_name, args, code) => {
    // run() itself fails when the made-up secret is printed.
    const result = await run(args);
    expect(result).toMatchObject({ code, out: "" });
    expect(result.err).not.toContain("client_secret");
    expect(result.err).toContain(code === 4 ? "Give the path of the file, not its content." : "Usage:");
  });
});

describe("on a machine whose OpenCodex listener serves no management", () => {
  const clientRole = { agentDriven: () => false, findLiveProxy: async () => ({ pid: 1, port: 10100, source: "runtime", role: "client" }) as LiveProxy };
  const connection = {
    managementTransport: "direct", selectedClients: ["codex"], tokenEnv: "OPENCODEX_API_AUTH_TOKEN", apiKeyId: "fake-key",
    tokenFingerprint: "0".repeat(64), protocolVersion: 1, connectedAt: "2026-10-01T00:00:00.000Z",
  };

  test.each([
    ["a client of a hub", { serverUrl: "https://hub.example.test", managementUrl: "https://hub.example.test" }],
    ["a Remote Link Child", {
      serverUrl: "http://127.0.0.1:23458", managementUrl: "http://127.0.0.1:23458", transport: "link",
      link: { tunnelPort: 23458, linkId: `lnk_${"a".repeat(16)}` },
    }],
  ])("%s keeps its own Google client, where its sign-in looks for it", async (_name, address) => {
    writeFileSync(join(google.home, "config.json"), JSON.stringify({
      port: 10100, providers: {}, defaultProvider: "openai", runtimeRole: "client", client: { ...connection, ...address },
    }));
    const colab = (...args: string[]) => run([], () => handleColabCommand(args, clientRole));
    expect(await colab("setup", google.writeClientFile())).toMatchObject({ code: 0, out: expect.stringContaining("Google client imported") });
    expect((await colab("status")).out).toEndWith("Next: ocx login google-colab");
    await google.signIn();
    expect(await colab("setup", "--remove")).toMatchObject({ code: 5, err: expect.stringContaining("ocx logout google-colab") });
  });
});

describe("with a running proxy", () => {
  /** Answers the way the management server does, without opening a port. */
  function proxy(answer?: () => Response) {
    const requests: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      const request = new ManagementRequest(url, init);
      requests.push(`${request.method} ${new URL(url).pathname}`);
      return answer?.() ?? await handleManagementAPI(request, new URL(url), { port: 10100, defaultProvider: "openai", providers: {} }, {}, "gui-session");
    }) as unknown as typeof fetch;
    return { requests, deps: { agentDriven: () => false, baseUrl: "http://127.0.0.1:1", fetchImpl } };
  }

  test("only an authenticated user command adds a one-use Colab grant for the selected runtime", async () => {
    const target = google.localRecord();
    updateColabSettings({ agentAccess: false, limits: { maxRuntimes: 1 } });
    const auth: ManagementAuthState = {
      available: true, source: "environment", token: "fixture-operator", sessions: new Map(), pairingGrants: new Map(),
    };
    const config = { port: target.port, defaultProvider: "openai", providers: {} };
    const calls: string[] = [];
    const deps = {
      agentDriven: () => false,
      findLiveProxy: async (): Promise<LiveProxy> => ({ source: "runtime", pid: target.pid, port: target.port }),
      fetchImpl: (async (url: string, init: RequestInit = {}) => {
        const path = new URL(url).pathname;
        calls.push(path);
        const headers = new Headers(init.headers);
        headers.set("x-opencodex-api-key", auth.token);
        expect(init.redirect).toBe("error");
        expect(headers.has(COLAB_OPERATOR_HEADER)).toBe(true);
        const make = (address = url) => new ManagementRequest(address, { ...init, headers });
        const req = make();
        expect(requireManagementAuth(req, auth, config, target)).toBeNull();
        const principal = managementPrincipal(req, auth, config, target);
        expect(principal).toBe("local-colab-operator");
        expect(managementPrincipal(make(), auth, config, target)).toBe("admin-token");
        if (init.method === "DELETE" && path.includes("/runtimes/")) return Response.json({ ok: true, stopped: true });
        return await handleManagementAPI(req, new URL(url), config, {}, principal ?? undefined);
      }) as unknown as typeof fetch,
    };
    const command = (args: string[], agent = false) => run([], () => handleColabCommand(args, { ...deps, agentDriven: () => agent }));
    expect((await command(["agents", "on"], true)).code).toBe(1);
    expect((await command(["setup", google.writeClientFile()], true)).code).toBe(1);
    expect((await command(["setup", "--remove"], true)).code).toBe(1);
    expect(readColabClient()).toBeNull();
    expect(calls).toHaveLength(0);
    expect((await command(["setup", google.writeClientFile()])).code).toBe(0);
    expect(readColabClient()?.clientId).toBe(FAKE_CLIENT_ID);
    expect((await command(["setup", "--remove"])).code).toBe(0);
    expect(readColabClient()).toBeNull();
    expect((await command(["agents", "on"])).code).toBe(0);
    expect(readColabState()).toMatchObject({ agentAccess: true, limits: { maxRuntimes: 1 } });
    expect((await command(["stop", "ocx-saved"])).code).toBe(0);
    expect((await command(["status"])).code).toBe(0);
    expect((await command(["stop"])).code).toBe(0);
    expect(calls).toEqual(["/api/colab/client", "/api/colab/client", "/api/colab/settings", "/api/colab/runtimes/ocx-saved", "/api/colab", "/api/colab"]);
  });

  test("a Colab grant is not a login or permission to change targets or limits", async () => {
    const target = { pid: 12345, port: 10100, attestationSecret: createLocalAttestationSecret() };
    const auth: ManagementAuthState = {
      available: true, source: "environment", token: "fixture-operator", sessions: new Map(), pairingGrants: new Map(),
    };
    const path = "/api/colab/runtimes/ocx-one";
    const make = (route = path, verb = "DELETE", now = Date.now()) => {
      const headers = new Headers(colabOperatorHeaders(target, "DELETE", path, now));
      headers.set("x-opencodex-api-key", auth.token);
      return new ManagementRequest("http://localhost" + route, { method: verb, headers });
    };
    const unsigned = make();
    unsigned.headers.delete("x-opencodex-api-key");
    expect(managementPrincipal(unsigned, auth, undefined, target)).toBeNull();
    for (const request of [make(path + "x"), make(path + "?x=1"), make(path, "PUT"), make(path, "DELETE", 1)]) {
      expect(managementPrincipal(request, auth, undefined, target)).toBe("admin-token");
    }
    expect(managementPrincipal(make(), auth, undefined, { ...target, pid: 12346 })).toBe("admin-token");
    expect(managementPrincipal(make(), auth, undefined, { ...target, port: 10101 })).toBe("admin-token");
    const p = "/api/colab/settings";
    const headers = new Headers(colabOperatorHeaders(target, "PUT", p));
    headers.set("x-opencodex-api-key", auth.token);
    headers.set("content-type", "application/json");
    const request = new ManagementRequest("http://localhost" + p, {
      method: "PUT", headers, body: JSON.stringify({ agentAccess: true, limits: { maxRuntimes: null } }),
    });
    const principal = managementPrincipal(request, auth, undefined, target);
    expect(principal).toBe("local-colab-operator");
    const result = await handleManagementAPI(request, new URL(request.url),
      { port: target.port, defaultProvider: "openai", providers: {} }, {}, principal ?? undefined);
    expect(result?.status).toBe(403);
  });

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
  test("both agent formats omit saved accounts, and withhold work when access or sign-in is missing", async () => {
    const status = {
      client: { source: "imported", projectNumber: "private-project" },
      signIn: { state: "signed_in", email: "active@example.com" },
      agentAccess: true as boolean | null, limits: {}, plan: "pro", runtimeSpecs: null, problem: null,
      runtimes: [{ id: "ocx-active", variant: "CPU", runningJobs: 1 }],
      jobs: [{ jobId: "job-active", client: "private-client", status: "in_progress" }],
      savedAccountRuntimes: [{ id: "ocx-saved", account: "private-alias" }], otherRuntimes: 0, cleanupIncomplete: true,
    };
    const deps = {
      baseUrl: "http://127.0.0.1:1",
      fetchImpl: (async () => Response.json(status)) as unknown as typeof fetch,
      agentDriven: () => true,
    };
    const read = async (...args: string[]) => {
      const result = await run([], () => handleColabCommand(args, deps));
      expect(result).toMatchObject({ code: 0, err: "" });
      expect(result.out).not.toMatch(/private-|example\.com|ocx-saved|savedAccountRuntimes|Other account|cleanupIncomplete|Manage sessions/);
      return result.out;
    };
    expect(await read()).toContain("ocx-active");
    expect(JSON.parse(await read("status", "--json"))).toMatchObject({ agentAccess: true, jobs: [{ jobId: "job-active" }] });
    for (const access of [false, null]) {
      status.agentAccess = access;
      expect(await read("status")).not.toMatch(/ocx-active|job-active/);
      expect(JSON.parse(await read("--json"))).toEqual({ agentAccess: access });
    }
    status.agentAccess = true;
    status.signIn.state = "signed_out";
    expect(await read("status")).not.toContain("ocx-active");
    expect(JSON.parse(await read("--json"))).toMatchObject({ runtimes: [], jobs: [] });
    const person = await run([], () => handleColabCommand(["status", "--json"], { ...deps, agentDriven: () => false }));
    expect(JSON.parse(person.out)).toEqual(status);
    const human = await run([], () => handleColabCommand(["status"], { ...deps, agentDriven: () => false }));
    expect(human.out).toContain("Manage sessions");
    expect(human.out).toContain("may still use");
  });

  test.each(["pause", "switch", "renew"])("local agent status rechecks %s before printing", async mode => {
    await run(["setup", google.writeClientFile()]);
    await google.signInAs("one");
    await google.signInAs("two");
    updateColabSettings({ agentAccess: true });
    const other = getAccountSet("google-colab")!.accounts[1]!.id;
    let changed = false;
    google.api = async path => {
      if (!changed) {
        changed = true;
        if (mode === "pause") updateColabSettings({ agentAccess: false });
        else if (mode === "switch") await setActiveAccount("google-colab", other);
        else await google.signInAs("one");
      }
      return proAccountApi(path);
    };
    const result = await run([], () => handleColabCommand(["status", "--json"], { ...noProxy, agentDriven: () => true }));
    expect(changed).toBe(true);
    if (mode === "pause") expect(JSON.parse(result.out)).toEqual({ agentAccess: false });
    else {
      expect(result.code).not.toBe(0);
      expect(result.out).toBe("");
    }
    expect(result.out + result.err).not.toMatch(/pro_plus|@example|runtimes|T4/i);
  });

  test("local status also withholds the address after agent access is turned off", async () => {
    await run(["setup", google.writeClientFile()]);
    await google.signIn();
    let reads = 0;
    google.api = path => { reads++; return proAccountApi(path); };
    await run(["agents", "off"]);
    const result = await run([], () => handleColabCommand(["status", "--json"], { ...noProxy, agentDriven: () => true }));
    expect(JSON.parse(result.out)).toEqual({ agentAccess: false });
    expect(reads).toBe(0);
    expect((await run(["status"])).out).toContain("@example.com");
  });

  for (const damage of ["missing", "damaged"]) {
    test(`recovering a ${damage} policy keeps agents off while restoring the client and limits`, async () => {
      const original = google.writeClientFile();
      expect((await run(["setup", original])).code).toBe(0);
      await google.signIn();
      const limits = { maxRuntimes: 1, maxRuntimeMinutes: 45 };
      updateColabSettings({ agentAccess: false, limits });
      const path = join(google.home, "colab.json");
      expect(getColabStatePath()).toBe(path);
      if (damage === "missing") rmSync(path);
      else writeFileSync(path, "{");
      expect((await run(["agents", "off"])).code).not.toBe(0);
      expect((await run([], () => handleLogoutCommand(["google-colab"], noProxy))).code).toBe(0);
      expect(getCredential("google-colab")).toBeNull();
      if (damage === "damaged") rmSync(path);
      expect((await run(["agents", "off"])).code).toBe(0);
      expect((await run(["setup", original])).code).toBe(0);
      await google.signIn();
      expect(readColabState()).toMatchObject({ agentAccess: false, client: { clientId: FAKE_CLIENT_ID } });
      const request = new ManagementRequest("http://localhost/api/colab/settings", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ limits }),
      });
      const saved = await handleManagementAPI(request, new URL(request.url), { port: 10100, defaultProvider: "openai", providers: {} }, {}, "gui-session");
      expect(saved?.status).toBe(200);
      expect(readColabState()).toMatchObject({ agentAccess: false, limits });
      expect((await run(["agents", "on"])).code).toBe(0);
      expect(readColabState()).toMatchObject({ agentAccess: true, limits });
    });
  }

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
      "Agents:        may not use Google Colab. Change it with: ocx colab agents on",
    ]);
    const json = JSON.parse((await run(["status", "--json"])).out) as ColabStatus;
    expect(json).toMatchObject({ plan: "pro", problem: null, agentAccess: false });
    const loggedOut = await run([], () => handleLogoutCommand(["google-colab"], { findLiveProxy: async () => null, agentDriven: () => false }));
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

describe("ocx colab agents and stop", () => {
  test("turns the access off and on, with and without a proxy", async () => {
    expect(await run(["agents", "off"])).toMatchObject({ code: 0, out: expect.stringContaining("Agents can no longer use Google Colab.") });
    expect(readColabState().agentAccess).toBe(false);
    expect(JSON.parse((await run(["agents", "on", "--json"])).out)).toEqual({ ok: true, agentAccess: true, limits: {} });
    expect(readColabState()).toMatchObject({ agentAccess: true, client: null });
    expect((await run(["agents", "maybe"])).code).toBe(2);

    const requests: [string, string, unknown][] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      requests.push([init.method ?? "GET", new URL(url).pathname, init.body ? JSON.parse(String(init.body)) : undefined]);
      return Response.json({ ok: true, agentAccess: false, limits: { maxRuntimes: 1 } });
    }) as unknown as typeof fetch;
    expect((await run([], () => handleColabCommand(["agents", "off"], { baseUrl: "http://127.0.0.1:1", fetchImpl }))).code).toBe(0);
    expect(requests).toEqual([["PUT", "/api/colab/settings", { agentAccess: false }]]);
  });

  test("an agent cannot turn its own access on or stop saved-account runtimes", async () => {
    const paths: string[] = [];
    const deps = {
      agentDriven: () => true,
      baseUrl: "http://127.0.0.1:1",
      fetchImpl: (async (url: string, init: RequestInit = {}) => {
        paths.push(new URL(url).pathname);
        return init.method === "DELETE" ? Response.json({ ok: true, stopped: true }) :
          Response.json({ runtimes: [{ id: "ocx-active" }], savedAccountRuntimes: [{ id: "ocx-other" }] });
      }) as unknown as typeof fetch,
    };
    const command = (...args: string[]) => run([], () => handleColabCommand(args, deps));
    expect((await command("agents", "on")).err).toContain("agent_consent_required");
    expect(paths).toEqual([]);
    expect((await command("stop")).out).toBe("Stopped ocx-active.");
    expect(paths).toEqual(["/api/colab", "/api/colab/agent/runtimes/ocx-active"]);
    await command("stop", "ocx-other");
    expect(paths.at(-1)).toBe("/api/colab/agent/runtimes/ocx-other");
  });

  test("shows and stops the runtimes of a saved account that is not in use, too", async () => {
    const runtime = { id: "ocx-saved", variant: "GPU", accelerator: "T4", highMemory: false, runningJobs: 1, account: "work (w***k@example.com)" };
    const deleted: string[] = [];
    const deps = {
      agentDriven: () => false,
      baseUrl: "http://127.0.0.1:1",
      fetchImpl: (async (url: string, init: RequestInit = {}) => {
        if (init.method === "DELETE") { deleted.push(new URL(url).pathname); return Response.json({ ok: true, stopped: true }); }
        return Response.json({
          client: { source: "imported", projectNumber: null }, signIn: { state: "signed_in", email: null }, agentAccess: true, limits: {}, plan: null,
          runtimeSpecs: null, runtimes: [], jobs: [], otherRuntimes: 0, problem: null, savedAccountRuntimes: [runtime],
        });
      }) as unknown as typeof fetch,
    };
    const { out } = await run([], () => handleColabCommand(["status"], deps));
    expect(out).toContain("Other account: ocx-saved (T4, 1 running job) in work (w***k@example.com)\n               Stop them with: ocx colab stop");
    expect(await run([], () => handleColabCommand(["stop"], deps))).toMatchObject({ code: 0, out: "Stopped ocx-saved." });
    expect(deleted).toEqual(["/api/colab/runtimes/ocx-saved"]);
  });

  test("an unresolved stop is visible to the operator but never an agent stop target", async () => {
    const entries = [{ id: "ocx-retired", account: "lab" }];
    const deleted: string[] = [];
    const deps = {
      agentDriven: () => false, baseUrl: "http://127.0.0.1:1",
      fetchImpl: (async (url: string, init: RequestInit = {}) => {
        if (init.method === "DELETE") { deleted.push(new URL(url).pathname); return Response.json({ stopped: true, cleanupIncomplete: true }); }
        return Response.json({
          client: { source: "imported", projectNumber: null }, signIn: { state: "signed_in", email: null },
          agentAccess: true, limits: {}, plan: null, runtimeSpecs: null, runtimes: [], jobs: [],
          otherRuntimes: 0, problem: null, retiredRuntimes: entries, cleanupIncomplete: true,
        });
      }) as unknown as typeof fetch,
    };
    expect((await run([], () => handleColabCommand(["status"], deps))).out).toContain("ocx-retired");
    const agent = { ...deps, agentDriven: () => true };
    expect((await run([], () => handleColabCommand(["status", "--json"], agent))).out).not.toContain("ocx-retired");
    await run([], () => handleColabCommand(["stop"], agent));
    expect(deleted).toEqual([]);
    expect((await run([], () => handleColabCommand(["stop"], deps))).out).toContain("retry removing the local record");
    expect(deleted).toEqual(["/api/colab/runtimes/ocx-retired"]);
  });

  test("stops one runtime or all of them, and goes on after a failure", async () => {
    const requests: string[] = [];
    const deps = {
      agentDriven: () => false,
      baseUrl: "http://127.0.0.1:1",
      fetchImpl: (async (url: string, init: RequestInit = {}) => {
        const request = `${init.method ?? "GET"} ${new URL(url).pathname}`;
        requests.push(request);
        if (request.endsWith("/ocx-gone")) return Response.json({ error: "There is no such runtime.", code: "runtime_not_found" }, { status: 404 });
        return Response.json(request === "GET /api/colab" ? { runtimes: [{ id: "ocx-gone" }, { id: "ocx-two" }] } : { ok: true, stopped: true });
      }) as unknown as typeof fetch,
    };
    const stop = (...args: string[]) => run([], () => handleColabCommand(["stop", ...args], deps));
    expect(await stop("ocx-one")).toMatchObject({ code: 0, out: "Stopped ocx-one." });
    expect(await stop()).toMatchObject({ code: 4, out: "Stopped ocx-two.", err: expect.stringContaining("There is no such runtime.") });
    expect(requests).toEqual(["DELETE /api/colab/runtimes/ocx-one", "GET /api/colab", "DELETE /api/colab/runtimes/ocx-gone", "DELETE /api/colab/runtimes/ocx-two"]);
    const noReceipt = { ...deps, fetchImpl: (async () => Response.json({ ok: true })) as unknown as typeof fetch };
    const unconfirmed = await run([], () => handleColabCommand(["stop", "ocx-one"], noReceipt));
    expect(unconfirmed.code).not.toBe(0);
    expect(unconfirmed.out).not.toContain("Stopped");
    expect((await run(["stop"]))).toMatchObject({ code: 1, err: expect.stringContaining("ocx start") });
  });
});

describe("connecting clients", () => {
  test("an agent cannot replace or detach user-selected Colab folders", async () => {
    const { env, home, openCodexHome, dispose } = colabHome();
    const dir = join(home, ".codex");
    const file = join(dir, "config.toml");
    const owners = join(openCodexHome, "colab-client-entries.json");
    async function runChild(agent: boolean, ...args: string[]) {
      const child = Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), "colab", ...args], {
        env: agent ? { ...env, CI: "1" } : env, cwd: home, stdin: "ignore", stdout: "ignore", stderr: "pipe",
      });
      const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      return { code, error };
    }
    try {
      mkdirSync(dir);
      const chosen = join(home, "selected");
      mkdirSync(chosen);
      expect((await runChild(false, "connect", "codex", "--root", chosen)).code).toBe(0);
      const saved = () => [readFileSync(file, "utf8"), readFileSync(owners, "utf8")];
      const before = saved();
      for (const args of [["connect", "codex", "--root", home], ["disconnect", "codex"]]) {
        const denied = await runChild(true, ...args);
        expect(denied.code).not.toBe(0);
        expect(denied.error).toContain("agent_consent_required");
        expect(saved()).toEqual(before);
      }
    } finally { dispose(); }
  }, 3 * SPAWN_BUDGET_MS);

  test("connects every client found, reports each one, and disconnects them again", async () => {
    // The real command in a temporary user home: the only way a test may let it look for clients.
    const { env, home, openCodexHome, dispose } = colabHome();
    const [codex, claude] = [join(home, ".codex", "config.toml"), join(home, ".claude.json")];
    async function ocx(...args: string[]): Promise<{ code: number; out: string }> {
      const child = Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), "colab", ...args], { env, cwd: home, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
      const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      return { code, out: out.trim() };
    }
    try {
      mkdirSync(join(home, ".codex"));
      writeFileSync(codex, 'model = "x"\n');
      writeFileSync(claude, '{ "mcpServers": { "opencodex-colab": { "command": "mine" } } }');
      const connected = await ocx("connect", "--json");
      expect(connected.code).toBe(5);
      expect(JSON.parse(connected.out)).toMatchObject({ ok: false, clients: [{ id: "codex", changed: true, client: { state: "connected" } }, { id: "claude", error: { code: "foreign_entry" } }] });
      expect((await ocx("agents")).out.split("\n")).toEqual([
        "Agents may use Google Colab: no",
        `Codex: connected (${codex})`,
        `Claude Code: has another opencodex-colab entry (${claude})`,
      ]);
      // Without a name the command still tells of a client whose entry was changed.
      const text = readFileSync(codex, "utf8");
      writeFileSync(codex, text.replace('"mcp"', '"mcp", "--root", "/work"'));
      expect(await ocx("disconnect")).toMatchObject({ code: 5, out: expect.stringContaining("Codex was not changed") });
      writeFileSync(codex, `${text}\n[mcp_servers.opencodex-colab.tools.colab_run]\napproval_mode = "approve"\n`);
      expect(await ocx("disconnect")).toMatchObject({ code: 0, out: expect.stringContaining("Codex: disconnected") });
      expect(readFileSync(codex, "utf8")).toBe('model = "x"\n');
      expect(readFileSync(join(openCodexHome, "colab-client-entries.json"), "utf8")).toBe("{}\n");
    } finally { dispose(); }
  }, 4 * SPAWN_BUDGET_MS);

  test("the question after the first sign-in is asked once, and only a person answers it", async () => {
    const options = { homeDir: google.home, configDir: google.home };
    writeFileSync(join(google.home, ".claude.json"), "{}\n");
    const questions: string[] = [];
    const offer = (answer: string, canAsk = true) => run([], async () => {
      await offerColabClients({ canAsk, ask: async question => { questions.push(question); return answer; } }, options);
      return 0;
    });
    const state = () => listColabClients(options).find(client => client.id === "claude")!.state;
    const hint = (await offer("y", false)).out;
    expect(hint).toContain("ocx colab agents on");
    expect(hint).toEndWith("ocx colab connect");
    expect((await offer("n")).out).toContain("ocx colab connect");
    expect((await offer("y")).out).toBe("");
    expect(questions).toEqual([expect.stringContaining("Claude Code")]);
    expect(state()).toBe("not_connected");
    // A user who has not decided yet: Enter is the yes the question shows.
    rmSync(join(google.home, "colab-client-entries.json"));
    const installed = (await offer("")).out;
    expect(installed).toContain("Claude Code: connected");
    expect(installed).toContain("ocx colab agents on");
    expect(readColabState().agentAccess).toBe(false);
    expect(state()).toBe("connected");
  });
});
