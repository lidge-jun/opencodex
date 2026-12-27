import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { handleAccessCommand } from "../../src/cli/access";
import { handleAgentCommand } from "../../src/cli/agent";
import { handleComboCommand } from "../../src/cli/combo";
import { handleConfigCommand } from "../../src/cli/config-command";
import { handleClientIntegrationCommand, handleGrokCommand, handleClaudeInterceptCommand } from "../../src/cli/integrations";
import { handleModelsRuntimeCommand } from "../../src/cli/models-runtime";
import { handleProviderRuntimeCommand } from "../../src/cli/provider-runtime";
import { providerQuotaLine } from "../../src/cli/account-extended";
import { cmdAccount, formatAccountTable } from "../../src/cli/account";
import { handleConnectCommand } from "../../src/cli/connect";
import { CAPABILITIES, capabilityInvocation } from "../../src/cli/capabilities";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";
import { codexRestartLines, handleSystemCommand } from "../../src/cli/system-command";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

type Recorded = { path: string; method: string; body: unknown };
const servers: Array<ReturnType<typeof Bun.serve>> = [];

describe("ocx system codex-restart confirmation", () => {
  test("names the desktop interruption before any unconfirmed request", async () => {
    const { requests, deps } = fakeRuntime();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await handleSystemCommand(["codex-restart"], deps)).toBe(2);
      expect(requests).toHaveLength(0);
      const warning = errors.mock.calls.flat().join(" ");
      expect(warning).toContain("requires --yes");
      expect(warning).toContain("restarts the Codex app-servers");
      expect(warning).toContain("model picker predates the current catalog");
      expect(warning).toContain("fully quits and relaunches the Codex desktop app");
      expect(warning).toContain("unsaved composer drafts");
      expect(warning).toContain("model-picker selections");
      expect(warning).toContain("pending approval prompts");
    } finally { errors.mockRestore(); }
  });

  test.each([false, true])("preserves requested versus completed outcomes (json=%s)", async wantsJson => {
    // A skipped Desktop outcome must survive JSON output; this fixture cannot restart processes.
    const result = { success: true, code: "nothing_running", requested: [], stopped: [],
      desktopApp: { attempted: false, relaunch: "skipped", reason: "self_ancestry" } };
    const { requests, deps } = fakeRuntime(() => result);
    const output = spyOn(console, "log").mockImplementation(() => {});
    try {
      const argv = ["codex-restart", "--yes", ...(wantsJson ? ["--json"] : [])];
      expect(await handleSystemCommand(argv, deps)).toBe(0);
      expect(requests).toEqual([{ path: "/api/system/codex-restart", method: "POST", body: null }]);
      const text = output.mock.calls.flat().join("\n");
      if (wantsJson) expect(JSON.parse(text)).toEqual(result);
      else {
        expect(text).toContain("No Codex app-server needed stopping.");
        expect(text).toContain("The Codex desktop app was not restarted (self_ancestry).");
        expect(text).not.toContain("relaunched");
      }
    } finally { output.mockRestore(); }
  });

  test.each([
    [0, { success: true, code: "enumeration_unavailable" }],
    [0, { success: false, code: "partially_stopped" }],
    [1, { success: true, code: "enumeration_unavailable", sshAppServer: "unverified" }],
    [1, { success: true, code: "enumeration_unavailable", sshAppServer: "restarted" }],
    [1, { success: false, code: "partially_stopped", sshAppServer: "replacement_unverified" }],
  ] as const)("reports exit %i for %j", async (exitCode, result) => {
    const { deps } = fakeRuntime(() => result);
    const output = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleSystemCommand(["codex-restart", "--yes"], deps)).toBe(exitCode);
    } finally { output.mockRestore(); }
  });

  test.each([
    [{ code: "stopped", stopped: [1, 2], desktopApp: { attempted: false, relaunch: "skipped", reason: "picker_current" } },
      ["Stopped 2 Codex app-server(s)", "left running", "unsaved drafts and pending approvals were kept"], ["may have been lost"]],
    [{ code: "stopped", stopped: [1], desktopApp: { attempted: true, relaunch: "started", stopped: [9], surviving: [], pickerState: "stale" } },
      ["quit and relaunched", "predated the current catalog", "may have been lost"], ["left running", "could not be confirmed"]],
    [{ code: "stopped", stopped: [1], desktopApp: { attempted: true, relaunch: "started", stopped: [9], surviving: [], pickerState: "unknown" } },
      ["quit and relaunched", "could not be confirmed current", "may have been lost"], ["predated"]],
    [{ code: "stopped", stopped: [1], desktopApp: { attempted: true, relaunch: "started", stopped: [9], surviving: [] } },
      ["quit and relaunched", "could not be confirmed current"], ["predated"]],
    [{ code: "nothing_running", stopped: [], desktopApp: { attempted: true, relaunch: "skipped", reason: "relaunch_failed" } },
      ["restart did not complete (relaunch_failed)", "may have been lost"], ["left running"]],
    [{ code: "enumeration_unavailable", stopped: [], desktopApp: { attempted: false, relaunch: "skipped", reason: "no_targets" } },
      ["Could not list Codex app-servers", "is not running"], ["may have been lost"]],
  ])("reports whether unsaved desktop state survived (%#)", (result, present, absent) => {
    const text = codexRestartLines(result).join("\n");
    for (const fragment of present) expect(text).toContain(fragment);
    for (const fragment of absent) expect(text).not.toContain(fragment);
  });
});

