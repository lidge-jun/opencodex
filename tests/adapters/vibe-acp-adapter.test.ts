/**
 * Mistral Vibe over ACP (#9569): the adapter drives a fake `vibe-acp` (tests/fixtures/vibe-acp) through
 * a real child process, so the scoped environment, the private workspace, permission denial,
 * cancellation and the fixed error wording are observed on an actual process boundary.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildVibePrompt, classifyVibeError, MAX_ACP_PROMPT_BYTES } from "../../src/adapters/vibe-acp/acp";
import { createVibeAcpAdapter, type VibeAcpDeps } from "../../src/adapters/vibe-acp/adapter";
import { resolveVibeAcpBinary, vibeAcpInstallCandidates } from "../../src/adapters/vibe-acp/binary";
import { InvalidProviderEgressError, isDeniedVibeEnvKey, vibeAcpEnv } from "../../src/adapters/vibe-acp/env";
import { vibeAcpPolicyRefusal } from "../../src/adapters/vibe-acp/policy";
import { createVibeTurnWorkspace } from "../../src/adapters/vibe-acp/process";
import type { IncomingMeta } from "../../src/adapters/base";
import { fetchProviderModels } from "../../src/codex/catalog/provider-models";
import { enrichProviderFromRegistry } from "../../src/providers/derive";
import type { AdapterEvent, OcxParsedRequest } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fixturePath } from "../helpers/repo-root";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTreeWithRetry(root); });
const posix = describe.skipIf(process.platform === "win32");
const shellLiteral = (value: string): string => "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** A wrapper that bakes the scenario and the record file in, as the scoped env strips test variables. */
function fakeVibe(scenario: string) {
  const root = mkdtempSync(join(tmpdir(), "ocx-vibe-acp-test-"));
  roots.push(root);
  const record = join(root, "record.jsonl");
  const scenarioFile = join(root, "scenario");
  writeFileSync(scenarioFile, scenario);
  const wrapper = join(root, "vibe-acp");
  writeFileSync(wrapper, `#!/bin/sh
VIBE_FAKE_SCENARIO_FILE=${shellLiteral(scenarioFile)} VIBE_FAKE_RECORD_FILE=${shellLiteral(record)} exec ${shellLiteral(process.execPath)} ${shellLiteral(fixturePath("vibe-acp/fake-vibe-acp.ts"))} "$@"
`);
  chmodSync(wrapper, 0o755);
  const workspaces: string[] = [];
  const records = () => existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { root, wrapper, records, workspaces };
}

const HOST_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/vibe-user", HTTPS_PROXY: "http://proxy.local:3128",
  MISTRAL_API_KEY: "host-mistral-key", OPENCODEX_API_KEY: "host-opencodex-key", GITHUB_TOKEN: "host-github-token",
  ANTHROPIC_API_KEY: "host-anthropic-key", VIBE_SECRET: "host-vibe-secret",
} as NodeJS.ProcessEnv;

function parsedRequest(text = "Explain how this project runs its tests."): OcxParsedRequest {
  return {
    modelId: "mistral-vibe-acp/vibe", stream: true, options: {},
    context: { systemPrompt: ["Answer briefly."], messages: [{ role: "user", content: text, timestamp: 0 }] },
  } as OcxParsedRequest;
}

function incoming(overrides: Partial<IncomingMeta> = {}): IncomingMeta & { sends: number[] } {
  const sends: number[] = [];
  return { headers: new Headers(), translatorBudget: createTestTranslatorBudget(), onPhysicalSend: send => { sends.push(send.ordinal); }, sends, ...overrides };
}

async function runTurn(fake: ReturnType<typeof fakeVibe>, extra: Partial<VibeAcpDeps> = {}, meta = incoming(), request = parsedRequest(), row: Record<string, unknown> = {}) {
  const events: AdapterEvent[] = [];
  const adapter = createVibeAcpAdapter({ adapter: "vibe-acp", baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides", ...row }, {
    resolveBinary: () => fake.wrapper, hostEnv: HOST_ENV, local: true,
    createWorkspace: async () => { const ws = await createVibeTurnWorkspace(join(fake.root, "ocx-home")); fake.workspaces.push(ws.dir); return ws; },
    ...extra,
  });
  await adapter.runTurn!(request, meta, event => { events.push(event); });
  return { events, meta };
}

