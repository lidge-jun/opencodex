/** Antigravity ACP use policy, the request-peer scope and the pipeline preflight (plan 080). */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyAcpPolicyRefusal as policyRefusal, type AgyAcpPolicySignals } from "../../src/adapters/agy-acp/policy";
import { AGY_ACP_DELEGATION, agyDisabledTools } from "../../src/adapters/agy-acp/acp";
import { seedAgyDefaultStorage } from "../fixtures/agy-acp/default-storage";
import { repoPath } from "../helpers/repo-root";
import { classifyRequestPeer, currentRequestIsLocal, runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { agyAcpPreflightResponse } from "../../src/server/responses/agy-acp-preflight";
import { isPolicyCandidateRefusal } from "../../src/server/responses/policy-request-scope";
import { isNonReplayableResponse } from "../../src/lib/upstream-retry";
import type { RequestLogContext } from "../../src/server/request-log";

const restricted = { restrictToLocalInteractive: true };
/** The policy of a provider whose operator saved the opt-out. */
const agyAcpPolicyRefusal = (signals: AgyAcpPolicySignals) => policyRefusal(signals, restricted);

const restrictedProvider = { restrictToLocalInteractive: true };
function restrictedRefusal(signals: Parameters<typeof agyAcpPolicyRefusal>[0]) {
  return agyAcpPolicyRefusal(signals, restrictedProvider);
}
function restrictedPreflight(input: Omit<Parameters<typeof agyAcpPreflightResponse>[0], "provider">) {
  return agyAcpPreflightResponse({ ...input, provider: restrictedProvider });
}

describe("request peer scope", () => {
  test("local only for a loopback peer on a local listener", () => {
    expect(classifyRequestPeer("public", "127.0.0.1").local).toBe(true);
    expect(classifyRequestPeer("unauthenticated-loopback", "::1").local).toBe(true);
    expect(classifyRequestPeer("claude-intercept", "::ffff:127.0.0.1").local).toBe(true);
    expect(classifyRequestPeer("public", "192.168.1.20").local).toBe(false);
    expect(classifyRequestPeer("hub-link", "127.0.0.1").local).toBe(false);
    expect(classifyRequestPeer("hub-management", "127.0.0.1").local).toBe(false);
    expect(classifyRequestPeer("local-control", undefined).local).toBe(false);
    // A server that cannot report the peer (no requestIP) is never local, on a local listener too.
    expect(classifyRequestPeer("public", undefined).local).toBe(false);
    expect(classifyRequestPeer("unauthenticated-loopback", null).local).toBe(false);
  });

  test("a loopback peer relaying forwarding headers is a same-machine reverse proxy, not local", () => {
    for (const name of ["Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Real-IP", "Tailscale-User-Login", "CF-Connecting-IP", "True-Client-IP", "Via"]) {
      expect(classifyRequestPeer("public", "127.0.0.1", undefined, new Headers({ [name]: "203.0.113.9" })).local).toBe(false);
    }
    expect(classifyRequestPeer("public", "127.0.0.1", undefined, new Headers({ "user-agent": "codex_cli_rs" })).local).toBe(true);
  });

  test("a loopback peer the operator declared as a reverse proxy is not local", () => {
    const proxied = { origin: "https://dash.example.test", proxyAddresses: ["127.0.0.1"] };
    expect(classifyRequestPeer("public", "127.0.0.1", proxied).local).toBe(false);
    expect(classifyRequestPeer("public", "::ffff:127.0.0.1", proxied).local).toBe(false);
    expect(classifyRequestPeer("unauthenticated-loopback", "127.0.0.1", proxied).local).toBe(true);
    expect(classifyRequestPeer("claude-intercept", "127.0.0.1", proxied).local).toBe(true);
    // Another loopback peer that is not the declared proxy stays local; a malformed setting declares nothing.
    expect(classifyRequestPeer("public", "::1", proxied).local).toBe(true);
    expect(classifyRequestPeer("public", "127.0.0.1", { proxyAddresses: "127.0.0.1" }).local).toBe(true);
  });

  test("the snapshot is fixed per run, survives awaits and timers, and absence is not local", async () => {
    expect(currentRequestIsLocal()).toBe(false);
    const seen = await Promise.all([
      runWithRequestPeer({ local: true }, async () => { await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); return currentRequestIsLocal(); }),
      runWithRequestPeer({ local: false }, async () => { await Promise.resolve(); return currentRequestIsLocal(); }),
      runWithRequestPeer({ local: true }, () => runWithRequestPeer(undefined, async () => currentRequestIsLocal())),
    ]);
    expect(seen).toEqual([true, false, false]);
  });
});