describe("ocx system settings desktop switches", () => {
  test("persists the explicit boolean through the shared settings endpoint", async () => {
    const { requests, deps } = fakeRuntime((_req, body) => ({ ok: true, ...body }));
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleSystemCommand(["settings", "--client-compaction", "on"], deps)).toBe(0);
      expect(requests).toEqual([{
        path: "/api/settings",
        method: "PUT",
        body: { codexClientCompaction: true },
      }]);
    } finally {
      logSpy.mockRestore();
    }
  });

  test("prints stored and effective state, a deferred apply, and the auth-source consequence", async () => {
    const { deps } = fakeRuntime(() => ({
      ok: true,
      codexDesktopAuthless: true,
      codexDesktopSwitches: {
        codexDesktopAuthless: {
          stored: true,
          effective: false,
          inertReason: "non_loopback_bind_requires_admission_token",
        },
        codexClientCompaction: { stored: false, effective: false },
        apply: {
          applied: false,
          reason: "write_lock_busy",
          retryable: true,
          detail: "another Codex config writer owns the lock",
        },
        authSource: {
          presentsCodexAccount: true,
          summary: "The Codex app will require its own account sign-in.",
        },
      },
    }));
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleSystemCommand(["settings", "--desktop-authless", "on"], deps)).toBe(0);
      const output = logSpy.mock.calls.flat().join("\n");
      expect(output).toContain("Codex desktop authless: stored on.");
      expect(output).toContain("Codex desktop authless: effective off because a non-loopback bind requires an admission token");
      expect(output).toContain("Codex config: ~/.codex/config.toml was not rewritten because the Codex config write lock is busy.");
      expect(output).toContain("Details: another Codex config writer owns the lock");
      expect(output).toContain("Run 'ocx sync' to apply the stored settings.");
      expect(output).toContain("Auth source: The Codex app will require its own account sign-in.");
    } finally {
      logSpy.mockRestore();
    }
  });

  test("reports a saved client-compaction switch whose history preflight refused application", async () => {
    const { deps } = fakeRuntime(() => ({
      ok: true,
      codexDesktopSwitches: {
        codexClientCompaction: { stored: true, effective: true },
        apply: { applied: false, reason: "injection_refused", retryable: false,
          detail: "history_paginated_openai_provider_locked" },
        authSource: { summary: "Codex sign-in is required." },
      },
    }));
    const output = spyOn(console, "log").mockImplementation(() => {});
    try {
      await handleSystemCommand(["settings", "--client-compaction", "on"], deps);
      const text = output.mock.calls.flat().join("\n");
      expect(text).toContain("Codex client compaction: stored on.");
      expect(text).toContain("history_paginated_openai_provider_locked");
      expect(text).not.toContain("effective on.");
      expect(text).not.toContain("Run 'ocx sync'");
    } finally {
      output.mockRestore();
    }
  });

  test("prints a completed inline apply and the authless identity consequence", async () => {
    const { deps } = fakeRuntime(() => ({
      ok: true,
      codexDesktopAuthless: true,
      codexDesktopSwitches: {
        codexDesktopAuthless: { stored: true, effective: true },
        codexClientCompaction: { stored: false, effective: false },
        apply: { applied: true },
        authSource: {
          presentsCodexAccount: false,
          summary: "The Codex app will not require its own account sign-in.",
        },
      },
    }));
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleSystemCommand(["settings", "--desktop-authless", "on"], deps)).toBe(0);
      const output = logSpy.mock.calls.flat().join("\n");
      expect(output).toContain("Codex desktop authless: stored on.");
      expect(output).toContain("Codex desktop authless: effective on.");
      expect(output).toContain("Codex config: ~/.codex/config.toml was rewritten.");
      expect(output).toContain("Auth source: The Codex app will not require its own account sign-in.");
    } finally {
      logSpy.mockRestore();
    }
  });

  test("reports externally owned switch and authentication state without claiming a rewrite", async () => {
    const { deps } = fakeRuntime(() => ({
      ok: true,
      codexDesktopSwitches: {
        codexDesktopAuthless: { stored: true, effective: null },
        codexClientCompaction: { stored: false, effective: null },
        apply: { applied: false, reason: "external_provider", retryable: false },
        authSource: {
          presentsCodexAccount: null,
          summary: "An external model provider owns Codex sign-in behavior; its account requirement was not changed.",
        },
      },
    }));
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleSystemCommand(["settings", "--desktop-authless", "on"], deps)).toBe(0);
      const output = logSpy.mock.calls.flat().join("\n");
      expect(output).toContain("effective state is controlled by the external model provider");
      expect(output).toContain("was not rewritten because an external model provider owns config.toml");
      expect(output).toContain("Auth source: An external model provider owns Codex sign-in behavior");
      expect(output).not.toContain("was rewritten.");
      expect(output).not.toContain("ocx sync");
    } finally {
      logSpy.mockRestore();
    }
  });

  test("keeps the legacy success line when an older server omits the switch report", async () => {
    const { deps } = fakeRuntime((_req, body) => ({ ok: true, ...body }));
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleSystemCommand(["settings", "--desktop-authless", "on"], deps)).toBe(0);
      expect(logSpy.mock.calls.flat().join("\n")).toBe("System settings updated.");
    } finally {
      logSpy.mockRestore();
    }
  });

  test("reports undetermined ownership without claiming external control", async () => {
    const { deps } = fakeRuntime(() => ({
      ok: true,
      codexDesktopSwitches: {
        codexDesktopAuthless: { stored: true, effective: null },
        codexClientCompaction: { stored: false, effective: null },
        apply: {
          applied: false,
          reason: "ownership_undetermined",
          retryable: true,
          detail: "config.toml ownership could not be determined: EACCES",
        },
        authSource: {
          presentsCodexAccount: null,
          summary: "Whether the Codex app requires its own account sign-in is undetermined; config.toml ownership could not be read.",
        },
      },
    }));
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleSystemCommand(["settings", "--desktop-authless", "on"], deps)).toBe(0);
      const output = logSpy.mock.calls.flat().join("\n");
      expect(output).toContain("effective state could not be determined");
      expect(output).toContain("was not rewritten because config.toml ownership could not be determined");
      expect(output).toContain("Auth source: Whether the Codex app requires its own account sign-in is undetermined");
      expect(output).not.toContain("controlled by the external model provider");
      // Observation can recover while integration stays disabled; sync cannot inject then.
      expect(output).not.toContain("ocx sync");
      expect(output).toContain("ocx system settings --json");
      expect(output).toContain("Resolve the reported config.toml read error");
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe("ocx agent sidecar --list (#2188)", () => {
  test("web --list prints the server's webSearchModels — the GUI's exact list", async () => {
    const { requests, deps } = fakeRuntime(req => {
      const url = new URL(req.url);
      if (url.pathname === "/api/sidecar-settings" && req.method === "GET") {
        return {
          webSearchModels: [
            { value: "gpt-5.6-luna", label: "gpt-5.6-luna", model: "gpt-5.6-luna", backend: "openai", authSlot: true },
            { value: "gpt-5.6-terra", label: "gpt-5.6-terra", model: "gpt-5.6-terra", backend: "openai" },
          ],
          visionModels: [],
        };
      }
      return undefined;
    });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = await handleAgentCommand(["sidecar", "web", "--list"], deps);
      expect(code).toBe(0);
      // Read-only: exactly one GET of the settings route, never a PUT.
      expect(requests).toHaveLength(1);
      expect(requests[0]!.method).toBe("GET");
      expect(requests[0]!.path).toBe("/api/sidecar-settings");
      const out = logSpy.mock.calls.map(call => String(call[0])).join("\n");
      expect(out).toContain("gpt-5.6-luna [openai] (auth slot)");
      expect(out).toContain("gpt-5.6-terra [openai]");
    } finally {
      logSpy.mockRestore();
    }
  });

  test("--list combined with a write flag is a usage error, not a silent ignore", async () => {
    const { requests, deps } = fakeRuntime();
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const code = await handleAgentCommand(["sidecar", "web", "--list", "--model", "x"], deps);
      expect(code).toBe(2);
      expect(requests).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("web --model persists the exact backend/model pair offered by the server", async () => {
    const { requests, deps } = fakeRuntime((req, body) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/sidecar-settings" && req.method === "GET") {
        return {
          webSearch: { model: "gpt-5.6-luna", backend: "openai" },
          webSearchModels: [
            { value: "claude-haiku-4-5", label: "claude-haiku-4-5", model: "claude-haiku-4-5", backend: "anthropic", authSlot: true },
          ],
          visionModels: [],
        };
      }
      if (url.pathname === "/api/sidecar-settings" && req.method === "PUT") {
        return { ok: true, saved: body };
      }
      return undefined;
    });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleAgentCommand(["sidecar", "web", "--model", "claude-haiku-4-5"], deps)).toBe(0);
      expect(requests).toEqual([
        { path: "/api/sidecar-settings", method: "GET", body: null },
        {
          path: "/api/sidecar-settings",
          method: "PUT",
          body: { webSearch: { model: "claude-haiku-4-5", backend: "anthropic" } },
        },
      ]);
    } finally {
      logSpy.mockRestore();
    }
  });

  test("web --model preserves an explicit backend clear", async () => {
    const { requests, deps } = fakeRuntime((req, body) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/sidecar-settings" && req.method === "GET") {
        return {
          webSearchModels: [
            { value: "gpt-5.6-luna", label: "gpt-5.6-luna", model: "gpt-5.6-luna", backend: "openai" },
          ],
          visionModels: [],
        };
      }
      if (url.pathname === "/api/sidecar-settings" && req.method === "PUT") {
        return { ok: true, saved: body };
      }
      return undefined;
    });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleAgentCommand([
        "sidecar", "web", "--model", "gpt-5.6-luna", "--backend", "-",
      ], deps)).toBe(0);
      expect(requests).toEqual([
        { path: "/api/sidecar-settings", method: "GET", body: null },
        {
          path: "/api/sidecar-settings",
          method: "PUT",
          body: { webSearch: { model: "gpt-5.6-luna", backend: null } },
        },
      ]);
    } finally {
      logSpy.mockRestore();
    }
  });

  test("web --model surfaces the server's backend/model pair rejection", async () => {
    const { requests, deps } = fakeRuntime(req => {
      const url = new URL(req.url);
      if (req.method === "GET") {
        return {
          webSearchModels: [
            { value: "claude-haiku-4-5", label: "claude-haiku-4-5", model: "claude-haiku-4-5", backend: "anthropic" },
          ],
          visionModels: [],
        };
      }
      if (req.method === "PUT") {
        return Response.json({ error: 'webSearch.model: backend/model pair "anthropic/claude-haiku-4-5" is not a web-search sidecar candidate' }, { status: 400 });
      }
      return undefined;
    });
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await handleAgentCommand(["sidecar", "web", "--model", "claude-haiku-4-5"], deps)).toBe(1);
      expect(requests.map(request => request.method)).toEqual(["GET", "PUT"]);
      expect(errorSpy.mock.calls.map(call => String(call[0])).join("\n")).toContain(
        'backend/model pair "anthropic/claude-haiku-4-5"',
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("vision --list prints visionModels with backend tags; empty set names the reason", async () => {
    const { deps } = fakeRuntime(req => {
      const url = new URL(req.url);
      if (url.pathname === "/api/sidecar-settings" && req.method === "GET") {
        return { webSearchModels: [], visionModels: [{ value: "claude-haiku-4-5", label: "claude-haiku-4-5", backend: "anthropic", baseline: true }] };
      }
      return undefined;
    });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleAgentCommand(["sidecar", "vision", "--list"], deps)).toBe(0);
      const visionOut = logSpy.mock.calls.map(call => String(call[0])).join("\n");
      expect(visionOut).toContain("claude-haiku-4-5 [anthropic] (baseline)");
      logSpy.mockClear();
      expect(await handleAgentCommand(["sidecar", "web", "--list"], deps)).toBe(0);
      const webOut = logSpy.mock.calls.map(call => String(call[0])).join("\n");
      expect(webOut).toContain("no runnable web-search sidecar models");
    } finally {
      logSpy.mockRestore();
    }
  });

  test("web --enabled off stores the switch and reports the Codex-side write in the Desktop switches' words", async () => {
    const { requests, deps } = fakeRuntime((req, body) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/sidecar-settings" && req.method === "PUT") {
        expect(body).toEqual({ webSearch: { enabled: false } });
        return {
          ok: true,
          webSearch: { enabled: false },
          // The route reports the injection it ran; a refusal has to read like every other one.
          codexWebSearch: {
            applied: false,
            reason: "write_lock_busy",
            retryable: true,
            detail: "another Codex config writer owns the lock",
          },
        };
      }
      return undefined;
    });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleAgentCommand(["sidecar", "web", "--enabled", "off"], deps)).toBe(0);
      expect(requests).toEqual([
        { path: "/api/sidecar-settings", method: "PUT", body: { webSearch: { enabled: false } } },
      ]);
      const out = logSpy.mock.calls.map(call => String(call[0])).join("\n");
      expect(out).toContain("web sidecar settings updated.");
      expect(out).toContain("Codex config: ~/.codex/config.toml was not rewritten because the Codex config write lock is busy.");
      expect(out).toContain("Details: another Codex config writer owns the lock");
      expect(out).toContain("Run 'ocx sync' to apply the stored settings.");
      // The internal reason code stays out of the human line.
      expect(out).not.toContain("write_lock_busy");
    } finally {
      logSpy.mockRestore();
    }
  });

  test("a report the server did not treat as a switch move adds no Codex line", async () => {
    const { deps } = fakeRuntime((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/sidecar-settings" && req.method === "PUT") {
        return { ok: true, webSearch: { enabled: false }, codexWebSearch: { applied: false, reason: "not_requested", retryable: false } };
      }
      return undefined;
    });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleAgentCommand(["sidecar", "web", "--enabled", "off"], deps)).toBe(0);
      const out = logSpy.mock.calls.map(call => String(call[0])).join("\n");
      expect(out).toBe("web sidecar settings updated.");
    } finally {
      logSpy.mockRestore();
    }
  });

  test("an externally owned Codex config gets no 'ocx sync' retry advice", async () => {
    const { deps } = fakeRuntime((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/sidecar-settings" && req.method === "PUT") {
        return {
          ok: true,
          webSearch: { enabled: false },
          codexWebSearch: {
            applied: false,
            reason: "external_provider",
            retryable: false,
            detail: 'config.toml selects the external model_provider "custom".',
          },
        };
      }
      return undefined;
    });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleAgentCommand(["sidecar", "web", "--enabled", "off"], deps)).toBe(0);
      const out = logSpy.mock.calls.map(call => String(call[0])).join("\n");
      expect(out).toContain("was not rewritten because an external model provider owns config.toml");
      expect(out).not.toContain("ocx sync");
    } finally {
      logSpy.mockRestore();
    }
  });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.stop(true)));
  process.exitCode = 0;
});

function fakeRuntime(responder?: (req: Request, body: unknown) => unknown) {
  const requests: Recorded[] = [];
  const server = Bun.serve({
    // Bind the exact address the CLI dials (#7416). A wildcard bind lets another process on a
    // loaded host bind 127.0.0.1 on the same port; it then receives this fake's requests, and a
    // real proxy there answers the management call with 404.
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "GET" ? null : await req.json().catch(() => null);
      requests.push({ path: `${url.pathname}${url.search}`, method: req.method, body });
      const custom = responder?.(req, body);
      if (custom instanceof Response) return custom;
      if (custom !== undefined) return Response.json(custom);
      if (req.method === "PATCH" && url.pathname === "/api/providers") return Response.json({ success: true, name: url.searchParams.get("name"), disabled: false, hasApiKey: false, catalogRefresh: null });
      if (req.method === "PUT" && url.pathname === "/api/combos") {
        const saved = body as { id: string; combo: Record<string, unknown> };
        const combo = Object.fromEntries(Object.entries(saved.combo).filter(([key, value]) => value !== null || key === "defaultEffort"));
        return Response.json({ success: true, id: saved.id, model: typeof combo.alias === "string" && combo.alias.trim() ? combo.alias.trim() : `combo/${saved.id}`, combo,
          catalogRefresh: { status: "committed", changed: true, degraded: false, notices: [] } });
      }
      return Response.json({ ok: true });
    },
  });
  servers.push(server);
  return { requests, deps: { baseUrl: `http://127.0.0.1:${server.port}` } };
}

function sourceFiles(root: string): string[] {
  return readdirSync(root).flatMap(name => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : /\.[jt]sx?$/.test(name) ? [path] : [];
  });
}