const errorOf = (events: AdapterEvent[]) => events.find((event): event is Extract<AdapterEvent, { type: "error" }> => event.type === "error");

posix("Mistral Vibe ACP turn", () => {
  test("streams Vibe's answer from an empty private workspace with no API key in the child environment", async () => {
    const fake = fakeVibe("answer");
    const { events, meta } = await runTurn(fake);
    expect(events.map(event => event.type)).toEqual(["thinking_delta", "text_delta", "done"]);
    expect(events.find(event => event.type === "text_delta")).toMatchObject({ text: expect.stringContaining("vibe says hello") });
    expect(meta.sends).toEqual([1]);
    const [launch] = fake.records();
    expect(launch.args).toEqual([]);
    expect(launch.cwd).toBe(fake.workspaces[0]);
    expect(launch.cwd).toContain("ocx-vibe-acp-");
    for (const key of ["MISTRAL_API_KEY", "OPENCODEX_API_KEY", "GITHUB_TOKEN", "ANTHROPIC_API_KEY", "VIBE_SECRET"]) expect(launch.env[key]).toBeUndefined();
    expect(JSON.stringify(launch.env)).not.toContain("host-");
    expect(launch.env).toMatchObject({ HOME: "/home/vibe-user", HTTPS_PROXY: "http://proxy.local:3128", NO_COLOR: "1" });
    expect(launch.env.TMPDIR.startsWith(fake.workspaces[0])).toBe(true);
    expect(existsSync(fake.workspaces[0]!)).toBe(false);
  });

  test("a signed-out Vibe stops with a fixed sign-in message and never echoes the agent's text", async () => {
    const fake = fakeVibe("signed-out");
    const { events, meta } = await runTurn(fake);
    expect(events).toHaveLength(1);
    expect(errorOf(events)).toMatchObject({ status: 401, errorType: "authentication_error", code: "vibe_acp_auth_required", retryable: false });
    expect(errorOf(events)!.message).not.toContain("sk-nevershow");
    expect(meta.sends).toEqual([]);
  });

  test("an exhausted Vibe allowance stops as a non-retryable 429 that says it is not retried on the API", async () => {
    const fake = fakeVibe("allowance");
    const { events } = await runTurn(fake);
    expect(events).toHaveLength(1);
    expect(errorOf(events)).toMatchObject({ status: 429, errorType: "rate_limit_error", code: "vibe_acp_allowance_exhausted", retryable: false });
    expect(errorOf(events)!.message).toContain("does not retry this turn with a Mistral API key");
    expect(errorOf(events)!.message).not.toContain("Vibe plan");
  });

  test("a missing executable stops before any process or workspace", async () => {
    const fake = fakeVibe("answer");
    const { events } = await runTurn(fake, { resolveBinary: () => join(fake.root, "missing", "vibe-acp") });
    expect(errorOf(events)).toMatchObject({ status: 503, code: "vibe_acp_unavailable" });
    expect(errorOf(events)!.message).toContain("uv tool install mistral-vibe");
    expect(fake.records()).toEqual([]);
    expect(fake.workspaces).toEqual([]);
  });

  test("every permission request from Vibe is declined", async () => {
    const fake = fakeVibe("permission");
    const { events } = await runTurn(fake);
    expect(events.find(event => event.type === "text_delta")).toMatchObject({ text: "permission outcome cancelled" });
    expect(events.at(-1)).toEqual({ type: "done" });
  });

  test("Stop sends session/cancel, emits no error, and reaps the agent and its workspace", async () => {
    const fake = fakeVibe("slow");
    const controller = new AbortController();
    const events: AdapterEvent[] = [];
    const adapter = createVibeAcpAdapter({ adapter: "vibe-acp", baseUrl: "" }, {
      resolveBinary: () => fake.wrapper, hostEnv: HOST_ENV, local: true,
      createWorkspace: async () => { const ws = await createVibeTurnWorkspace(join(fake.root, "ocx-home")); fake.workspaces.push(ws.dir); return ws; },
    });
    const turn = adapter.runTurn!(parsedRequest(), incoming({ abortSignal: controller.signal }), event => {
      events.push(event);
      if (event.type === "text_delta") controller.abort();
    });
    await turn;
    expect(events.map(event => event.type)).toEqual(["text_delta"]);
    expect(fake.records().some(record => record.cancelled === "vibe-1")).toBe(true);
    expect(existsSync(fake.workspaces[0]!)).toBe(false);
  });

  test("D7 default-open allows delegated/remote turns while opt-out restricts before anything starts", async () => {
    const fake = fakeVibe("answer");
    // Default-open D7 allows subagent, combo, and remote turns while keeping tool/shell lockdown active.
    const openCombo = await runTurn(fake, {}, incoming({ comboAttempt: true }));
    expect(openCombo.events.at(-1)).toEqual({ type: "done" });
    const openSubagent = await runTurn(fake, {}, incoming({ headers: new Headers({ "x-codex-parent-thread-id": "parent" }) }));
    expect(openSubagent.events.at(-1)).toEqual({ type: "done" });
    const openRemote = await runTurn(fake, { local: false });
    expect(openRemote.events.at(-1)).toEqual({ type: "done" });

    // Opt-out via restrictToLocalInteractive or OCX_VIBE_ACP_DELEGATION=0 refuses before process/workspace creation.
    const priorCount = fake.records().length;
    const priorWorkspaces = fake.workspaces.length;
    const rowRestricted = await runTurn(fake, {}, incoming({ comboAttempt: true }), parsedRequest(), { restrictToLocalInteractive: true });
    expect(errorOf(rowRestricted.events)?.code).toBe("vibe_acp_interactive_only");
    const combo = await runTurn(fake, { restrictToLocalInteractive: true }, incoming({ comboAttempt: true }));
    expect(errorOf(combo.events)).toMatchObject({ status: 403, errorType: "permission_error", code: "vibe_acp_interactive_only" });
    const subagent = await runTurn(fake, { hostEnv: { ...HOST_ENV, OCX_VIBE_ACP_DELEGATION: "0" } }, incoming({ headers: new Headers({ "x-codex-parent-thread-id": "parent" }) }));
    expect(errorOf(subagent.events)).toMatchObject({ code: "vibe_acp_interactive_only" });
    const remote = await runTurn(fake, { local: false, restrictToLocalInteractive: true });
    expect(errorOf(remote.events)).toMatchObject({ status: 403, code: "vibe_acp_local_only" });
    // Explicit OCX_VIBE_ACP_DELEGATION=1 overrides restrictToLocalInteractive=true.
    const forcedOpen = await runTurn(fake, { local: false, restrictToLocalInteractive: true, hostEnv: { ...HOST_ENV, OCX_VIBE_ACP_DELEGATION: "1" } });
    expect(forcedOpen.events.at(-1)).toEqual({ type: "done" });
    expect(fake.records().length).toBe(priorCount + 1);
    expect(fake.workspaces.length).toBe(priorWorkspaces + 1);
  });

  test("a key saved on the row never reaches the agent, and the row's proxy replaces the host's", async () => {
    const fake = fakeVibe("answer");
    await runTurn(fake, {}, incoming(), parsedRequest(), { apiKey: "row-key-must-not-leak", proxy: "http://row-proxy.local:8080", noProxy: "internal.example" });
    const env = fake.records()[0]!.env as Record<string, string>;
    expect(JSON.stringify(env)).not.toContain("row-key-must-not-leak");
    expect(env.HTTPS_PROXY).toBe("http://row-proxy.local:8080/");
    expect(env.NO_PROXY).toBe("internal.example,127.0.0.1,localhost,::1");
  });

  test("a malformed row proxy fails the turn before anything is spawned", async () => {
    const fake = fakeVibe("answer");
    const { events } = await runTurn(fake, {}, incoming(), parsedRequest(), { proxy: "ftp://bad proxy" });
    expect(errorOf(events)).toMatchObject({ status: 400, errorType: "invalid_request_error", code: "vibe_acp_invalid_proxy", retryable: false });
    expect(fake.records()).toEqual([]);
    expect(existsSync(fake.workspaces[0]!)).toBe(false);
  });
});