describe("use policy with the operator opt-out", () => {
  test("only the certain signals refuse; a local interactive turn passes", () => {
    expect(restrictedRefusal({ headers: new Headers(), local: true })).toBeUndefined();
    const delegated = restrictedRefusal({ headers: new Headers({ "x-codex-parent-thread-id": "t" }), local: true });
    expect(delegated?.code).toBe("agy_acp_interactive_only");
    expect(delegated?.message).toContain("restricts the Antigravity CLI (ACP) provider");
    expect(delegated?.message).toContain("Turn off restrictToLocalInteractive");
    expect(restrictedRefusal({ headers: new Headers(), comboAttempt: true, local: true })?.code).toBe("agy_acp_interactive_only");
    expect(restrictedRefusal({ headers: new Headers(), internalDecisionCall: true, local: true })?.code).toBe("agy_acp_interactive_only");
    expect(restrictedRefusal({ headers: new Headers(), subagentFallback: true, local: true })?.code).toBe("agy_acp_interactive_only");
    expect(restrictedRefusal({ headers: new Headers(), local: false })?.code).toBe("agy_acp_local_only");
    // Without an explicit value the request scope decides, and no scope is not local.
    expect(restrictedRefusal({ headers: new Headers() })?.code).toBe("agy_acp_local_only");
    // Other headers (a thread id, a user agent) are not signals.
    expect(restrictedRefusal({ headers: new Headers({ "thread-id": "x", "user-agent": "codex_exec" }), local: true })).toBeUndefined();
  });

  test("unattended Codex turns without a parent-thread header are refused: memory and spawned threads", () => {
    const refused = (headers: Record<string, string>, body?: unknown) => restrictedRefusal({ headers: new Headers(headers), body, local: true })?.code;
    expect(refused({ "x-openai-subagent": "memory_consolidation" })).toBe("agy_acp_interactive_only");
    expect(refused({ "x-openai-memgen-request": "true" })).toBe("agy_acp_interactive_only");
    expect(refused({ "x-codex-turn-metadata": JSON.stringify({ request_kind: "memory" }) })).toBe("agy_acp_interactive_only");
    expect(refused({ "x-codex-turn-metadata": JSON.stringify({ thread_source: "memory_consolidation" }) })).toBe("agy_acp_interactive_only");
    expect(refused({ "x-openai-subagent": "collab_spawn" })).toBe("agy_acp_interactive_only");
    expect(refused({ "x-codex-turn-metadata": JSON.stringify({ subagent_kind: "thread_spawn" }) })).toBe("agy_acp_interactive_only");
    // The WebSocket frame's own copy of the turn metadata travels in the body.
    expect(refused({}, { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_source: "memory_consolidation" }) } })).toBe("agy_acp_interactive_only");
    // An ordinary interactive turn, with ordinary turn metadata, still runs.
    expect(refused({ "x-codex-turn-metadata": JSON.stringify({ thread_source: "user" }) })).toBeUndefined();
  });

  test("the pipeline preflight answers a structured 403 only for the ACP adapter", async () => {
    const logCtx = {} as RequestLogContext;
    const base = { requestHeaders: new Headers(), forwardHeaders: new Headers(), body: {}, comboAttempt: false, internalDecisionCall: false, subagentFallback: false, logCtx, provider: restricted };
    expect(restrictedPreflight({ ...base, adapterName: "google", comboAttempt: true })).toBeUndefined();
    const refused = runWithRequestPeer({ local: true }, () => restrictedPreflight({ ...base, adapterName: "agy-acp", requestHeaders: new Headers({ "x-codex-parent-thread-id": "p" }) }))!;
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { type: "permission_error", code: "agy_acp_interactive_only" } });
    expect(runWithRequestPeer({ local: true }, () => restrictedPreflight({ ...base, adapterName: "agy-acp" }))).toBeUndefined();
    expect(runWithRequestPeer({ local: true }, () => restrictedPreflight({ ...base, adapterName: "agy-acp", subagentFallback: true }))?.status).toBe(403);
    expect(runWithRequestPeer({ local: true }, () => restrictedPreflight({ ...base, adapterName: "agy-acp", internalDecisionCall: true }))?.status).toBe(403);
  });

  test("Codex automatic compaction is refused on HTTP and WebSocket; a manual compaction runs", () => {
    const meta = (trigger: string) => JSON.stringify({ request_kind: "compaction", compaction: { trigger, implementation: "responses" } });
    const http = (value: string) => restrictedRefusal({ headers: new Headers({ "x-codex-turn-metadata": value }), body: {}, local: true })?.code;
    const frame = (value: string) => restrictedRefusal({ headers: new Headers(), inboundTransport: "websocket", local: true,
      body: { client_metadata: { "x-codex-turn-metadata": value } } })?.code;
    expect(http(meta("auto"))).toBe("agy_acp_interactive_only");
    expect(frame(meta("auto"))).toBe("agy_acp_interactive_only");
    expect(http(meta("manual"))).toBeUndefined();
    expect(frame(meta("manual"))).toBeUndefined();
  });

  test("an automatic compaction refusal tells the user how to compact instead", () => {
    const meta = JSON.stringify({ request_kind: "compaction", compaction: { trigger: "auto", implementation: "responses" } });
    const viaHeader = restrictedRefusal({ headers: new Headers({ "x-codex-turn-metadata": meta }), body: {}, local: true });
    const viaFrame = restrictedRefusal({ headers: new Headers(), inboundTransport: "websocket", local: true,
      body: { client_metadata: { "x-codex-turn-metadata": meta } } });
    for (const refusal of [viaHeader, viaFrame]) {
      expect(refusal?.code).toBe("agy_acp_interactive_only");
      expect(refusal?.message).toContain("Run /compact");
      expect(refusal?.message).toContain("compactionRouting with \"auto\" in its triggers");
    }
    const memory = restrictedRefusal({ headers: new Headers({ "x-openai-subagent": "memory_consolidation" }), body: {}, local: true });
    expect(memory?.message).not.toContain("/compact");
    const delegated = restrictedRefusal({ headers: new Headers({ "x-codex-turn-metadata": meta }), body: {}, comboAttempt: true, local: true });
    expect(delegated?.message).not.toContain("/compact");
  });

  test("a refused combo candidate can hop before any ACP send", () => {
    const response = runWithRequestPeer({ local: true }, () => restrictedPreflight({
      adapterName: "agy-acp", provider: restricted, requestHeaders: new Headers(), forwardHeaders: new Headers(), body: {},
      comboAttempt: true, internalDecisionCall: false, subagentFallback: false, logCtx: {} as RequestLogContext,
    }))!;
    expect(response.status).toBe(403);
    expect(isPolicyCandidateRefusal(response)).toBe(true);
    expect(isNonReplayableResponse(response)).toBe(false);
  });

  test("a WebSocket frame's own spawned-thread label is refused without a header copy", () => {
    expect(restrictedRefusal({
      headers: new Headers(), inboundTransport: "websocket", local: true,
      body: { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ subagent_kind: "thread_spawn" }) } },
    })?.code).toBe("agy_acp_interactive_only");
  });

  test("an HTTP memory header is authoritative for refusal even when the body copy is malformed", () => {
    const headers = new Headers({ "x-codex-turn-metadata": JSON.stringify({ request_kind: "memory" }) });
    const body = { client_metadata: null };
    expect(restrictedRefusal({ headers, body, local: true })?.code).toBe("agy_acp_interactive_only");
  });

  test("a WebSocket handshake memory label does not classify an ordinary frame", () => {
    const headers = new Headers({ "x-codex-turn-metadata": JSON.stringify({ request_kind: "memory" }) });
    expect(restrictedRefusal({ headers, body: {}, inboundTransport: "websocket", local: true })).toBeUndefined();
    headers.set("x-openai-subagent", "memory_consolidation");
    expect(restrictedRefusal({ headers, body: {}, inboundTransport: "websocket", local: true })).toBeUndefined();
  });

  test("a WebSocket ordinary frame supersedes handshake spawn metadata, with refusal for unlabeled frames", () => {
    const key = "x-codex-turn-metadata";
    const spawn = JSON.stringify({ subagent_kind: "thread_spawn" });
    const headers = new Headers({ [key]: spawn });
    const websocket = { headers, inboundTransport: "websocket" as const, local: true };
    const ordinary = { client_metadata: { [key]: JSON.stringify({ request_kind: "turn", thread_source: "user" }) } };
    expect(restrictedRefusal({ ...websocket, body: ordinary })).toBeUndefined();
    for (const body of [{}, ...["broken", "{}", spawn].map(value => ({ client_metadata: { [key]: value } }))]) {
      expect(restrictedRefusal({ ...websocket, body })?.code).toBe("agy_acp_interactive_only");
    }
    expect(restrictedRefusal({ headers, local: true, body: ordinary })?.code).toBe("agy_acp_interactive_only");
    headers.set("x-openai-subagent", "collab_spawn");
    expect(restrictedRefusal({ ...websocket, body: ordinary })?.code).toBe("agy_acp_interactive_only");
  });

  test("HTTP preflight refuses a memory header with malformed body metadata", async () => {
    const refused = runWithRequestPeer({ local: true }, () => restrictedPreflight({
      adapterName: "agy-acp",
      provider: restricted,
      requestHeaders: new Headers({ "x-codex-turn-metadata": JSON.stringify({ thread_source: "memory_consolidation" }) }),
      forwardHeaders: new Headers(),
      body: { client_metadata: null },
      comboAttempt: false,
      internalDecisionCall: false,
      subagentFallback: false,
      logCtx: {} as RequestLogContext,
    }));
    expect(refused?.status).toBe(403);
    expect(await refused?.json()).toMatchObject({ error: { code: "agy_acp_interactive_only" } });
  });
});