describe("headless GUI parity CLI", () => {
  test("every GUI management endpoint belongs to a documented CLI resource", () => {
    const guiRoot = repoPath("gui", "src");
    const endpoints = new Set<string>();
    for (const path of sourceFiles(guiRoot)) {
      const source = readFileSync(path, "utf8");
      for (const match of source.matchAll(/\/api\/[A-Za-z0-9_./-]+/g)) {
        endpoints.add(match[0].replace(/\.+$/, "").replace(/\/$/, ""));
      }
    }
    const coverage: Array<[string, string]> = [
      ["/api/claude-code", "ocx claude config"],
      ["/api/claude-desktop", "ocx claude desktop"],
      ["/api/claude/", "ocx observe"],
      ["/api/codex-auth", "ocx account"],
      // GUI-only affordance: starring the repo from the sidebar. There is deliberately
      // no CLI mirror — the headless surface has nothing to gain from a one-click
      // social action, and inventing `ocx github star` would be a command nobody asked
      // for. Listed here so the parity sweep stays exhaustive rather than silently
      // skipping the endpoint.
      ["/api/github/star", "(none — GUI-only)"],
      // Starting Orca and configuring its next launch require the local GUI session.
      ["/api/orca/route", "(none — local dashboard launch preference)"],
      ["/api/orca/launch", "(none — local dashboard app launch)"],
      ["/api/antigravity-acp/accounts", "ocx account agy"],
      ["/api/oauth/accounts/probe", "ocx account probe"],
      ["/api/oauth", "ocx account"],
      // The unified pool-settings route (#695 wp5c). One path answers for every pool
      // kind, and `ocx account strategy` / `ocx account sticky` / `ocx account auto-switch`
      // are what drive it headlessly — they declare it in src/cli/capabilities.ts rather
      // than the retired per-namespace paths.
      ["/api/pool/settings", "ocx account strategy/sticky/auto-switch"],
      ["/api/accounts/events", "(none — dashboard invalidation; ocx account reads current selection)"],
      ["/api/providers/keys", "ocx account"],
      ["/api/providers", "ocx provider"],
      ["/api/provider-", "ocx provider/models"],
      ["/api/selected-models", "ocx models"],
      ["/api/custom-models", "ocx models"],
      ["/api/model-discovery/refresh", "ocx models discover"],
      ["/api/model", "ocx models"],
      // Forcing a public price-list refresh is a dashboard button. The route registry records
      // the CLI verb as owed (deferred-verb, owner structure/pricing.md).
      ["/api/pricing/refresh", "(none — GUI price-list refresh; CLI verb deferred in the route registry)"],
      ["/api/combos", "ocx combo"],
      ["/api/client-config", "ocx export"],
      ["/api/client-integrations", "ocx integration client"],
      // Antigravity app and agy CLI: status, connect and disconnect are
      // `ocx connect antigravity|agy [status]` and `ocx disconnect antigravity|agy`.
      ["/api/gateway-clients", "ocx connect/disconnect antigravity|agy"],
      ["/api/codex-agent-roles", "ocx agent roles"],
      // #2463: both read and write reach the CLI. `ocx alias list` reads /api/aliases,
      // `ocx alias defaults` writes /api/default-aliases, and the per-provider writes sit
      // under /api/providers/:name/alias, already covered by the /api/providers prefix.
      ["/api/aliases", "ocx alias"],
      ["/api/default-aliases", "ocx alias defaults"],
      // GUI-only for now: the overview card switches for Claude Code and Grok.
      // Their effect is already reachable from the CLI by other names —
      // `ocx grok apply` regenerates the fence and `ocx stop` strips it, and
      // the Claude flag flips through `ocx claude config` — so a dedicated
      // `ocx integration native` verb would duplicate existing commands rather
      // than add a capability. Listed so the sweep stays exhaustive.
      ["/api/claude-intercept/start", "ocx claude intercept start"],
      ["/api/native-integrations", "(none — GUI-only)"],
      // #3417: the dashboard's native main login disclosure reads and writes the same
      // routes as `ocx account main` — list/doctor, register, switch and recover — so the
      // GUI surface adds no endpoint the headless CLI cannot already reach.
      ["/api/native-main-profiles", "ocx account main"],
      ["/api/debug", "ocx debug/observe"],
      ["/api/diagnostics", "ocx system"],
      ["/api/effort", "ocx agent"],
      ["/api/grok", "ocx grok"],
      ["/api/injection", "ocx agent"],
      ["/api/keys", "ocx access"],
      ["/api/keys/rotate", "ocx access key rotate"],
      ["/api/keys/rotate/commit", "ocx access key rotate commit"],
      ["/api/machine", "ocx connect/status/sync/disconnect"],
      ["/api/session/logout", "(none — GUI current-session logout)"],
      ["/api/session/remember", "(none — GUI remembered-device exchange; the CLI holds no browser cookie jar)"],
      ["/api/logs", "ocx observe"],
      ["/api/lab", "ocx lab"],
      ["/api/config", "ocx config"],
      ["/api/advisor", "ocx advisor"],
      ["/api/companion", "ocx companion"],
      // The client machine plane. These are served by the connected client's own loopback
      // listener rather than the hub, and each one mirrors a connect-family command:
      // status/clients -> `ocx connect status`, sync -> `ocx sync`, shim -> the client
      // integration commands, disconnect -> `ocx disconnect`. hub-relay is the fixed-target
      // relay those same commands use to reach the hub, so it has no separate CLI verb of
      // its own — it is the transport selected by `--management-transport relay`.
      ["/api/machine", "ocx connect/disconnect/sync"],
      // The prompt composer is a GUI-first surface: it reads Codex's own layer
      // inventory and writes one config key. There is no headless equivalent
      // today, and claiming one would be worse than saying so here.
      ["/api/codex-prompt", "(none — GUI prompt-layer surface; keys live in config.toml)"],
      ["/api/combo-suggestions", "(none — Combos suggestions require a dashboard session)"],
      // The opt-in Session Inspector (#9681) is inspected interactively; its routes are gui-only in the registry.
      ["/api/session-inspector", "(none — Session Inspector captures are read in the dashboard)"],
      // Claude reset grants: reading is an owed CLI verb (deferred-verb in the route
      // registry) and spending is dashboard-session-only by design.
      ["/api/anthropic/reset-grants", "(none — GUI reset-grant dialog; spend requires a dashboard session)"],
      // The registry records read-only status as an owed CLI verb; trust, launch,
      // settings and the account-wide trial intentionally require local GUI consent.
      ["/api/codex/desktop-compatibility", "(none — local GUI confirmation; status CLI deferred in clients/codex-desktop.md)"],
      ["/api/protocols", "ocx api protocols/explain/policy"],
      ["/api/settings", "ocx system"],
      ["/api/native-reasoning-retention", "(none — dedicated live CLI deferred; local policy via ocx config)"],
      ["/api/workflow-budget/settings", "(none — dedicated live CLI deferred; local ceilings via ocx config)"],
      // Routing Intelligence (RI-04..RI-10): profiles + dry-run are mirrored by
      // `ocx route policy`. Analytics is GUI-first for now; the same request
      // history remains available through observe/index tooling.
      ["/api/routing-profiles", "ocx route policy"],
      ["/api/fallback", "ocx fallback"],
      ["/api/routing-analytics", "(none — GUI analytics surface; history via ocx observe/logs)"],
      // Catch-up 010: the read-only Connections view; its CLI verb is a deferred-verb owned by 020.
      ["/api/connections", "(none — read-only Connections view; CLI verb deferred in clients/connections.md)"],
      // Remote Workspace is one product family in both surfaces. The current CLI owns
      // executor pairing, presence, and local status; Hub/device/session inspection is
      // intentionally dashboard-only until the deferred Hub-status verbs documented in
      // the management route registry land. Naming the family here does not claim those
      // local and Hub status payloads are equivalent.
      ["/api/remote-workspace", "ocx remote-workspace"],
      // Remote Link: status and revoke are `ocx link status|revoke`. Candidates, probe, host
      // confirmation, and apply are the dashboard's guided pairing; the headless route is
      // `ocx link port|issue` plus `ocx connect --link`, which the apply flow drives over SSH.
      ["/api/link", "ocx link"],
      ["/api/shadow", "ocx models"],
      ["/api/auto-review-settings", "ocx models auto-review"],
      ["/api/sidecar", "ocx agent"],
      ["/api/startup", "ocx system"],
      ["/api/stop", "ocx stop"],
      ["/api/storage", "ocx observe"],
      ["/api/subagent", "ocx agent"],
      ["/api/sync", "ocx system sync"],
      ["/api/system", "ocx observe/system"],
      // Telemetry: status, enable and disable are `ocx telemetry`. The GUI's consent
      // write (`PUT /api/telemetry`) is dashboard-session-only by design (an agent must not answer).
      ["/api/telemetry", "ocx telemetry"],
      ["/api/unified-quotas", "ocx provider quota / ocx account"],
      ["/api/update", "ocx system update"],
      ["/api/usage", "ocx observe usage"],
      ["/api/v2", "ocx v2/agent"],
      ["/api/windows-tray", "ocx tray"],
    ];
    // These commands share local owners with the GUI routes; declaring HTTP routes
    // on the capabilities would falsely claim the CLI sends management requests.
    // Resolve real capability declarations and require their documented counterpart.
    for (const [resource, verb, mutates] of [
      ["/api/codex/cli-update/plan", "plan", false],
      ["/api/codex/cli-update/apply", "apply", true],
      ["/api/codex/cli-update/jobs", "status", false],
    ] as const) {
      const capability = CAPABILITIES.find(cap => cap.command.join(" ") === `system codex-cli-update ${verb}`);
      expect(capability, resource).toBeDefined();
      expect(capability!.mutates).toBe(mutates);
      expect(capability!.details?.some(detail => detail.includes(resource)), resource).toBe(true);
      coverage.push([resource, capabilityInvocation(capability!)]);
    }
    const uncovered = [...endpoints].filter(endpoint => !coverage.some(([prefix]) => endpoint === prefix || endpoint.startsWith(prefix)));
    expect(uncovered).toEqual([]);
  });

  test("the Orca dashboard actions stay session-only and have no headless launcher", () => {
    const orca = MANAGEMENT_ROUTES.filter(route => route.path.startsWith("/api/orca/"));
    expect(orca.map(r => [r.method, r.path, r.exempt?.reason]).sort()).toEqual([
      ["GET", "/api/orca/route", "session-only"],
      ["POST", "/api/orca/launch", "session-only"],
      ["PUT", "/api/orca/route", "session-only"],
    ]);
    expect(CAPABILITIES.some(cap => cap.routes?.some(route => route.path.startsWith("/api/orca/")))).toBe(false);
  });

  test("provider edit reuses the management provider patch", async () => {
    const runtime = fakeRuntime();
    const code = await handleProviderRuntimeCommand("edit", [
      "ark", "--base-url", "https://example.test/v1", "--api-key-transport", "bearer", "--enabled", "off", "--live-models", "on", "--json",
    ], runtime.deps);
    expect(code).toBe(0);
    expect(runtime.requests).toEqual([{
      path: "/api/providers?name=ark",
      method: "PATCH",
      body: { baseUrl: "https://example.test/v1", apiKeyTransport: "bearer", disabled: true, liveModels: true },
    }]);
  });

  test("account probe routes one alias or the entire Antigravity roster through management", async () => {
    const body = { provider: "google-antigravity" };
    const receipt = { provider: body.provider, results: [{ accountId: "acct1", status: "permission_denied", httpStatus: 403, reason: "PERMISSION_DENIED", message: null }] };
    const runtime = fakeRuntime(req => req.method === "GET" ? { accounts: [{ id: "acct1", alias: "Work" }] } : receipt);
    const logs = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await cmdAccount(["probe", body.provider, "work", "--json"], runtime.deps)).toBe(0);
      expect(JSON.parse(String(logs.mock.calls[0]?.[0]))).toEqual(receipt);
      expect(await cmdAccount(["probe", body.provider], runtime.deps)).toBe(0);
      expect(String(logs.mock.calls[1]?.[0])).toContain("HTTP 403 · PERMISSION_DENIED");
      expect(runtime.requests).toEqual([
        { method: "GET", path: "/api/oauth/accounts?provider=google-antigravity", body: null },
        { method: "POST", path: "/api/oauth/accounts/probe", body: { ...body, accountId: "acct1" } },
        { method: "POST", path: "/api/oauth/accounts/probe", body },
      ]);
    } finally { logs.mockRestore(); }
  });

  test("unsupported providers and ambiguous aliases never send a probe", async () => {
    const runtime = fakeRuntime(() => ({ accounts: [{ id: "acct1", alias: "work" }, { id: "acct2", alias: "Work" }] }));
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await cmdAccount(["probe", "anthropic"], runtime.deps)).toBe(1);
      expect(runtime.requests).toEqual([]);
      expect(await cmdAccount(["probe", "google-antigravity", "work"], runtime.deps)).toBe(1);
      expect(runtime.requests.map(request => request.method)).toEqual(["GET"]);
    } finally { errors.mockRestore(); }
  });

  test.each(["on", "off"])("provider edit --xai-chat %s shares the GUI wire selector", async value => {
    const runtime = fakeRuntime();
    expect(await handleProviderRuntimeCommand("edit", ["xai", "--xai-chat", value, "--json"], runtime.deps)).toBe(0);
    expect(runtime.requests).toEqual([{
      path: "/api/providers?name=xai", method: "PATCH", body: { xaiResponsesOptIn: value === "off" },
    }]);
  });

  test.each([
    ["xai", "--xai-chat", "maybe"], ["xai", "--xai-chat"], ["other", "--xai-chat", "on"],
  ])("invalid xAI wire option %j makes no request", async (...args) => {
    const runtime = fakeRuntime();
    expect(await handleProviderRuntimeCommand("edit", args, runtime.deps)).toBe(2);
    expect(runtime.requests).toHaveLength(0);
  });

  test("provider edit sends only validated Copilot context tiers", async () => {
    const { requests, deps } = fakeRuntime();
    expect(await handleProviderRuntimeCommand("edit", ["github-copilot", "--model-context-tier", "gpt-5.6-luna=long_context", "--model-context-tier", "gpt-5.5=default"], deps)).toBe(0);
    expect(requests).toEqual([{ path: "/api/providers?name=github-copilot", method: "PATCH",
      body: { modelContextTiers: { "gpt-5.6-luna": "long_context", "gpt-5.5": "default" } } }]);
    expect(await handleProviderRuntimeCommand("edit", ["github-copilot", "--model-context-tier", "gpt-5.5=wide"], deps)).toBe(2);
    expect(await handleProviderRuntimeCommand("edit", ["openai", "--model-context-tier", "gpt-5.5=default"], deps)).toBe(2);
    expect(requests).toHaveLength(1);
  });

  test("provider edit --headers sends the parsed block and - clears it", async () => {
    const runtime = fakeRuntime();
    const code = await handleProviderRuntimeCommand("edit", [
      "agw", "--headers", '{"x-app":"cli","anthropic-version":"2023-06-01"}', "--json",
    ], runtime.deps);
    expect(code).toBe(0);
    expect(runtime.requests).toEqual([{
      path: "/api/providers?name=agw",
      method: "PATCH",
      body: { headers: { "x-app": "cli", "anthropic-version": "2023-06-01" } },
    }]);

    const clearRuntime = fakeRuntime();
    const clearCode = await handleProviderRuntimeCommand("edit", ["agw", "--headers", "-", "--json"], clearRuntime.deps);
    expect(clearCode).toBe(0);
    expect(clearRuntime.requests[0]?.body).toEqual({ headers: null });
  });

  test("provider keychain status/store/restore drive /api/providers/keychain", async () => {
    const status = fakeRuntime();
    expect(await handleProviderRuntimeCommand("keychain", ["relay", "--json"], status.deps)).toBe(0);
    expect(status.requests[0]).toMatchObject({ path: "/api/providers/keychain?name=relay" });

    const store = fakeRuntime();
    expect(await handleProviderRuntimeCommand("keychain", ["relay", "store", "--json"], store.deps)).toBe(0);
    expect(store.requests[0]).toMatchObject({ path: "/api/providers/keychain", method: "POST", body: { name: "relay", action: "store" } });

    const bad = fakeRuntime();
    expect(await handleProviderRuntimeCommand("keychain", ["relay", "explode"], bad.deps)).toBe(2);
    expect(bad.requests).toEqual([]);
  });

  test("provider edit --retain-models sends the csv list and - clears it", async () => {
    const runtime = fakeRuntime();
    const code = await handleProviderRuntimeCommand("edit", [
      "agw", "--retain-models", " gemini-3.7-flash, other-id ,gemini-3.7-flash", "--json",
    ], runtime.deps);
    expect(code).toBe(0);
    expect(runtime.requests).toEqual([{
      path: "/api/providers?name=agw",
      method: "PATCH",
      body: { retainModels: ["gemini-3.7-flash", "other-id"] },
    }]);

    const clearRuntime = fakeRuntime();
    const clearCode = await handleProviderRuntimeCommand("edit", ["agw", "--retain-models", "-", "--json"], clearRuntime.deps);
    expect(clearCode).toBe(0);
    expect(clearRuntime.requests[0]?.body).toEqual({ retainModels: null });
  });

  test("provider edit rejects malformed --headers JSON without a request", async () => {
    const runtime = fakeRuntime();
    const code = await handleProviderRuntimeCommand("edit", ["agw", "--headers", "{not json"], runtime.deps);
    expect(code).toBe(2);
    expect(runtime.requests).toEqual([]);

    const arrayRuntime = fakeRuntime();
    const arrayCode = await handleProviderRuntimeCommand("edit", ["agw", "--headers", '["x-app"]'], arrayRuntime.deps);
    expect(arrayCode).toBe(2);
    expect(arrayRuntime.requests).toEqual([]);
  });

  test("provider edit usage errors redact --headers values", async () => {
    const errorSpy = spyOn(console, "error");
    try {
      // `--headers={...}` is not consumed by takeOption, so the value lands in the
      // leftovers rejectArgs reports. Header values can carry tokens, so they must
      // never be echoed to stderr.
      const runtime = fakeRuntime();
      const code = await handleProviderRuntimeCommand(
        "edit",
        ["agw", "--headers={\"x-app\":\"cli\",\"X-Token\":\"sk-leak-value\"}"],
        runtime.deps,
      );
      expect(code).toBe(2);
      expect(runtime.requests).toEqual([]);
      const stderr = errorSpy.mock.calls.map(call => String(call[0])).join("\n");
      expect(stderr).toContain("--headers=<redacted>");
      expect(stderr).not.toContain("sk-leak-value");
      expect(stderr).not.toContain("X-Token");

      errorSpy.mockClear();
      // Repeating the option leaves the second flag AND its value in the leftovers.
      const repeatRuntime = fakeRuntime();
      const repeatCode = await handleProviderRuntimeCommand(
        "edit",
        ["agw", "--headers", "{\"X-Token\":\"sk-leak-value\"}", "--headers", "{\"X-Other\":\"v\"}"],
        repeatRuntime.deps,
      );
      expect(repeatCode).toBe(2);
      const repeatStderr = errorSpy.mock.calls.map(call => String(call[0])).join("\n");
      expect(repeatStderr).toContain("--headers <redacted>");
      expect(repeatStderr).not.toContain("sk-leak-value");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("provider test treats a static catalog as neutral", async () => {
    const runtime = fakeRuntime(() => ({ applicable: false, reason: "static_catalog", latencyMs: 0 }));
    const code = await handleProviderRuntimeCommand("test", ["google-antigravity", "--json"], runtime.deps);
    expect(code).toBe(0);
    expect(process.exitCode).not.toBe(1);
    expect(runtime.requests).toEqual([{
      path: "/api/providers/test?name=google-antigravity",
      method: "POST",
      body: null,
    }]);
  });

  test("model context all maps to the atomic GUI endpoint", async () => {
    const runtime = fakeRuntime();
    const code = await handleModelsRuntimeCommand("context", ["all", "on", "--json"], runtime.deps);
    expect(code).toBe(0);
    expect(runtime.requests[0]).toEqual({ path: "/api/provider-context-caps", method: "PUT", body: { setAll: true } });
  });

  test("model context value maps with an explicit set-all flag", async () => {
    const runtime = fakeRuntime();
    const code = await handleModelsRuntimeCommand("context", ["value", "128_000", "--set-all", "--json"], runtime.deps);
    expect(code).toBe(0);
    expect(runtime.requests[0]).toEqual({ path: "/api/provider-context-caps", method: "PUT", body: { value: 128_000, setAll: true } });

    // Without --set-all only the shared default changes.
    const defaultRuntime = fakeRuntime();
    const defaultCode = await handleModelsRuntimeCommand("context", ["value", "256_000", "--json"], defaultRuntime.deps);
    expect(defaultCode).toBe(0);
    expect(defaultRuntime.requests[0]).toEqual({ path: "/api/provider-context-caps", method: "PUT", body: { value: 256_000 } });
  });

  test("model context provider maps to the atomic GUI endpoint with an optional value", async () => {
    const runtime = fakeRuntime();
    const code = await handleModelsRuntimeCommand("context", ["provider", "openai", "on", "--value", "128_000", "--json"], runtime.deps);
    expect(code).toBe(0);
    expect(runtime.requests[0]).toEqual({ path: "/api/provider-context-caps", method: "PUT", body: { provider: "openai", enabled: true, value: 128_000 } });

    const offRuntime = fakeRuntime();
    const offCode = await handleModelsRuntimeCommand("context", ["provider", "openai", "off", "--json"], offRuntime.deps);
    expect(offCode).toBe(0);
    expect(offRuntime.requests[0]).toEqual({ path: "/api/provider-context-caps", method: "PUT", body: { provider: "openai", enabled: false } });

    // --value is only valid with `on`; the rejected form must not send any request.
    const rejectedRuntime = fakeRuntime();
    const rejectedCode = await handleModelsRuntimeCommand("context", ["provider", "openai", "off", "--value", "128_000", "--json"], rejectedRuntime.deps);
    expect(rejectedCode).toBe(2);
    expect(rejectedRuntime.requests).toEqual([]);
  });

  test("combo set parses ordered weighted targets", async () => {
    const runtime = fakeRuntime();
    const code = await handleComboCommand([
      "set", "fast", "--targets", "ark/model-a:2,openai/gpt-5.5", "--strategy", "failover", "--json",
    ], runtime.deps);
    expect(code).toBe(0);
    expect(runtime.requests.find(request => request.method === "PUT")?.body).toEqual({
      id: "fast",
      combo: {
        strategy: "failover",
        stickyLimit: 1,
        targets: [
          { provider: "ark", model: "model-a", weight: 2 },
          { provider: "openai", model: "gpt-5.5" },
        ],
      },
    });
  });

  test("combo set accepts the jev strategy without changing target order", async () => {
    const runtime = fakeRuntime();
    const code = await handleComboCommand([
      "set", "jev-auto", "--targets", "openai/gpt-6-astra,openai/gpt-5.6-sol", "--strategy", "jev", "--json",
    ], runtime.deps);
    expect(code).toBe(0);
    expect(runtime.requests.find(request => request.method === "PUT")?.body).toMatchObject({
      id: "jev-auto",
      combo: {
        strategy: "jev",
        targets: [
          { provider: "openai", model: "gpt-6-astra" },
          { provider: "openai", model: "gpt-5.6-sol" },
        ],
      },
    });
  });

  test("combo set forwards a JEV decision provider and timeout, clears them with -, and rejects other strategies", async () => {
    const runtime = fakeRuntime();
    expect(await handleComboCommand([
      "set", "jev-local", "--targets", "openai/gpt-6-astra,openai/gpt-5.6-sol", "--strategy", "jev",
      "--decision-provider", "ollama-tev1", "--decision-timeout", "60000", "--json",
    ], runtime.deps)).toBe(0);
    expect(await handleComboCommand([
      "set", "jev-local", "--targets", "openai/gpt-6-astra", "--strategy", "jev",
      "--decision-provider", "-", "--decision-timeout", "-", "--json",
    ], runtime.deps)).toBe(0);
    const puts = runtime.requests.filter(request => request.method === "PUT").map(request => request.body);
    expect(puts[0]).toMatchObject({
      id: "jev-local",
      combo: { strategy: "jev", decisionProvider: "ollama-tev1", decisionTimeoutMs: 60_000 },
    });
    expect(puts[1]).toMatchObject({ combo: { decisionProvider: null, decisionTimeoutMs: null } });

    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      // Without --strategy the stored strategy decides (#7579), so only the read may precede the refusal.
      for (const [args, methods] of [
        [["--decision-provider", "ollama-tev1"], ["GET"]],
        [["--strategy", "jev", "--decision-timeout", "999"], []],
        [["--decision-timeout", "5000"], ["GET"]],
      ] as const) {
        const rejected = fakeRuntime();
        expect(await handleComboCommand(["set", "demo", "--targets", "a/m1", ...args], rejected.deps)).toBe(2);
        expect(rejected.requests.map(request => request.method)).toEqual([...methods]);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("combo set exposes the opt-in force-default policy", async () => {
    const runtime = fakeRuntime();
    expect(await handleComboCommand([
      "set", "deep", "--targets", "ark/model-a", "--effort", "max", "--effort-mode", "force", "--json",
    ], runtime.deps)).toBe(0);
    expect(runtime.requests.find(request => request.method === "PUT")?.body).toMatchObject({
      id: "deep",
      combo: { defaultEffort: "max", defaultEffortMode: "force" },
    });
  });

  test("combo set sends fallback when clearing an existing forced default effort", async () => {
    const runtime = fakeRuntime(req => req.method === "GET" ? {
      combos: [{
        id: "deep",
        strategy: "failover",
        stickyLimit: 1,
        defaultEffort: "max",
        defaultEffortMode: "force",
        targets: [{ provider: "ark", model: "old-model" }],
      }],
    } : undefined);
    expect(await handleComboCommand([
      "set", "deep", "--targets", "ark/model-a", "--effort", "-", "--json",
    ], runtime.deps)).toBe(0);
    expect(runtime.requests).toEqual([
      { path: "/api/combos", method: "GET", body: null },
      {
        path: "/api/combos",
        method: "PUT",
        body: {
          id: "deep",
          combo: {
            strategy: "failover",
            stickyLimit: 1,
            targets: [{ provider: "ark", model: "model-a" }],
            defaultEffort: null,
            defaultEffortMode: "fallback",
          },
        },
      },
    ]);
  });

  test("combo set rejects --sticky outside round-robin instead of dropping it", async () => {
    const runtime = fakeRuntime();
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const code = await handleComboCommand([
        "set", "demo", "--targets", "a/m1", "--strategy", "random", "--sticky", "5",
      ], runtime.deps);
      expect(code).toBe(2);
      expect(runtime.requests).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("combo set forwards the explicit native-alias compatibility contract", async () => {
    const runtime = fakeRuntime();
    const code = await handleComboCommand([
      "set", "nova-sol",
      "--targets", "Nova1/codex/gpt-5.6-sol",
      "--alias", "gpt-5.6-sol",
      "--native-alias",
      "--display-name", "Nova1 - codex-gpt-5.6-sol",
      "--json",
    ], runtime.deps);
    expect(code).toBe(0);
    expect(runtime.requests.find(request => request.method === "PUT")?.body).toMatchObject({
      id: "nova-sol",
      combo: {
        alias: "gpt-5.6-sol",
        nativeAlias: true,
        displayName: "Nova1 - codex-gpt-5.6-sol",
        targets: [{ provider: "Nova1", model: "codex/gpt-5.6-sol" }],
      },
    });
  });

  test("combo set round-trips an existing disabled image-input capability", async () => {
    let persisted: Record<string, unknown> = {
      id: "text-only",
      imageInput: "disabled",
      targets: [{ provider: "ark", model: "old-model" }],
    };
    const runtime = fakeRuntime((req, body) => {
      if (req.method === "GET") return { combos: [persisted] };
      if (req.method === "PUT") {
        const update = body as { id: string; combo: Record<string, unknown> };
        persisted = { id: update.id, ...update.combo };
        return { success: true, id: update.id, model: `combo/${update.id}`, combo: update.combo,
          catalogRefresh: { status: "committed", changed: true, degraded: false, notices: [] } };
      }
      return undefined;
    });

    expect(await handleComboCommand([
      "set", "text-only", "--targets", "ark/new-model", "--json",
    ], runtime.deps)).toBe(0);
    expect(await handleComboCommand(["show", "text-only", "--json"], runtime.deps)).toBe(0);

    expect(persisted).toMatchObject({
      id: "text-only",
      imageInput: "disabled",
      targets: [{ provider: "ark", model: "new-model" }],
    });
    expect(runtime.requests.map(request => request.method)).toEqual(["GET", "PUT", "GET"]);
  });

  test("agent effort and roster use the same live mutation routes as GUI", async () => {
    const runtime = fakeRuntime();
    expect(await handleAgentCommand(["effort", "set", "--main", "high", "--subagent", "medium", "--json"], runtime.deps)).toBe(0);
    expect(await handleAgentCommand(["subagents", "set", "a/model,b/model", "--json"], runtime.deps)).toBe(0);
    expect(runtime.requests.map(row => [row.path, row.body])).toEqual([
      ["/api/effort-caps", { effortCap: "high", subagentEffortCap: "medium" }],
      ["/api/subagent-models", { models: ["a/model", "b/model"] }],
    ]);
  });

  test("agent injection --any-model sends one boolean and refuses anything else", async () => {
    const runtime = fakeRuntime();
    expect(await handleAgentCommand(["injection", "set", "--any-model", "on", "--json"], runtime.deps)).toBe(0);
    expect(await handleAgentCommand(["injection", "set", "--any-model", "off", "--json"], runtime.deps)).toBe(0);
    expect(await handleAgentCommand(["injection", "set", "--any-model", "maybe", "--json"], runtime.deps)).not.toBe(0);
    expect(runtime.requests.map(row => [row.path, row.body])).toEqual([
      ["/api/injection-model", { subagentAnyModel: true }],
      ["/api/injection-model", { subagentAnyModel: false }],
    ]);
  });

  test("agent roster accepts sixteen models and refuses a seventeenth before any request", async () => {
    const runtime = fakeRuntime();
    const roster = (count: number) => Array.from({ length: count }, (_, i) => `a/m-${i}`);
    expect(await handleAgentCommand(["subagents", "set", roster(17).join(","), "--json"], runtime.deps)).not.toBe(0);
    expect(runtime.requests).toEqual([]);
    expect(await handleAgentCommand(["subagents", "set", roster(16).join(","), "--json"], runtime.deps)).toBe(0);
    expect(runtime.requests.map(row => row.body)).toEqual([{ models: roster(16) }]);
  });

  test("agent roles reads and sets through the role-model routes, --json in any position", async () => {
    const runtime = fakeRuntime(req => req.method === "GET" ? { lazycodex: { detected: true }, omoJsonc: { state: "absent" }, roles: [] } : undefined);
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleAgentCommand(["roles", "--json"], runtime.deps)).toBe(0);
      expect(await handleAgentCommand(["roles", "set", "ocx explorer", "xai/grok-4.5", "--json"], runtime.deps)).toBe(0);
    } finally {
      logSpy.mockRestore();
    }
    expect(runtime.requests).toEqual([
      { path: "/api/codex-agent-roles", method: "GET", body: null },
      { path: "/api/codex-agent-roles/ocx%20explorer", method: "PUT", body: { model: "xai/grok-4.5" } },
    ]);
  });

  test("agent roles set forwards --effort and refuses an empty one before any request", async () => {
    const runtime = fakeRuntime(() => ({ toml: { status: "written" }, omoJsonc: { status: "written" } }));
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await handleAgentCommand(["roles", "set", "explorer", "a/model", "--effort", "high", "--json"], runtime.deps)).toBe(0);
      expect(await handleAgentCommand(["roles", "set", "explorer", "b/model", "--effort", ""], runtime.deps)).toBe(2);
      expect(errorSpy.mock.calls.map(call => String(call[0]))).toContain("Error: --effort needs a reasoning level");
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
    expect(runtime.requests).toEqual([
      { path: "/api/codex-agent-roles/explorer", method: "PUT", body: { model: "a/model", effort: "high" } },
    ]);
  });

  test("agent roles suggest prints proposals, and --apply writes only proposed roles through PUT", async () => {
    const proposals = {
      sizingModel: "gpt-5.5",
      proposals: [
        { role: "explorer", model: "gpt-5.5", status: "proposed", tier: "fast", effortIntent: "glance", proposedModel: "a/small", proposedEffort: "low" },
        { role: "worker", model: null, status: "proposed", tier: "standard", effortIntent: "measured", rationale: "Use \x1b]52;c;cG9pc29uZWQ=\x07 carefully.", proposedModel: "a/mid", proposedEffort: null },
        { role: "vague", model: null, status: "unsized", reason: "no JSON" },
      ],
    };
    const runtime = fakeRuntime(req => req.method === "POST" ? proposals : { ok: true, batch: "suggest-batch" });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    let output = "";
    try {
      expect(await handleAgentCommand(["roles", "suggest", "--model", "a/sizer", "--json"], runtime.deps)).toBe(0);
      expect(JSON.parse(logSpy.mock.calls.flat().join("\n"))).toEqual(proposals);
      logSpy.mockClear();
      expect(await handleAgentCommand(["roles", "suggest", "--apply"], runtime.deps)).toBe(0);
      output = logSpy.mock.calls.flat().join("\n");
    } finally {
      logSpy.mockRestore();
    }
    expect(runtime.requests).toEqual([
      { path: "/api/codex-agent-roles/auto-assign", method: "POST", body: { model: "a/sizer" } },
      { path: "/api/codex-agent-roles/auto-assign", method: "POST", body: {} },
      { path: "/api/codex-agent-roles/explorer", method: "PUT", body: { model: "a/small", effort: "low" } },
      { path: "/api/codex-agent-roles/worker", method: "PUT", body: { model: "a/mid", batch: "suggest-batch" } },
    ]);
    expect(output).not.toMatch(/[\x07\x1b]/);
    expect(output).toContain("Use \\x1b]52;c;cG9pc29uZWQ=\\x07 carefully.");
  });

  test("agent roles suggest --apply skips proposals that already match the role's pin and says so", async () => {
    const proposals = {
      sizingModel: "gpt-5.5",
      proposals: [
        { role: "explorer", model: "a/small", effort: "low", status: "proposed", tier: "fast", effortIntent: "glance", proposedModel: "a/small", proposedEffort: "low" },
        { role: "reviewer", model: "a/mid", effort: null, status: "proposed", tier: "standard", effortIntent: "measured", proposedModel: "a/mid", proposedEffort: null },
        { role: "planner", model: "a/mid", effort: "low", status: "proposed", tier: "standard", effortIntent: "thorough", proposedModel: "a/mid", proposedEffort: "high" },
        { role: "worker", model: null, effort: null, status: "proposed", tier: "standard", effortIntent: "measured", proposedModel: "a/mid", proposedEffort: null },
      ],
    };
    const runtime = fakeRuntime(req => req.method === "POST" ? proposals : { ok: true });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    let output = "";
    try {
      expect(await handleAgentCommand(["roles", "suggest", "--apply"], runtime.deps)).toBe(0);
      output = logSpy.mock.calls.flat().join("\n");
    } finally {
      logSpy.mockRestore();
    }
    expect(runtime.requests).toEqual([
      { path: "/api/codex-agent-roles/auto-assign", method: "POST", body: {} },
      { path: "/api/codex-agent-roles/planner", method: "PUT", body: { model: "a/mid", effort: "high" } },
      { path: "/api/codex-agent-roles/worker", method: "PUT", body: { model: "a/mid" } },
    ]);
    expect(output).toContain("Applied 2 of 4 roles. Skipped 2 already set: explorer, reviewer.");
  });

  test("agent roles suggest --apply names each role whose omo.jsonc mirror was not written", async () => {
    const proposals = {
      sizingModel: "gpt-5.5",
      proposals: ["explorer", "reviewer", "planner", "worker"].map(role => ({
        role, model: null, effort: null, status: "proposed", tier: "standard", effortIntent: "measured", proposedModel: "a/mid", proposedEffort: null,
      })),
    };
    const mirror: Record<string, string> = { explorer: "written", reviewer: "write_failed", planner: "invalid", worker: "skipped_comments" };
    const runtime = fakeRuntime(req => req.method === "POST"
      ? proposals
      : { ok: true, toml: { status: "written" }, omoJsonc: { status: mirror[new URL(req.url).pathname.split("/").pop()!] } });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    let output = "";
    let json: { applied?: unknown[]; omoJsoncNotWritten?: unknown } = {};
    try {
      expect(await handleAgentCommand(["roles", "suggest", "--apply"], runtime.deps)).toBe(0);
      output = logSpy.mock.calls.flat().join("\n");
      logSpy.mockClear();
      expect(await handleAgentCommand(["roles", "suggest", "--apply", "--json"], runtime.deps)).toBe(0);
      json = JSON.parse(String(logSpy.mock.calls.flat().join("")));
    } finally {
      logSpy.mockRestore();
    }
    expect(output).toContain("Applied 4 of 4 roles.");
    expect(output).toContain("reviewer: omo.jsonc not written (write_failed)");
    expect(output).toContain("planner: omo.jsonc not written (invalid)");
    expect(output).toContain("worker: omo.jsonc not written (skipped_comments)");
    expect(output).not.toContain("explorer: omo.jsonc");
    expect(json.applied).toHaveLength(4);
    expect(json.omoJsoncNotWritten).toEqual([
      { role: "reviewer", status: "write_failed" },
      { role: "planner", status: "invalid" },
      { role: "worker", status: "skipped_comments" },
    ]);
  });

  test("agent roles suggest --apply stops at the lazycodex_not_detected refusal and writes nothing", async () => {
    const runtime = fakeRuntime(req => req.method === "POST"
      ? Response.json({ error: "omo (Codex / LazyCodex) is not installed in this CODEX_HOME", code: "lazycodex_not_detected" }, { status: 409 })
      : { ok: true });
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    let output = "";
    try {
      expect(await handleAgentCommand(["roles", "suggest", "--apply"], runtime.deps)).not.toBe(0);
      output = errorSpy.mock.calls.flat().join("\n");
    } finally {
      errorSpy.mockRestore();
    }
    expect(runtime.requests).toEqual([{ path: "/api/codex-agent-roles/auto-assign", method: "POST", body: {} }]);
    expect(output).toContain("omo (Codex / LazyCodex) is not installed");
  });

  test("agent injection suggest prints the proposal, and --apply writes it through PUT /api/injection-model", async () => {
    const suggestion = {
      sizingModel: "gpt-5.5",
      proposal: { model: "a/big", effort: "high", status: "proposed", tier: "fast", effortIntent: "glance", rationale: "Bounded\x1b]52;c;payload\x07 edits.", moveUpIf: "It crosses\rmodules.", moveDownIf: "Never\u009b31m.", proposedModel: "a/small", proposedEffort: "low", reason: null },
    };
    const runtime = fakeRuntime(req => req.method === "POST" ? suggestion : { ok: true });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleAgentCommand(["injection", "suggest", "rename", "symbols", "--model", "a/sizer", "--json"], runtime.deps)).toBe(0);
      expect(JSON.parse(logSpy.mock.calls.flat().join("\n"))).toEqual(suggestion);
      logSpy.mockClear();
      expect(await handleAgentCommand(["injection", "suggest", "rename symbols", "--apply"], runtime.deps)).toBe(0);
      const output = logSpy.mock.calls.flat().join("\n");
      expect(output).not.toMatch(/[\x07\x1b\r\u009b]/);
      expect(output).toContain("Bounded\\x1b]52;c;payload\\x07 edits.");
      expect(output).toContain("It crosses\\x0dmodules.");
      expect(output).toContain("Never\\u009b31m.");
      expect(await handleAgentCommand(["injection", "suggest"], runtime.deps)).not.toBe(0);
    } finally {
      logSpy.mockRestore();
    }
    expect(runtime.requests).toEqual([
      { path: "/api/injection-model/suggest", method: "POST", body: { work: "rename symbols", model: "a/sizer" } },
      { path: "/api/injection-model/suggest", method: "POST", body: { work: "rename symbols" } },
      { path: "/api/injection-model", method: "PUT", body: { model: "a/small", effort: "low" } },
    ]);
  });

  test("agent injection suggest --apply skips a proposal that already matches the delegation model and effort and says so", async () => {
    const suggestion = {
      sizingModel: "gpt-5.5",
      proposal: { model: "a/small", effort: "low", status: "proposed", tier: "fast", effortIntent: "glance", rationale: "Bounded edits.", moveUpIf: "It crosses modules.", moveDownIf: "Never.", proposedModel: "a/small", proposedEffort: "low", reason: null },
    };
    const runtime = fakeRuntime(req => req.method === "POST" ? suggestion : { ok: true });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    let output = "";
    try {
      expect(await handleAgentCommand(["injection", "suggest", "rename symbols", "--apply"], runtime.deps)).toBe(0);
      output = logSpy.mock.calls.flat().join("\n");
    } finally {
      logSpy.mockRestore();
    }
    expect(runtime.requests).toEqual([
      { path: "/api/injection-model/suggest", method: "POST", body: { work: "rename symbols" } },
    ]);
    expect(output).toContain("Already set to a/small (low); nothing applied.");
  });

  test("API key create returns the one-time key through the access command", async () => {
    const runtime = fakeRuntime((req) => new URL(req.url).pathname === "/api/keys"
      ? { id: "key-1", name: "deploy", key: "ocx_secret" }
      : undefined);
    expect(await handleAccessCommand(["key", "create", "deploy", "--json"], runtime.deps)).toBe(0);
    expect(runtime.requests[0]).toEqual({ path: "/api/keys", method: "POST", body: { name: "deploy" } });
  });

  test("remote connect status is headless and revoke refuses disconnected state before hub traffic", async () => {
    let requests = 0;
    const lockRoot = mkdtempSync(join(tmpdir(), "ocx-connect-parity-lock-"));
    const lifecycleLockDeps = { lockPath: join(lockRoot, "client-lifecycle.sqlite") };
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await handleConnectCommand(["status", "--json"], {
        lifecycleLockDeps,
        fetchImpl: async () => { requests += 1; return new Response(); },
      })).toBe(0);
      expect(await handleConnectCommand(["revoke", "--admin-token-stdin", "--json"], {
        lifecycleLockDeps,
        stdinImpl: Readable.from(["ocx_admin_test\n"]),
        fetchImpl: async () => { requests += 1; return new Response(); },
      })).toBe(1);
      expect(requests).toBe(0);
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
      removeTreeWithRetry(lockRoot);
    }
  });

  test("Grok include edits the persisted exclusion set before apply", async () => {
    const runtime = fakeRuntime((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/grok" && req.method === "GET") return { excluded: ["a", "b"] };
      return undefined;
    });
    expect(await handleGrokCommand(["include", "a", "--json"], runtime.deps)).toBe(0);
    expect(runtime.requests[1]).toEqual({ path: "/api/grok/selection", method: "PUT", body: { excluded: ["b"] } });
  });

  for (const plan of ["pro", "free", "unknown"] as const) {
    for (const aiDirPresent of [true, false]) {
      test(`Raycast status keeps plan ${plan} separate with aiDirPresent=${aiDirPresent}`, async () => {
        const payload = {
          clientId: "raycast",
          installed: aiDirPresent,
          raycast: { plan, aiDirPresent },
        };
        const runtime = fakeRuntime(() => payload);
        const logSpy = spyOn(console, "log").mockImplementation(() => {});
        try {
          expect(await handleClientIntegrationCommand(["status", "--client", "raycast"], runtime.deps)).toBe(0);
          const out = logSpy.mock.calls.map(call => String(call[0])).join("\n");
          const lines = out.split("\n");
          expect(lines.filter(line => line.startsWith("plan:"))).toEqual([`plan: ${plan}`]);
          expect(out).not.toContain("raycast.");
          if (aiDirPresent) {
            expect(out).not.toContain("Reveal Providers Config");
          } else {
            expect(lines).toContain('On macOS or Windows, open Raycast → Settings → AI → "Reveal Providers Config" once so the ai folder exists.');
          }

          logSpy.mockClear();
          expect(await handleClientIntegrationCommand(["status", "--client", "raycast", "--json"], runtime.deps)).toBe(0);
          expect(logSpy.mock.calls).toHaveLength(1);
          const jsonOut = String(logSpy.mock.calls[0]![0]);
          expect(JSON.parse(jsonOut)).toEqual(payload);
          expect(jsonOut).not.toContain("Reveal Providers Config");
          expect(runtime.requests).toEqual([
            { path: "/api/client-integrations/raycast", method: "GET", body: null },
            { path: "/api/client-integrations/raycast", method: "GET", body: null },
          ]);
        } finally {
          logSpy.mockRestore();
        }
      });
    }
  }

  test("client integration toggles hit the exact management routes", async () => {
    const runtime = fakeRuntime();
    expect(await handleClientIntegrationCommand(["enable", "--client", "hermes", "--json"], runtime.deps)).toBe(0);
    expect(await handleClientIntegrationCommand(["disable", "--client", "hermes", "--json"], runtime.deps)).toBe(0);
    expect(runtime.requests.map(row => [row.path, row.method, row.body])).toEqual([
      ["/api/client-integrations/hermes", "PUT", { enabled: true }],
      ["/api/client-integrations/hermes", "PUT", { enabled: false }],
    ]);
  });

  test("restore refuses to guess about drift, and forwards the confirmation when given", async () => {
    /*
     * Replacing edits a user made after the snapshot is their decision, so the
     * flag has to travel exactly as typed. Defaulting it to true would make
     * the headless path quietly more destructive than the GUI.
     */
    const runtime = fakeRuntime();
    expect(await handleClientIntegrationCommand(["restore", "--op", "op-1", "--json"], runtime.deps)).toBe(0);
    expect(await handleClientIntegrationCommand(
      ["restore", "--op", "op-1", "--confirm-drift", "--json"],
      runtime.deps,
    )).toBe(0);
    expect(runtime.requests.map(row => row.body)).toEqual([
      { opId: "op-1", confirmDrift: false },
      { opId: "op-1", confirmDrift: true },
    ]);
  });

  test("enable can waive a conflict, and only when the flag is typed", async () => {
    /*
     * The parity this closes: the dashboard could resolve a conflict and the CLI
     * could not, which strands the user who has no browser -- an SSH session, or
     * an agent driving the proxy. That dead end is the reason the overwrite path
     * exists, so leaving it GUI-only reproduces it for half the users.
     */
    const runtime = fakeRuntime();
    expect(await handleClientIntegrationCommand(["enable", "--client", "hermes", "--json"], runtime.deps)).toBe(0);
    expect(await handleClientIntegrationCommand(
      ["enable", "--client", "hermes", "--overwrite-conflict", "--json"],
      runtime.deps,
    )).toBe(0);
    expect(runtime.requests.map(row => row.body)).toEqual([
      // Absent rather than false: an older proxy sees the request it always saw.
      { enabled: true },
      { enabled: true, overwriteConflict: true },
    ]);
  });

  test("a conflict waiver cannot ride along with disable", async () => {
    /*
     * Forcing a DISABLE over a conflict deletes a block we do not own, which is
     * the one thing the refusal exists to prevent. The route answers 400; failing
     * locally names the offending flag instead of surfacing a generic request
     * failure, and sends nothing.
     */
    const runtime = fakeRuntime();
    expect(await handleClientIntegrationCommand(
      ["disable", "--client", "hermes", "--overwrite-conflict", "--json"],
      runtime.deps,
    )).not.toBe(0);
    expect(runtime.requests).toEqual([]);
  });

  test("a client integration command without its required target fails instead of guessing", async () => {
    const runtime = fakeRuntime();
    // No `--client`: picking one for the user would write a config they never named.
    expect(await handleClientIntegrationCommand(["enable", "--json"], runtime.deps)).not.toBe(0);
    expect(await handleClientIntegrationCommand(["restore", "--json"], runtime.deps)).not.toBe(0);
    expect(runtime.requests).toEqual([]);
  });

  test("config set validates the complete candidate before the atomic write", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-cli-config-"));
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    try {
      writeFileSync(join(home, "config.json"), JSON.stringify({
        port: 10100,
        providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } },
        defaultProvider: "openai",
      }));
      expect(await handleConfigCommand(["set", "codexAutoStart", "false", "--json"])).toBe(0);
      expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).codexAutoStart).toBe(false);
      expect(await handleConfigCommand(["set", "port", "-1", "--json"])).not.toBe(0);
      expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).port).toBe(10100);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(home);
    }
  });

  test("config set and import reject an invalid app-owned memory budget without persisting the normalized default", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-cli-memory-budget-"));
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    try {
      const configPath = join(home, "config.json");
      const importPath = join(home, "invalid-import.json");
      const original = JSON.stringify({
        port: 10100,
        providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } },
        defaultProvider: "openai",
        appOwnedMemoryBudgetMb: 128,
      });
      writeFileSync(configPath, original);
      writeFileSync(importPath, JSON.stringify({
        ...JSON.parse(original),
        appOwnedMemoryBudgetMb: 4097,
      }));

      expect(await handleConfigCommand(["set", "appOwnedMemoryBudgetMb", "63", "--json"])).not.toBe(0);
      expect(readFileSync(configPath, "utf8")).toBe(original);
      expect(await handleConfigCommand(["import", importPath, "--yes", "--json"])).not.toBe(0);
      expect(readFileSync(configPath, "utf8")).toBe(original);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(home);
    }
  });


  test("config set applies onto the disk state, not a snapshot read before the lock (#1835)", async () => {
    // The read used to happen outside the mutation lock, so a concurrent edit landing
    // between it and the whole-snapshot save was silently reverted.
    const home = mkdtempSync(join(tmpdir(), "ocx-cli-set-race-"));
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    const configPath = join(home, "config.json");
    const base = {
      port: 10100,
      providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } },
      defaultProvider: "openai",
    };
    try {
      writeFileSync(configPath, JSON.stringify(base));
      expect(await handleConfigCommand(["set", "autoSwitchThreshold", "50", "--json"])).toBe(0);

      // A competing writer adds a provider the CLI never saw.
      const onDisk = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
      onDisk.providers.competitor = {
        adapter: "openai-chat",
        baseUrl: "https://competitor.example/v1",
        apiKey: "competitor-key",
      };
      writeFileSync(configPath, JSON.stringify(onDisk));

      expect(await handleConfigCommand(["set", "autoSwitchThreshold", "70", "--json"])).toBe(0);

      const after = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
      expect(after.autoSwitchThreshold).toBe(70);
      // The competing edit survives: the mutation was applied to the fresh disk state.
      expect(Object.keys(after.providers)).toEqual(expect.arrayContaining(["openai", "competitor"]));
      expect(after.providers.competitor).toMatchObject({ apiKey: "competitor-key" });
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(home);
    }
  });

  test("config unset actually removes the key through the mutation primitive (#1835)", async () => {
    // A merge-only callback cannot delete, so unset would report success and change nothing.
    const home = mkdtempSync(join(tmpdir(), "ocx-cli-unset-"));
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    const configPath = join(home, "config.json");
    try {
      writeFileSync(configPath, JSON.stringify({
        port: 10100,
        providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } },
        defaultProvider: "openai",
        autoSwitchThreshold: 50,
      }));
      expect(await handleConfigCommand(["unset", "autoSwitchThreshold", "--json"])).toBe(0);

      const after = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
      expect(Object.hasOwn(after, "autoSwitchThreshold")).toBe(false);
      expect(after.providers.openai).toBeDefined();
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(home);
    }
  });
  test("config set releases the manual pin when it writes the selection order", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-cli-priority-pin-"));
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    const configPath = join(home, "config.json");
    const base = {
      port: 10100,
      providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } },
      defaultProvider: "openai",
      activeCodexAccountPinned: "work",
    };
    const readConfig = () => JSON.parse(readFileSync(configPath, "utf8"));
    const readPin = () => readConfig().activeCodexAccountPinned;
    try {
      // The whole map, one entry, and a removal are all the operator restating the
      // order, so each releases the pin -- otherwise it keeps capping the tier
      // ceiling at "work" and the order just written has no visible effect.
      for (const { argv, expected } of [
        { argv: ["set", "codexAccountPriorities", '{"work":1}'], expected: { work: 1 } },
        { argv: ["set", "codexAccountPriorities.work", "2"], expected: { work: 2 } },
        { argv: ["unset", "codexAccountPriorities"], expected: undefined },
      ]) {
        writeFileSync(configPath, JSON.stringify({ ...base, codexAccountPriorities: { work: 0 } }));
        expect(await handleConfigCommand([...argv, "--json"])).toBe(0);
        expect(readPin()).toBeUndefined();
        expect(readConfig().codexAccountPriorities).toEqual(expected);
      }

      // An unrelated field is not a statement about ordering, so the pin survives.
      writeFileSync(configPath, JSON.stringify({ ...base, codexAccountPriorities: { work: 1 } }));
      expect(await handleConfigCommand(["set", "autoSwitchThreshold", "50", "--json"])).toBe(0);
      expect(readPin()).toBe("work");
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(home);
    }
  });
});