describe("Mistral Vibe ACP pure parts", () => {
  test("the absolute override wins, a relative one is refused, and ~/.local/bin is found under a minimal PATH", () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-vibe-home-"));
    roots.push(home);
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    const local = join(home, ".local", "bin", "vibe-acp");
    writeFileSync(local, "#!/bin/sh\n");
    chmodSync(local, 0o755);
    expect(resolveVibeAcpBinary({ OPENCODEX_VIBE_ACP_BIN: "/opt/vibe/vibe-acp", HOME: home }, () => "/usr/bin/vibe-acp", "linux")).toBe("/opt/vibe/vibe-acp");
    expect(resolveVibeAcpBinary({ OPENCODEX_VIBE_ACP_BIN: "vibe-acp", HOME: home }, () => "/usr/bin/vibe-acp", "linux")).toBeUndefined();
    expect(resolveVibeAcpBinary({ HOME: home }, () => "/usr/bin/vibe-acp", "darwin")).toBe("/usr/bin/vibe-acp");
    if (process.platform !== "win32") {
      expect(resolveVibeAcpBinary({ HOME: home }, () => null, "darwin")).toBe(local);
      chmodSync(local, 0o644);
      expect(resolveVibeAcpBinary({ HOME: home }, () => null, "darwin")).not.toBe(local);
    }
    expect(vibeAcpInstallCandidates({ HOME: home }, "win32")).toEqual([]);
  });

  test("the child environment is an allowlist that pins tool/MCP/connector lockdown and never carries a provider credential", () => {
    const env = vibeAcpEnv({ tmp: "/tmp/ws/.tmp" }, undefined, {
      ...HOST_ENV,
      SHELL_HISTORY: "x",
      MISTRAL_BASE_URL: "https://api.mistral.ai",
      VIBE_ENABLE_AUTO_APPROVE: "true",
      VIBE_DEFAULT_APPROVAL_POLICY: "auto-approve",
      VIBE_ENABLED_TOOLS: '["bash"]',
      VIBE_ENABLE_MCP: "true",
      VIBE_ENABLE_CONNECTORS: "true",
    });
    expect(Object.keys(env).sort()).toEqual([
      "HOME",
      "HTTPS_PROXY",
      "NO_COLOR",
      "PATH",
      "TEMP",
      "TMP",
      "TMPDIR",
      "VIBE_DEFAULT_APPROVAL_POLICY",
      "VIBE_DISABLED_TOOLS",
      "VIBE_ENABLE_AUTO_APPROVE",
      "VIBE_ENABLE_CONNECTORS",
      "VIBE_ENABLE_MCP",
      "VIBE_INCLUDE_PROJECT_CONTEXT",
      "VIBE_MCP_SERVERS",
    ]);
    expect(env.VIBE_ENABLE_AUTO_APPROVE).toBe("false");
    expect(env.VIBE_DEFAULT_APPROVAL_POLICY).toBe("ask");
    expect(env.VIBE_DISABLED_TOOLS).toBe('["*"]');
    expect(env.VIBE_MCP_SERVERS).toBe("[]");
    expect(env.VIBE_ENABLE_MCP).toBe("false");
    expect(env.VIBE_ENABLE_CONNECTORS).toBe("false");
    expect(env.VIBE_INCLUDE_PROJECT_CONTEXT).toBe("false");
    for (const key of [
      "MISTRAL_API_KEY",
      "MISTRAL_BASE_URL",
      "OPENCODEX_HOME",
      "OCX_TOKEN",
      "X_ACCESS_TOKEN",
      "SOME_SECRET",
      "DB_PASSWORD",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "VIBE_ENABLE_AUTO_APPROVE",
      "VIBE_DEFAULT_APPROVAL_POLICY",
      "VIBE_ENABLED_TOOLS",
      "VIBE_ENABLE_CONNECTORS",
      "VIBE_TOKEN_STORE",
      "VIBE_TEST_DISABLE_KEYRING",
    ]) {
      expect(isDeniedVibeEnvKey(key), key).toBe(true);
    }
    for (const key of ["PATH", "HOME", "HTTPS_PROXY", "SSL_CERT_FILE"]) expect(isDeniedVibeEnvKey(key), key).toBe(false);
  });

  test("row egress: direct drops inherited proxies, noProxy joins the host list, malformed values throw", () => {
    const host = { ...HOST_ENV, NO_PROXY: "corp.example" };
    const direct = vibeAcpEnv({ tmp: "/t" }, { proxy: null }, host);
    expect(direct.HTTPS_PROXY).toBeUndefined();
    expect(direct.NO_PROXY).toBeUndefined();
    const inherited = vibeAcpEnv({ tmp: "/t" }, { noProxy: ["internal.example"] }, host);
    expect(inherited.HTTPS_PROXY).toBe("http://proxy.local:3128");
    expect(inherited.NO_PROXY).toBe("corp.example,internal.example");
    expect(() => vibeAcpEnv({ tmp: "/t" }, { proxy: "ftp://bad proxy" }, host)).toThrow(InvalidProviderEgressError);
    expect(() => vibeAcpEnv({ tmp: "/t" }, { proxy: 42 as never }, host)).toThrow(InvalidProviderEgressError);
  });

  test("a route a routing profile chose is allowed by default (D7) and refused when restricted", () => {
    expect(vibeAcpPolicyRefusal({ headers: new Headers(), local: true, env: {} })).toBeUndefined();
    expect(vibeAcpPolicyRefusal({ headers: new Headers(), local: true, policyRoute: true, env: {} })).toBeUndefined();
    expect(vibeAcpPolicyRefusal({ headers: new Headers(), local: true, policyRoute: true, restrictToLocalInteractive: true, env: {} })).toMatchObject({ status: 403, code: "vibe_acp_interactive_only" });
    expect(vibeAcpPolicyRefusal({ headers: new Headers(), local: true, policyRoute: true, env: { OCX_VIBE_ACP_DELEGATION: "0" } })).toMatchObject({ status: 403, code: "vibe_acp_interactive_only" });
    expect(vibeAcpPolicyRefusal({ headers: new Headers(), local: true, policyRoute: true, restrictToLocalInteractive: true, env: { OCX_VIBE_ACP_DELEGATION: "1" } })).toBeUndefined();
  });

  test("model discovery never fetches the identity URL, even with live models switched on", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-vibe-models-"));
    roots.push(home);
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    // Any request the catalog sends, by any fetch reference, lands here.
    const requests: string[] = [];
    const listing = Bun.serve({ port: 0, fetch: req => { requests.push(new URL(req.url).pathname); return Response.json({ data: [{ id: "listed" }] }); } });
    try {
      const custom = { adapter: "vibe-acp", baseUrl: `http://127.0.0.1:${listing.port}/v1`, allowPrivateNetwork: true, models: ["vibe"] };
      enrichProviderFromRegistry("my-vibe", custom as never);
      expect((custom as { liveModels?: boolean }).liveModels).toBe(false);
      // The canonical row is keyless, so a generic listing would be sent without any credential.
      for (const name of ["mistral-vibe-acp", "my-vibe"]) {
        const rows = await fetchProviderModels(name, { ...custom, keyOptional: true, liveModels: true } as never, 60_000);
        expect(rows.map(row => row.id)).toEqual(["vibe"]);
      }
      expect(requests).toEqual([]);
    } finally {
      await listing.stop(true);
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
    }
  });

  test("errors are classified by code and shape without exposing their text", () => {
    expect(classifyVibeError({ code: -32000, message: "anything" })).toBe("auth_required");
    expect(classifyVibeError({ code: -31001, message: "custom provider phrasing" })).toBe("allowance_exhausted");
    expect(classifyVibeError({ code: -32603, message: "You are not signed in" })).toBe("auth_required");
    expect(classifyVibeError({ code: -32603, message: "Usage limit reached" })).toBe("allowance_exhausted");
    expect(classifyVibeError({ code: -32603, message: "boom", data: { status: 429 } })).toBe("allowance_exhausted");
    expect(classifyVibeError({ code: -32603, message: "internal error" })).toBe("protocol");
  });

  test("the prompt keeps the latest user turn when history overflows the budget", () => {
    const request = parsedRequest("LATEST QUESTION");
    request.context.messages.unshift(
      { role: "user", content: "old ".repeat(30_000), timestamp: 0 },
      { role: "assistant", content: [{ type: "text", text: "old answer" }, { type: "toolCall", id: "c1", name: "shell", arguments: { cmd: "ls" } }], timestamp: 0 },
      { role: "toolResult", toolCallId: "c1", toolName: "shell", content: "README.md", isError: false, timestamp: 0 },
    );
    const prompt = buildVibePrompt(request, 2_000);
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(2_000);
    expect(prompt).toContain("System instructions:\nAnswer briefly.");
    expect(prompt.endsWith("User:\nLATEST QUESTION")).toBe(true);
    expect(prompt).toContain("[tool result shell]\nREADME.md");
    expect(prompt).not.toContain("old old old old");
    expect(Buffer.byteLength(buildVibePrompt(parsedRequest("x".repeat(400_000))), "utf8")).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
  });
});