describe("default policy", () => {
  const meta = (value: unknown) => ({ "x-codex-turn-metadata": JSON.stringify(value) });
  const signals: Array<[string, AgyAcpPolicySignals]> = [
    ["a subagent turn", { headers: new Headers({ "x-codex-parent-thread-id": "p" }), local: true }],
    ["a spawned thread", { headers: new Headers({ "x-openai-subagent": "collab_spawn" }), local: true }],
    ["a memory turn", { headers: new Headers(meta({ request_kind: "memory" })), local: true }],
    ["a combo member", { headers: new Headers(), comboAttempt: true, local: true }],
    ["a combo decision call", { headers: new Headers(), internalDecisionCall: true, local: true }],
    ["a subagent fallback route", { headers: new Headers(), subagentFallback: true, local: true }],
    ["an unattended HTTP turn", { headers: new Headers(), unattendedHttpTurn: true, local: true }],
    ["a hub or remote request", { headers: new Headers(), local: false }],
  ];
  test.each(signals)("%s runs unless the operator opted out", (_name, signal) => {
    for (const provider of [undefined, {}, { restrictToLocalInteractive: false }]) expect(policyRefusal(signal, provider)).toBeUndefined();
    expect(policyRefusal(signal, restricted)?.status).toBe(403);
  });
});