describe("#2565 ocx provider quota renders bars, not a count", () => {
  /**
   * `quota()` rendered the response through `summaryLines()`, a depth-1 flattener that emits
   * "N item(s)" for a non-scalar array. Every fetched report was discarded and the default
   * invocation printed only `generatedAt` and `reports: 5 item(s)`.
   */
  const report = (provider: string, quota: Record<string, unknown>) => ({ provider, quota });

  test("one line per report, using the same formatter as ocx account refresh", () => {
    const line = providerQuotaLine("anthropic", report("anthropic", {
      fiveHourPercent: 9,
      fiveHourResetAt: 1_787_690_999_802,
      weeklyPercent: 45,
    }) as never);
    expect(line).toContain("anthropic");
    expect(line).toContain("5h 9%");
    expect(line).toContain("weekly 45%");
    expect(line).toContain("resets ");
  });

  test("custom windows keep their upstream labels", () => {
    const line = providerQuotaLine("cursor", report("cursor", {
      monthlyPercent: 0.69,
      customWindows: [
        { label: "First-party models", percent: 0.77 },
        { label: "API usage", percent: 0.19 },
      ],
    }) as never);
    expect(line).toContain("monthly 0.69%");
    expect(line).toContain("First-party models 0.77%");
    expect(line).toContain("API usage 0.19%");
  });

  test("a display-only window prints after routed windows with its weekly share, marked not in effect", () => {
    const line = providerQuotaLine("anthropic", report("anthropic", {
      weeklyPercent: 91,
      customWindows: [{ label: "Opus", percent: 10 }],
      displayWindows: [{ label: "Fable", percent: 4, weeklyAllowancePercent: 50 }, { label: "Opus", percent: 99 }],
    }) as never);
    // A routed row with the same label wins, as on the dashboard.
    expect(line).toBe("anthropic weekly 91% Opus 10% Fable 4% (up to 50% of weekly; not in effect)");
  });

  test("a weekly share outside (0, 100] is not printed", () => {
    const line = providerQuotaLine("anthropic", report("anthropic", {
      displayWindows: [{ label: "Fable", percent: 4, weeklyAllowancePercent: 1e9 }],
    }) as never);
    expect(line).toBe("anthropic Fable 4% (not in effect)");
  });

  test("a report with no windows still names its provider", () => {
    expect(providerQuotaLine("plain", report("plain", {}) as never)).toBe("plain");
  });
});

describe("#2566 per-account quota in ocx account list", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    provider: "anthropic",
    type: "oauth" as const,
    id: "acc-1",
    label: "a@example.test",
    active: false,
    ...over,
  });

  test("the QUOTA column only exists when it is asked for", () => {
    // The server probes the upstream once per stored credential for quota=1, so the default
    // listing must stay a cheap local read.
    expect(formatAccountTable([row()] as never)).not.toContain("QUOTA");
    expect(formatAccountTable([row()] as never, true)).toContain("QUOTA");
  });

  test("both DTO spellings of the sub-day window render as 5h", () => {
    // The per-account provider probe reports fiveHourPercent; the Codex pool reports the same
    // idea as shortPercent.
    expect(formatAccountTable([row({ quota: { fiveHourPercent: 7, weeklyPercent: 62 } })] as never, true))
      .toContain("5h 7% wk 62%");
    expect(formatAccountTable([row({ quota: { shortPercent: 3, weeklyPercent: 10 } })] as never, true))
      .toContain("5h 3% wk 10%");
  });

  test("a provider without per-account quota is blank, not zero", () => {
    // Blank means "not probed"; 0% would claim the account is fully drained.
    expect(formatAccountTable([row({ provider: "xai" })] as never, true)).toContain("-");
  });

  test("a Kiro account's monthly allowance renders instead of a bare dash", () => {
    // Kiro bills a monthly window and reports no shorter one. Without the monthly arm a
    // healthy account rendered "-", which is the same output as "never probed".
    expect(formatAccountTable([row({ provider: "kiro", quota: { monthlyPercent: 15 } })] as never, true))
      .toContain("mo 15%");
  });

  test("a fractional monthly percentage is rounded for the column", () => {
    // The column is a glance surface; the exact figure stays in --json.
    expect(formatAccountTable([row({ provider: "kiro", quota: { monthlyPercent: 14.782 } })] as never, true))
      .toContain("mo 15%");
  });

  test("an account whose probe failed says so instead of reading as empty", () => {
    expect(formatAccountTable([row({ quotaUnavailable: true })] as never, true)).toContain("unavailable");
  });
});