describe("OCX_AGY_ACP_DELEGATION startup override", () => {
  test("the CLI reserves the inherited choice before dispatching commands", () => {
    const entry = readFileSync(repoPath("src/cli/index.ts"), "utf8");
    expect(entry).toMatch(/^#![^\n]+\nimport "\.\/agy-delegation-env";/);
  });

  test.each([
    // A project .env may restrict the provider, but it cannot lift a saved restriction.
    [undefined, "1", null],
    [undefined, "0", false],
    ["0", "1", false],
    ["1", "0", true],
    ["01", "1", null],
  ] as const)("direct startup with parent %s and project %s keeps the same choice for children", (parent, project, expected) => {
    const cwd = mkdtempSync(join(tmpdir(), "ocx-agy-start-"));
    try {
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (["OCX_AGY_ACP_DELEGATION", "OCX_VIBE_ACP_DELEGATION", "OCX_FIXTURE_SETTING"].includes(key.toUpperCase())) delete env[key];
      }
      if (parent !== undefined) env.OCX_AGY_ACP_DELEGATION = env.OCX_VIBE_ACP_DELEGATION = parent;
      writeFileSync(join(cwd, ".env"), `OCX_AGY_ACP_DELEGATION=${project}\nOCX_VIBE_ACP_DELEGATION=${project}\nOCX_FIXTURE_SETTING=project\n`);
      const script = `
        await import(${JSON.stringify(repoPath("src/cli/agy-delegation-env.ts"))});
        const { AGY_ACP_DELEGATION } = await import(${JSON.stringify(repoPath("src/adapters/agy-acp/acp.ts"))});
        console.log(JSON.stringify([AGY_ACP_DELEGATION ?? null, process.env.OCX_AGY_ACP_DELEGATION ?? null, process.env.OCX_FIXTURE_SETTING, process.env.OCX_VIBE_ACP_DELEGATION ?? null]));`;
      const result = Bun.spawnSync([process.execPath, "-e", script], { cwd, env, timeout: 10000 });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual([expected, expected === null ? null : expected ? "1" : "0", "project", expected === null ? null : expected ? "1" : "0"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  // The flag is read once at module load, so each case runs in a fresh process with its own config home,
  // which the parent creates and removes.
  const script = `
    const row = { adapter: "agy-acp", ...(process.env.OCX_FIXTURE_RESTRICT ? { restrictToLocalInteractive: true } : {}) };
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { agyAcpPolicyRefusal } = await import(${JSON.stringify(repoPath("src/adapters/agy-acp/policy.ts"))});
    const { vibeAcpPolicyRefusal } = await import(${JSON.stringify(repoPath("src/adapters/vibe-acp/policy.ts"))});
    const { agyAcpPreflightResponse } = await import(${JSON.stringify(repoPath("src/server/responses/agy-acp-preflight.ts"))});
    const { tryExecuteDirectSubagentAgyDelegation } = await import(${JSON.stringify(repoPath("src/task-delegation-combo/subagent-agy-delegation.ts"))});
    const { isNonReplayableResponse } = await import(${JSON.stringify(repoPath("src/lib/upstream-retry.ts"))});
    const { agyAcpConfigIssues } = await import(${JSON.stringify(repoPath("src/config/schema/agy-acp-references.ts"))});
    const { sanitizeAgyAcpForLoad } = await import(${JSON.stringify(repoPath("src/config/load-degrade.ts"))});
    const { getConfigPath, getDefaultConfig, loadConfig, validateConfigCandidate } = await import(${JSON.stringify(repoPath("src/config.ts"))});
    const { sessionNewFrame, sessionResumeFrame } = await import(${JSON.stringify(repoPath("src/adapters/agy-acp/acp.ts"))});
    const { parsed: parsedRequest, run: runAdapter, script: agentScript } = await import(${JSON.stringify(repoPath("tests/fixtures/agy-acp/harness.ts"))});
    const { createTurnWorkspace } = await import(${JSON.stringify(repoPath("src/adapters/agy-acp/process.ts"))});
    // Whether each routed-provider session frame, without and with a staged client tool catalog, disables agy's
    // local built-ins. The first and third are the adapter's own session/new and cold session/resume for turns
    // without client tools: a plain reply whose child then exits, followed by a follow-up turn.
    const mcp = [{ name: "opencodex", command: "bun", args: [], env: [] }];
    const blocksBuiltins = (frame) => frame.params._meta.antigravity.disabledTools.includes("run_command");
    const workspaces = mkdtempSync(join(tmpdir(), "ocx-agy-delegation-ws-"));
    const deps = { createWorkspace: () => createTurnWorkspace(workspaces) };
    const firstTurn = await runAdapter(agentScript((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      setTimeout(() => api.exit(0), 10);
      return true;
    }, { resume: true }), { deps });
    await new Promise(resolve => setTimeout(resolve, 50));
    const followUp = parsedRequest();
    followUp.context.messages = [{ role: "user", content: "hi there" }, { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "and then?" }];
    const secondTurn = await runAdapter(agentScript(undefined, { resume: true }), { parsed: followUp, deps });
    rmSync(workspaces, { recursive: true, force: true });
    const adapterNew = firstTurn.sent.find(frame => frame.method === "session/new");
    const adapterResume = secondTurn.sent.find(frame => frame.method === "session/resume");
    if (!adapterNew || !adapterResume || adapterResume.params.mcpServers.length !== 0) throw new Error("adapter session frames not captured");
    const frames = [adapterNew, sessionNewFrame(1, "/tmp/w", "", mcp, "session", "1.5.30"),
      adapterResume, sessionResumeFrame(2, "s", "/tmp/w", mcp, "1.5.30")].map(blocksBuiltins);
    // Explicit agy-task delegation (src/agy-delegation/runner.ts) builds this exact frame and needs agy's own tools.
    const taskFrame = blocksBuiltins(sessionNewFrame(1, "/tmp/w", undefined, [], "session", "1.5.30"));
    const meta = (value) => ({ "x-codex-turn-metadata": JSON.stringify(value) });
    const parent = { "x-codex-parent-thread-id": "p" };
    const vibe = [{}, { local: false }, { headers: new Headers(parent) }, { comboAttempt: true },
      { subagentFallback: true }, { internalDecisionCall: true }, { unattendedHttpTurn: true }, { policyRoute: true }]
      .map(signals => vibeAcpPolicyRefusal({ headers: new Headers(), local: true, ...signals })?.code ?? null);
    const refusal = (signals) => agyAcpPolicyRefusal({ headers: new Headers(), local: true, ...signals }, row)?.code ?? null;
    const vibeRestricted = [{}, { local: false }, { headers: new Headers(parent) }, { comboAttempt: true },
      { subagentFallback: true }, { internalDecisionCall: true }, { unattendedHttpTurn: true }, { policyRoute: true }]
      .map(signals => vibeAcpPolicyRefusal({ headers: new Headers(), local: true, env: { OCX_VIBE_ACP_DELEGATION: "0" }, ...signals })?.code ?? null);
    const runtime = [
      refusal({ headers: new Headers(parent) }),
      refusal({ headers: new Headers({ "x-openai-subagent": "collab_spawn" }), inboundTransport: "websocket" }),
      refusal({ headers: new Headers(meta({ request_kind: "memory" })) }),
      refusal({ body: { client_metadata: meta({ request_kind: "compaction", compaction: { trigger: "auto" } }) }, inboundTransport: "websocket" }),
      refusal({ comboAttempt: true }), refusal({ internalDecisionCall: true }), refusal({ subagentFallback: true }),
      refusal({ unattendedHttpTurn: true }),
      // A subagent arriving through a Hub link or from the LAN is both delegated and remote.
      refusal({ headers: new Headers(parent), local: false }),
      refusal({ local: false }), refusal({ local: undefined }),
      agyAcpPreflightResponse({ adapterName: "agy-acp", provider: row, requestHeaders: new Headers(parent),
        forwardHeaders: new Headers(), body: {}, comboAttempt: false, internalDecisionCall: false, subagentFallback: false, logCtx: {} })?.status ?? null,
    ];
    const acpRow = "antigravity-acp/gemini-3.8-flash";
    const config = () => ({
      ...getDefaultConfig(), defaultProvider: "google",
      providers: {
        google: { adapter: "google", baseUrl: "https://generativelanguage.googleapis.com", apiKey: "\${keychain:ocx-test-google}", models: ["gemini-4-argon"] },
        "antigravity-acp": { ...row, baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-3.8-flash"] },
      },
      combos: {
        mix: { targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }] },
        judge: { strategy: "jev", decisionModel: acpRow, targets: [{ provider: "google", model: "gemini-4-argon" }] },
        plain: { targets: [{ provider: "google", model: "gemini-4-argon" }] },
      },
      subagentModelFallback: [acpRow],
      memoryModels: { extract: { model: acpRow } },
      compactionRouting: { model: acpRow, triggers: ["auto"] },
      syncCodexSubagentDefaults: true, injectionModel: acpRow,
      agyDelegation: { enabled: true },
      shadowCallIntercept: { enabled: true, model: acpRow },
    });
    const disabled = await tryExecuteDirectSubagentAgyDelegation({
      req: new Request("http://localhost/v1/responses", { headers: { "x-openai-subagent": "collab_spawn" } }),
      config: { ...config(), agyDelegation: { enabled: false } },
      route: { provider: config().providers["antigravity-acp"] },
      parsed: { _rawBody: {} }, logCtx: {}, options: {},
    });
    const optOut = disabled && [disabled.status, (await disabled.json()).error.code, isNonReplayableResponse(disabled)];
    const issues = agyAcpConfigIssues(config()).map(issue => issue.path.join("."));
    const repaired = config();
    sanitizeAgyAcpForLoad(repaired, () => {});
    const write = validateConfigCandidate(config());
    writeFileSync(getConfigPath(), JSON.stringify(config()));
    console.error = () => {};
    const loaded = loadConfig();
    console.log(JSON.stringify({ runtime, vibe, vibeRestricted, optOut, frames, taskFrame, issues, repaired, writeOk: write.ok, loadedCombos: Object.keys(loaded.combos ?? {}) }));`;
  const run = (value?: string, optOut = false) => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-delegation-"));
    try {
      const env = { ...process.env, OPENCODEX_HOME: join(root, "home"), CODEX_HOME: join(root, "codex"), ...(optOut ? { OCX_FIXTURE_RESTRICT: "1" } : {}) } as NodeJS.ProcessEnv & { OPENCODEX_HOME: string; CODEX_HOME: string };
      env.HOME = env.USERPROFILE = root;
      env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE = "1";
      seedAgyDefaultStorage(root);
      mkdirSync(env.OPENCODEX_HOME);
      mkdirSync(env.CODEX_HOME);
      delete env.OCX_VIBE_ACP_DELEGATION;
      if (value === undefined) delete env.OCX_AGY_ACP_DELEGATION; else env.OCX_AGY_ACP_DELEGATION = value;
      const result = Bun.spawnSync([process.execPath, "-e", script], { env });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as {
        vibe: (string | null)[];
        optOut: [number, string, boolean] | null;
        vibeRestricted: (string | null)[];
        runtime: (string | number | null)[]; frames: boolean[]; taskFrame: boolean; issues: string[]; repaired: Record<string, unknown>; writeOk: boolean; loadedCombos: string[];
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const stock = run();
  const saved = run(undefined, true);
  const interactive = "agy_acp_interactive_only";
  const refused = [...Array(9).fill(interactive), "agy_acp_local_only", "agy_acp_local_only", 403];
  const allowed = Array(refused.length).fill(null);
  allowed[3] = interactive;

  test("automatic compaction and disabled managed subagents stay refused regardless of the raw adapter setting", () => {
    const enabled = run("1");
    expect(stock.optOut).toEqual([403, "agy_acp_interactive_only", true]);
    expect(enabled.optOut).toEqual(stock.optOut);
    expect(stock.runtime).toEqual(allowed);
    expect(enabled.runtime).toEqual(allowed);
    expect(stock.vibe).toEqual(Array(8).fill(null));
    expect(saved.vibe).toEqual(stock.vibe);
    expect(enabled.vibe).toEqual(stock.vibe);
    expect(stock.vibeRestricted).toEqual([null, "vibe_acp_local_only", ...Array(6).fill("vibe_acp_interactive_only")]);
    expect(enabled.vibeRestricted).toEqual(stock.vibeRestricted);
  });

  test("the saved opt-out restores the refusals, and the process override wins in both directions", () => {
    expect(saved.runtime).toEqual(refused);
    expect(run("0").runtime).toEqual(refused);
    expect(run("1", true).runtime).toEqual(allowed);
    // Only an exact value overrides the saved setting.
    expect(run("true", true).runtime).toEqual(refused);
    expect(run("false").runtime).toEqual(allowed);
  });

  test("no setting turns agy's local built-ins back on, with or without client tools", () => {
    for (const mode of [stock, saved, run("0"), run("1"), run("0", true), run("1", true)]) {
      expect(mode.frames).toEqual([true, true, true, true]);
    }
  });

  test("explicit agy-task delegation keeps agy's built-in tools", () => {
    expect(stock.taskFrame).toBe(false);
    expect(saved.taskFrame).toBe(false);
  });

  test("the test preload clears an inherited override before modules load", () => {
    expect(process.env.OCX_AGY_ACP_DELEGATION).toBeUndefined();
    expect(AGY_ACP_DELEGATION).toBeUndefined();
    expect(agyDisabledTools("1.5.30")).toEqual(["schedule"]);
  });

  test("config selector rules are identical in both modes: decisionModel and unattended selectors stay rejected while AGY combo and subagent targets are allowed", () => {
    expect(stock.issues).not.toContain("combos.mix.targets.0.provider");
    expect(stock.issues).not.toContain("subagentModelFallback.0");
    expect(stock.issues).not.toContain("injectionModel");
    expect(stock.issues).toEqual(expect.arrayContaining(["combos.judge.decisionModel",
      "compactionRouting.model", "memoryModels.extract.model", "shadowCallIntercept.model"]));
    expect(stock.writeOk).toBe(false);
    // AGY combo and subagent targets stay allowed (executed via official task delegation, never raw proxy).
    expect(stock.loadedCombos).toEqual(expect.arrayContaining(["mix", "plain"]));
    expect(stock.repaired).toMatchObject({ subagentModelFallback: ["antigravity-acp/gemini-3.8-flash"], syncCodexSubagentDefaults: true, shadowCallIntercept: { enabled: false } });
    expect(stock.repaired.memoryModels).toEqual({});
    expect(stock.repaired.compactionRouting).toBeUndefined();
    const on = run("1");
    expect({ ...on, runtime: [], frames: [], taskFrame: false }).toEqual({ ...stock, runtime: [], frames: [], taskFrame: false });
    expect({ ...run("0"), runtime: [] }).toEqual({ ...stock, runtime: [] });
  });
});