describe("Aside profile integration CLI", () => {
  test("scopes status, toggle, history and restore without changing other client routes", async () => {
    const runtime = fakeRuntime();
    expect(await handleClientIntegrationCommand(["status", "--client", "aside", "--profile", "2", "--json"], runtime.deps)).toBe(0);
    expect(await handleClientIntegrationCommand(["disable", "--client", "aside", "--profile", "2", "--json"], runtime.deps)).toBe(0);
    expect(await handleClientIntegrationCommand(["history", "--client", "aside", "--profile", "2", "--json"], runtime.deps)).toBe(0);
    expect(await handleClientIntegrationCommand(["restore", "--client", "aside", "--profile", "2", "--op", "op-profile", "--json"], runtime.deps)).toBe(0);
    expect(runtime.requests.map(row => row.path)).toEqual([
      "/api/client-integrations/aside/profiles/2",
      "/api/client-integrations/aside/profiles/2",
      "/api/client-integrations/aside/profiles/2/journal",
      "/api/client-integrations/aside/profiles/2/restore",
    ]);
    expect(runtime.requests[1]!.body).toEqual({ enabled: false });
    expect(runtime.requests[3]!.body).toEqual({ opId: "op-profile", confirmDrift: false });
  });

  test.each([
    ["enable", "--client", "pi", "--profile", "0"],
    ["status", "--profile", "0"],
    ["enable", "--client", "aside", "--profile", "../0"],
    ["disable", "--client", "aside", "--profile", "01"],
    ["restore", "--client", "aside", "--op", "op-profile"],
  ].map(args => ({ args })))("rejects unsupported or ambiguous profile selectors before a request: $args", async ({ args }) => {
    const runtime = fakeRuntime();
    expect(await handleClientIntegrationCommand(args, runtime.deps)).toBe(2);
    expect(runtime.requests).toHaveLength(0);
  });

  test("unqualified Aside enable remains bulk and reports partial failure as nonzero", async () => {
    const runtime = fakeRuntime(() => ({
      ok: false, clientId: "aside", message: "one profile refused",
      results: [{ profileId: 0, ok: true, message: "updated" }, { profileId: 1, ok: false, message: "conflict" }],
    }));
    expect(await handleClientIntegrationCommand(["enable", "--client", "aside", "--json"], runtime.deps)).toBe(1);
    expect(runtime.requests[0]).toEqual({ path: "/api/client-integrations/aside/profiles", method: "PUT", body: { enabled: true } });
  });
});

test("Aside status prints the empty-profile diagnostic for humans", async () => {
  const runtime = fakeRuntime(() => ({ profiles: [], error: "Open Aside to create a profile" }));
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await handleClientIntegrationCommand(["status", "--client", "aside"], runtime.deps)).toBe(0);
    expect(log.mock.calls.flat().join("\n")).toContain("Open Aside to create a profile");
  } finally { log.mockRestore(); }
});

test("Aside status names preview-then-enable commands only for off (stale) profiles", async () => {
  const profiles = [
    { clientId: "aside", profileId: 0, name: "A", enabled: false, state: "stale" },
    { clientId: "aside", profileId: 1, name: "B", enabled: true, state: "stale" },
    { clientId: "aside", profileId: 2, name: "C", enabled: false, state: "conflict" },
    { clientId: "aside", profileId: 3, name: "D", enabled: false, state: "current" },
    { clientId: "aside", profileId: 4, name: "E", enabled: false, state: "stale" },
  ];
  const runtime = fakeRuntime(() => ({ clientId: "aside", profiles }));
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await handleClientIntegrationCommand(["status", "--client", "aside"], runtime.deps)).toBe(0);
    const text = log.mock.calls.flat().join("\n");
    expect(text).toContain("0  A: off (stale)");
    expect(text.match(/--operation apply --profile \d+/g)).toEqual(["--operation apply --profile 0", "--operation apply --profile 4"]);
    expect(text.match(/enable --client aside --profile \d+/g)).toEqual(["enable --client aside --profile 0", "enable --client aside --profile 4"]);
    expect(text).toContain("Then, if the preview permits the change and you accept it:");
    log.mockClear();
    expect(await handleClientIntegrationCommand(["status", "--client", "aside", "--json"], runtime.deps)).toBe(0);
    expect(JSON.parse(log.mock.calls.flat().join("\n"))).toEqual({ clientId: "aside", profiles });
    expect(runtime.requests.map(row => row.method)).toEqual(["GET", "GET"]);
  } finally { log.mockRestore(); }
});

test("single Aside profile status adds recovery commands only when off (stale)", async () => {
  let profile: Record<string, unknown> = { clientId: "aside", profileId: 4, enabled: false, state: "stale", installed: true };
  const runtime = fakeRuntime(() => profile);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await handleClientIntegrationCommand(["status", "--client", "aside", "--profile", "4"], runtime.deps)).toBe(0);
    expect(log.mock.calls.flat().join("\n")).toContain("ocx integration client enable --client aside --profile 4");
    profile = { ...profile, state: "conflict" }; log.mockClear();
    expect(await handleClientIntegrationCommand(["status", "--client", "aside", "--profile", "4"], runtime.deps)).toBe(0);
    expect(log.mock.calls.flat().join("\n")).not.toContain("enable --client aside");
    expect(runtime.requests.map(row => row.path)).toEqual(["/api/client-integrations/aside/profiles/4", "/api/client-integrations/aside/profiles/4"]);
  } finally { log.mockRestore(); }
});

describe("Aside CLI recovery metadata", () => {
  test.each([
    { name: "a long POSIX backup path", snapshotPath: `/tmp/aside-recovery/${"profile-2-snapshot/".repeat(80)}models.json.bak` },
    { name: "a Windows backup path with spaces and Unicode", snapshotPath: String.raw`C:\Aside Recovery\프로필 2\models.json.before-write` },
    { name: "no backup path", snapshotPath: undefined },
  ])("a refused restore preserves recovery guidance after a long message: $name", async ({ snapshotPath }) => {
    const message = `Restore failed: ${"the profile file could not be replaced; ".repeat(80)}`;
    const runtime = fakeRuntime(() => Response.json({
      ok: false, clientId: "aside", profileId: 2, state: "absent",
      message, reason: "write_failed", residual: true,
      ...(snapshotPath === undefined ? {} : { snapshotPath }),
    }, { status: 500 }));
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await handleClientIntegrationCommand([
        "restore", "--client", "aside", "--profile", "2", "--op", "op-recovery",
      ], runtime.deps)).toBe(1);
      const stderr = error.mock.calls.map(call => String(call[0])).join("\n");
      expect(stderr).toContain("Restore failed:");
      // Recovery fields have their own output budget, after the bounded main message.
      expect(stderr).not.toContain(message);
      expect(stderr.split("\n")).toContain("Automatic recovery did not finish; check the client configuration before retrying.");
      if (snapshotPath !== undefined) {
        expect(stderr.split("\n")).toContain(`Backup: ${snapshotPath}`);
      } else {
        expect(stderr).not.toContain("Backup:");
      }
      expect(log.mock.calls).toHaveLength(0);
      expect(runtime.requests).toEqual([{
        path: "/api/client-integrations/aside/profiles/2/restore", method: "POST",
        body: { opId: "op-recovery", confirmDrift: false },
      }]);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  test.each([false, true])("bulk 207 retains each profile's recovery metadata and fails nonzero (json=%s)", async wantsJson => {
    const snapshotPath = "/tmp/aside-recovery/profile 2/models.json.before-write";
    const otherSnapshot = String.raw`C:\Aside Recovery\profile 7\models.json.bak`;
    const longMessage = `Profile 2 write failed: ${"could not replace models.json; ".repeat(80)}`;
    const result = {
      ok: false, clientId: "aside", message: "Three profiles could not be updated",
      results: [
        { profileId: 0, ok: true, message: "updated" },
        { profileId: 2, ok: false, message: longMessage, reason: "write_failed", snapshotPath, residual: true },
        { profileId: 7, ok: false, message: "Profile 7 is conflicted", reason: "conflict", snapshotPath: otherSnapshot, residual: false },
        { profileId: 9, ok: false, message: "Profile 9 recovery failed", reason: "write_failed", residual: true },
      ],
    };
    const runtime = fakeRuntime(() => Response.json(result, { status: 207 }));
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await handleClientIntegrationCommand([
        "enable", "--client", "aside", ...(wantsJson ? ["--json"] : []),
      ], runtime.deps)).toBe(1);
      const stdout = log.mock.calls.map(call => String(call[0])).join("\n");
      if (wantsJson) {
        expect(JSON.parse(stdout)).toEqual(result);
      } else {
        // Exact rows catch dropped/truncated paths and metadata leaking to a sibling.
        expect(stdout.split("\n")).toEqual([
          "aside:0  updated",
          `aside:2  ${longMessage} Recovery did not finish. Backup: ${snapshotPath}`,
          `aside:7  Profile 7 is conflicted Backup: ${otherSnapshot}`,
          "aside:9  Profile 9 recovery failed Recovery did not finish.",
        ]);
      }
      expect(error.mock.calls.map(call => String(call[0])).join("\n")).toContain(result.message);
      expect(runtime.requests).toEqual([{
        path: "/api/client-integrations/aside/profiles", method: "PUT", body: { enabled: true },
      }]);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});


test("provider edit sends a model-scoped text-only capability patch", async () => {
  const { requests, deps } = fakeRuntime();
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await handleProviderRuntimeCommand("edit", ["mine", "--model", "ModelA", "--text-only", "--json"], deps)).toBe(0);
    expect(requests).toEqual([{ path: "/api/providers?name=mine", method: "PATCH", body: { modelCapabilities: { ModelA: { inputModalities: ["text"] } } } }]);
  } finally { log.mockRestore(); }
});


test("provider edit rejects incomplete text-only targeting before contacting the server", async () => {
  const { requests, deps } = fakeRuntime();
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const flags of [["--text-only"], ["--model", "ModelA"], ["--model", " ModelA ", "--text-only"]]) {
      expect(await handleProviderRuntimeCommand("edit", ["mine", ...flags], deps)).toBe(2);
    }
    expect(requests).toHaveLength(0);
  } finally { error.mockRestore(); }
});

describe("ownership recovery advice does not assume injection is enabled", () => {
  for (const reason of ["ownership_undetermined", "integration_disabled"]) {
    test(`sidecar ${reason} does not promise sync will apply settings`, async () => {
      const { requests, deps } = fakeRuntime(() => ({
        ok: true, codexWebSearch: { applied: false, reason, retryable: true },
      }));
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(await handleAgentCommand(["sidecar", "web", "--enabled", "on"], deps)).toBe(0);
        expect(requests).toHaveLength(1);
        const text = log.mock.calls.flat().join("\n");
        expect(text).toContain("was not rewritten");
        expect(text).not.toContain("ocx sync");
        if (reason === "ownership_undetermined") expect(text).toContain("Resolve the reported config.toml read error");
        expect(text).toContain(reason === "ownership_undetermined"
          ? "ocx system settings --json" : "Enable Codex integration");
      } finally { log.mockRestore(); }
    });
  }
});

test("the fake runtime owns the loopback address the CLI dials", async () => {
  const { deps } = fakeRuntime();
  const port = Number(new URL(deps.baseUrl).port);
  let intruder: ReturnType<typeof Bun.serve> | undefined;
  try {
    intruder = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response(null, { status: 404 }) });
  } catch (error) {
    expect((error as { code?: string }).code).toBe("EADDRINUSE");
  }
  await intruder?.stop(true);
  expect(intruder).toBeUndefined();
});

test("Claude intercept start uses the management POST and preserves refusal exit status", async () => {
  const success = fakeRuntime();
  expect(await handleClaudeInterceptCommand(["start", "--json"], success.deps)).toBe(0);
  expect(success.requests).toEqual([{ path: "/api/claude-intercept/start", method: "POST", body: null }]);
  const refused = fakeRuntime(() => Response.json({ ok: false, reason: "port_in_use" }, { status: 409 }));
  expect(await handleClaudeInterceptCommand(["start", "--json"], refused.deps)).not.toBe(0);
  expect(refused.requests).toHaveLength(1);
});
