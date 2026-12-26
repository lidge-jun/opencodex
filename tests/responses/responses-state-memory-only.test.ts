/**
 * #10241 — Opt-in process-wide memory-only mode for the Responses continuation cache.
 *
 * Covers:
 * - Config schema, write-time validation, load degradation warnings, CLI startup-only note,
 *   and live startup binding via `setLiveStateStoreConfig`.
 * - Seeded-disk acceptance test: pre-existing `responses-state.json`, spill file, and temp
 *   file are neither loaded nor modified (bytes & timestamps stay identical across traffic,
 *   memory pressure, eviction, sweeps, shutdown, and restart).
 * - Fresh-home acceptance test: zero temporary or final snapshot/spill writes during
 *   multi-turn traffic, oversized admission, RAM & app-owned memory pressure, TTL sweeps,
 *   and graceful shutdown.
 * - Authenticated multi-turn replay (HTTP + WebSocket), tool-call/result pairs, caller/thread
 *   isolation, and explicit `previous_response_not_found` misses after eviction or restart.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as atomicWrite from "../../src/config/atomic-write";
import { configSchema } from "../../src/config/schema/config-schema";
import { getDefaultConfig, readConfigDiagnostics, saveConfig, validateConfigCandidate } from "../../src/config";
import { startupOnlyConfigNotes } from "../../src/cli/config-command";
import {
  configureAppOwnedMemoryBudget,
  DEFAULT_APP_OWNED_MEMORY_BUDGET_BYTES,
  enforceAppOwnedMemoryBudget,
} from "../../src/lib/app-owned-memory";
import { registerDefaultAppOwnedMemoryStores } from "../../src/lib/app-owned-memory-stores";
import { setLiveStateStoreConfig } from "../../src/lib/state-store-registrations";
import {
  clearResponseStateForTests,
  clearResponseStateMemoryForTests,
  configureResponseStatePersistence,
  evictOldestResponseContinuationForBudget,
  expandPreviousResponseInput,
  flushResponseState,
  isResponseStateMemoryOnly,
  previousResponseReplayFailure,
  rememberResponseState,
  resolveResponseStatePersistence,
  responseAdmissionCountersForTests,
  RESPONSE_TTL_MS,
  responseStateMetrics,
  responseStatePersistenceMode,
  responseStatePersistPendingForTests,
  setResponseStateByteCapForTests,
  sweepAbandonedResponseStateTemps,
  sweepExpiredResponseStates,
  sweepOrphanedResponseSpills,
} from "../../src/responses/state";
import { responseSpillDirectory, writeResponseSpillDurably } from "../../src/responses/spill-store";
import { startServer } from "../../src/server";
import { resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const OWNER_A = "a".repeat(64);
const OWNER_B = "b".repeat(64);

function rememberTurn(
  id: string,
  input: unknown,
  output: unknown[],
  opts: { clientThreadId?: string; replayOwnerKey?: string; force?: boolean } = {},
): void {
  rememberResponseState(
    { model: "test/model", input, store: false },
    { id, output, status: "completed" },
    undefined,
    { force: opts.force ?? true, clientThreadId: opts.clientThreadId, replayOwnerKey: opts.replayOwnerKey },
  );
}

describe("responseStatePersistence config validation (#10241)", () => {
  let home: string;
  let priorHome: string | undefined;

  beforeEach(() => {
    priorHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-memonly-cfg-"));
    process.env.OPENCODEX_HOME = home;
  });

  afterEach(() => {
    configureResponseStatePersistence("disk");
    removeTreeWithRetry(home);
    if (priorHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = priorHome;
  });

  test("schema, candidate validator, diagnostics, and startup note enforce disk | memory-only", () => {
    expect(resolveResponseStatePersistence(undefined)).toBe("disk");
    expect(resolveResponseStatePersistence("disk")).toBe("disk");
    expect(resolveResponseStatePersistence("memory-only")).toBe("memory-only");
    expect(resolveResponseStatePersistence("ram")).toBe("disk");

    for (const valid of [undefined, "disk", "memory-only"] as const) {
      const candidate = valid === undefined
        ? getDefaultConfig()
        : { ...getDefaultConfig(), responseStatePersistence: valid };
      expect(validateConfigCandidate(candidate).ok).toBe(true);
      expect(configSchema.safeParse(candidate).success).toBe(true);
    }

    for (const invalid of ["ram", "none", "", true, 123, null]) {
      const result = validateConfigCandidate({
        ...getDefaultConfig(),
        responseStatePersistence: invalid as never,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("responseStatePersistence");
    }

    // Hand-edited invalid value degrades to default without losing providers.
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        ...getDefaultConfig(),
        providers: {
          ...getDefaultConfig().providers,
          custom: { adapter: "openai-chat", baseUrl: "https://example.test/v1" },
        },
        responseStatePersistence: "ram-only",
      }),
    );
    const diag = readConfigDiagnostics({ passive: true });
    expect(diag.source).toBe("file");
    expect(diag.config.providers.custom).toBeDefined();
    expect(diag.config.responseStatePersistence).toBeUndefined();
    expect(diag.warnings?.some(w => w.includes("responseStatePersistence"))).toBe(true);

    // CLI startup-only note reminds the operator to restart.
    const notes = startupOnlyConfigNotes("responseStatePersistence");
    expect(notes.length).toBeGreaterThan(0);
    expect(notes[0]).toContain("restart");
  });

  test("setLiveStateStoreConfig applies responseStatePersistence process-wide", () => {
    setLiveStateStoreConfig({ ...getDefaultConfig(), responseStatePersistence: "memory-only" });
    expect(responseStatePersistenceMode()).toBe("memory-only");
    expect(isResponseStateMemoryOnly()).toBe(true);

    setLiveStateStoreConfig({ ...getDefaultConfig(), responseStatePersistence: "disk" });
    expect(responseStatePersistenceMode()).toBe("disk");
    expect(isResponseStateMemoryOnly()).toBe(false);

    setLiveStateStoreConfig(getDefaultConfig());
    expect(responseStatePersistenceMode()).toBe("disk");
  });
});

describe("responses continuation cache memory-only mode (#10241)", () => {
  let home: string;
  let priorHome: string | undefined;
  let releaseSpend: () => void;

  beforeEach(() => {
    priorHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-memonly-state-"));
    process.env.OPENCODEX_HOME = home;
    releaseSpend = acquireOwnedSpendHome();
    configureResponseStatePersistence("disk");
    clearResponseStateForTests();
    registerDefaultAppOwnedMemoryStores();
  });

  afterEach(() => {
    setResponseStateByteCapForTests(null);
    configureAppOwnedMemoryBudget(DEFAULT_APP_OWNED_MEMORY_BUDGET_BYTES);
    configureResponseStatePersistence("disk");
    try {
      releaseSpend();
    } finally {
      clearResponseStateForTests();
      removeTreeWithRetry(home);
      if (priorHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = priorHome;
    }
  });

  test("seeded snapshot, spill record, and temp file stay unread and untouched across pressure, sweeps, shutdown, and restart", async () => {
    // Seed disk artifacts while in normal disk mode.
    const spillRef = writeResponseSpillDurably("resp_seeded_spill", {
      createdAt: Date.now(),
      clientThreadId: "thread-seeded",
      replayOwnerKey: OWNER_A,
      items: [
        { role: "user", content: "seeded spilled prompt" },
        { type: "message", role: "assistant", content: "seeded spilled answer" },
      ],
      providerOutputStart: 1,
    });
    const spillFile = join(responseSpillDirectory(), spillRef.fileName);
    const snapshotFile = join(home, "responses-state.json");
    writeFileSync(
      snapshotFile,
      JSON.stringify({
        version: 2,
        states: [
          [
            "resp_seeded_resident",
            {
              createdAt: Date.now(),
              clientThreadId: "thread-seeded",
              replayOwnerKey: OWNER_A,
              items: [
                { role: "user", content: "seeded resident prompt" },
                { type: "message", role: "assistant", content: "seeded resident answer" },
              ],
              providerOutputStart: 1,
            },
          ],
          [
            "resp_seeded_spill",
            {
              kind: "spill",
              createdAt: Date.now(),
              clientThreadId: "thread-seeded",
              replayOwnerKey: OWNER_A,
              providerOutputStart: 1,
              spill: spillRef,
            },
          ],
        ],
      }),
      { mode: 0o600 },
    );
    // Also seed an abandoned-looking temp file with a dead PID and old mtime.
    const staleTemp = join(home, "responses-state.json.ocx.999999.1.tmp");
    writeFileSync(staleTemp, "stale-temp-bytes", { mode: 0o600 });

    const past = new Date(Date.now() - 3_600_000);
    utimesSync(snapshotFile, past, past);
    utimesSync(spillFile, past, past);
    utimesSync(staleTemp, past, past);

    const beforeSnapshotBytes = readFileSync(snapshotFile);
    const beforeSnapshotMtime = statSync(snapshotFile).mtimeMs;
    const beforeSpillBytes = readFileSync(spillFile);
    const beforeSpillMtime = statSync(spillFile).mtimeMs;
    const beforeTempBytes = readFileSync(staleTemp);
    const beforeTempMtime = statSync(staleTemp).mtimeMs;

    // Restart in memory-only mode.
    configureResponseStatePersistence("memory-only");
    clearResponseStateMemoryForTests();

    // Seeded IDs (both resident and spilled) must NOT restore history.
    for (const seededId of ["resp_seeded_resident", "resp_seeded_spill"]) {
      const req = { previous_response_id: seededId, input: "follow-up" };
      const expanded = expandPreviousResponseInput(req, "thread-seeded", OWNER_A);
      expect(expanded).toBe(req);
      expect(previousResponseReplayFailure(expanded)).toEqual({
        code: "previous_response_not_found",
        reason: "missing",
      });
    }

    // Live authenticated traffic + pressure + sweeps + shutdown + restart.
    setResponseStateByteCapForTests(4_096);
    for (let i = 0; i < 12; i += 1) {
      rememberTurn(
        `resp_mem_${i}`,
        `turn-${i}-${"x".repeat(300)}`,
        [{ type: "message", role: "assistant", content: `reply-${i}-${"y".repeat(300)}` }],
        { clientThreadId: "thread-live", replayOwnerKey: OWNER_A },
      );
    }
    evictOldestResponseContinuationForBudget();
    expect(sweepExpiredResponseStates(Date.now() + 1_000)).toBe(0);
    expect(sweepOrphanedResponseSpills()).toBe(0);
    expect(sweepAbandonedResponseStateTemps()).toBe(0);
    expect(responseStatePersistPendingForTests()).toBe(false);

    await flushResponseState();
    clearResponseStateMemoryForTests();

    // Seeded snapshot, spill file, and temp file remain completely untouched (bytes + timestamps).
    expect(readFileSync(snapshotFile)).toEqual(beforeSnapshotBytes);
    expect(statSync(snapshotFile).mtimeMs).toBe(beforeSnapshotMtime);
    expect(readFileSync(spillFile)).toEqual(beforeSpillBytes);
    expect(statSync(spillFile).mtimeMs).toBe(beforeSpillMtime);
    expect(readFileSync(staleTemp)).toEqual(beforeTempBytes);
    expect(statSync(staleTemp).mtimeMs).toBe(beforeTempMtime);
    expect(readdirSync(responseSpillDirectory())).toEqual([spillRef.fileName]);
  });

  test("fresh home sees zero temporary or final continuation writes under traffic, oversized entries, pressure, and shutdown", async () => {
    configureResponseStatePersistence("memory-only");
    clearResponseStateMemoryForTests();

    const atomicAsyncSpy = spyOn(atomicWrite, "atomicWriteFileAsync");
    try {
      const beforeEntries = new Set(readdirSync(home));
      setResponseStateByteCapForTests(2_048);

      // Normal turn + oversized turn (> byteCap) + eviction pressure + app-owned budget pressure.
      rememberTurn(
        "resp_fresh_1",
        "hello",
        [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: '{"q":"1"}' }],
        { clientThreadId: "thread-1", replayOwnerKey: OWNER_A },
      );
      // Verify live replay of tool call + tool result works in RAM.
      const turn2 = expandPreviousResponseInput(
        {
          previous_response_id: "resp_fresh_1",
          input: [{ type: "function_call_output", call_id: "call_1", output: '{"ok":true}' }],
        },
        "thread-1",
        OWNER_A,
      ) as { input: unknown[] };
      expect(previousResponseReplayFailure(turn2)).toBeUndefined();
      expect(turn2.input).toHaveLength(3);

      // Oversized candidate must drop in RAM without writing a spill file.
      const dropsBefore = responseAdmissionCountersForTests().oversizedDrops;
      rememberTurn(
        "resp_fresh_oversized",
        "o".repeat(4_096),
        [{ type: "message", role: "assistant", content: "too big for ram cap" }],
        { clientThreadId: "thread-1", replayOwnerKey: OWNER_A },
      );
      expect(responseAdmissionCountersForTests().oversizedDrops).toBe(dropsBefore + 1);
      const oversizedMiss = expandPreviousResponseInput(
        { previous_response_id: "resp_fresh_oversized", input: "next" },
        "thread-1",
        OWNER_A,
      );
      expect(previousResponseReplayFailure(oversizedMiss)).toEqual({
        code: "previous_response_not_found",
        reason: "missing",
      });

      // Push past byte cap so older entries evict from RAM rather than spilling.
      for (let i = 0; i < 8; i += 1) {
        rememberTurn(
          `resp_fresh_p_${i}`,
          `p-${i}-${"z".repeat(400)}`,
          [{ type: "message", role: "assistant", content: `a-${i}` }],
          { clientThreadId: "thread-1", replayOwnerKey: OWNER_A },
        );
      }
      // App-owned memory budget eviction must also drop in RAM without spilling.
      configureAppOwnedMemoryBudget(128);
      enforceAppOwnedMemoryBudget();
      expect(responseStateMetrics().spillStubCount).toBe(0);
      expect(responseStateMetrics().spillWrites).toBe(0);
      expect(responseStatePersistPendingForTests()).toBe(false);

      await flushResponseState();

      expect(atomicAsyncSpy).not.toHaveBeenCalled();
      expect(existsSync(join(home, "responses-state.json"))).toBe(false);
      expect(existsSync(responseSpillDirectory())).toBe(false);
      const afterEntries = readdirSync(home).filter(name => !beforeEntries.has(name));
      expect(afterEntries.filter(name => name.startsWith("responses-state"))).toEqual([]);
    } finally {
      atomicAsyncSpy.mockRestore();
    }
  });

  test("preserves caller/thread isolation, RAM eviction misses, TTL expiry misses, and restart misses", () => {
    configureResponseStatePersistence("memory-only");
    clearResponseStateMemoryForTests();

    rememberTurn(
      "resp_iso_1",
      "secret prompt",
      [{ type: "message", role: "assistant", content: "secret reply" }],
      { clientThreadId: "thread-a", replayOwnerKey: OWNER_A },
    );

    // Wrong owner / wrong thread still fails with scope_mismatch.
    const wrongOwner = expandPreviousResponseInput(
      { previous_response_id: "resp_iso_1", input: "hijack" },
      "thread-a",
      OWNER_B,
    );
    expect(previousResponseReplayFailure(wrongOwner)).toEqual({
      code: "previous_response_not_found",
      reason: "scope_mismatch",
    });

    const wrongThread = expandPreviousResponseInput(
      { previous_response_id: "resp_iso_1", input: "hijack" },
      "thread-b",
      OWNER_A,
    );
    expect(previousResponseReplayFailure(wrongThread)).toEqual({
      code: "previous_response_not_found",
      reason: "scope_mismatch",
    });

    // Matching owner & thread replays cleanly.
    const ok = expandPreviousResponseInput(
      { previous_response_id: "resp_iso_1", input: "next" },
      "thread-a",
      OWNER_A,
    ) as { input: unknown[] };
    expect(previousResponseReplayFailure(ok)).toBeUndefined();
    expect(ok.input).toHaveLength(3);

    // TTL expiry drops entry and yields a clean continuation miss.
    expect(sweepExpiredResponseStates(Date.now() + RESPONSE_TTL_MS + 1_000)).toBe(1);
    const expired = expandPreviousResponseInput(
      { previous_response_id: "resp_iso_1", input: "too late" },
      "thread-a",
      OWNER_A,
    );
    expect(previousResponseReplayFailure(expired)).toEqual({
      code: "previous_response_not_found",
      reason: "missing",
    });

    // Restart clears RAM state cleanly.
    rememberTurn(
      "resp_iso_2",
      "before restart",
      [{ type: "message", role: "assistant", content: "ok" }],
      { clientThreadId: "thread-a", replayOwnerKey: OWNER_A },
    );
    clearResponseStateMemoryForTests();
    const afterRestart = expandPreviousResponseInput(
      { previous_response_id: "resp_iso_2", input: "after restart" },
      "thread-a",
      OWNER_A,
    );
    expect(previousResponseReplayFailure(afterRestart)).toEqual({
      code: "previous_response_not_found",
      reason: "missing",
    });
  });

  test("authenticated HTTP and WebSocket multi-turn tool replay stay off disk through shutdown and restart", async () => {
    const upstreamRequests: Array<{ messages?: Array<{ role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string }> }> = [];
    let turnCounter = 0;
    const mockUpstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = await req.json() as {
          stream?: boolean;
          messages?: Array<{ role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string }>;
        };
        upstreamRequests.push(body);
        turnCounter += 1;
        if (turnCounter === 1) {
          return Response.json({
            id: "chatcmpl_1",
            object: "chat.completion",
            model: "mock-model",
            choices: [{
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{
                  id: "call_tool_1",
                  type: "function",
                  function: { name: "get_weather", arguments: '{"city":"Seoul"}' },
                }],
              },
              finish_reason: "tool_calls",
            }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        }
        const text = `seen-${body.messages?.length ?? 0}-messages`;
        if (body.stream) {
          const sse = [
            `data: ${JSON.stringify({ id: `chatcmpl_${turnCounter}`, object: "chat.completion.chunk", model: "mock-model", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ id: `chatcmpl_${turnCounter}`, object: "chat.completion.chunk", model: "mock-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } })}`,
            "data: [DONE]",
            "",
          ].join("\n\n");
          return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
        }
        return Response.json({
          id: `chatcmpl_${turnCounter}`,
          object: "chat.completion",
          model: "mock-model",
          choices: [{
            index: 0,
            message: { role: "assistant", content: text },
            finish_reason: "stop",
          }],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        });
      },
    });

    const apiKey = "ocx_test_memonly_key_0123456789abcdef";
    const config = {
      ...getDefaultConfig(),
      port: 0,
      hostname: "127.0.0.1",
      websockets: true,
      plaintextV2AgentMessages: true,
      responseStatePersistence: "memory-only" as const,
      apiKeys: [{ id: "key-1", name: "test", key: apiKey, createdAt: new Date().toISOString() }],
      providers: {
        ...getDefaultConfig().providers,
        mock: {
          adapter: "openai-chat" as const,
          baseUrl: `http://127.0.0.1:${mockUpstream.port}/v1`,
          allowPrivateNetwork: true,
          apiKey: "upstream-secret",
          models: ["mock-model"],
        },
      },
    };
    saveConfig(config);
    releaseSpend();

    const server1 = startServer(0);
    try {
      const baseUrl = `http://127.0.0.1:${server1.port}`;
      const authHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        "x-opencodex-api-key": apiKey,
        "thread-id": "thread-http-1",
      };

      // /api/system/memory reports the active persistence policy as a scalar sibling field.
      const adminToken = readFileSync(join(home, "admin-api-token"), "utf8").trim();
      const memRes = await fetch(`${baseUrl}/api/system/memory`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(memRes.status).toBe(200);
      const memBody = await memRes.json() as { responseStatePersistence?: string };
      expect(memBody.responseStatePersistence).toBe("memory-only");

      // Turn 1 over HTTP: triggers a client tool call.
      const res1 = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "mock/mock-model",
          stream: false,
          tools: [{ type: "function", name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } }],
          input: "Check weather in Seoul",
        }),
      });
      expect(res1.status).toBe(200);
      const body1 = await res1.json() as { id: string; output: Array<{ type: string; call_id?: string }> };
      expect(body1.id).toBeTruthy();
      expect(body1.output.some(item => item.type === "function_call" && item.call_id === "call_tool_1")).toBe(true);

      // Turn 2 over HTTP: send only tool output with previous_response_id.
      const res2 = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "mock/mock-model",
          stream: false,
          previous_response_id: body1.id,
          tools: [{ type: "function", name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } }],
          input: [{ type: "function_call_output", call_id: "call_tool_1", output: '{"tempC":22}' }],
        }),
      });
      expect(res2.status).toBe(200);
      const body2 = await res2.json() as { id: string };
      expect(body2.id).toBeTruthy();
      // Upstream saw the replayed user message, assistant tool_call, and tool result!
      const secondMessages = upstreamRequests[1]?.messages ?? [];
      expect(secondMessages.some(m => m.role === "user" && String(m.content).includes("Seoul"))).toBe(true);
      expect(secondMessages.some(m => m.role === "tool" && m.tool_call_id === "call_tool_1")).toBe(true);

      // Turn 3 over authenticated WebSocket using previous_response_id from HTTP turn 2.
      const wsEvents = await new Promise<Array<{ type: string; response?: { id?: string } }>>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server1.port}/v1/responses`, {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "x-opencodex-api-key": apiKey,
            "thread-id": "thread-http-1",
          },
        } as unknown as string[]);
        const events: Array<{ type: string; response?: { id?: string } }> = [];
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({
            type: "response.create",
            model: "mock/mock-model",
            previous_response_id: body2.id,
            input: "Thanks, summarize that.",
          }));
        });
        ws.addEventListener("message", event => {
          const parsed = JSON.parse(String(event.data)) as { type: string; response?: { id?: string } };
          events.push(parsed);
          if (parsed.type === "response.completed" || parsed.type === "response.failed" || parsed.type === "error") {
            ws.close();
            resolve(events);
          }
        });
        ws.addEventListener("error", err => reject(err));
      });
      expect(wsEvents.some(e => e.type === "response.completed")).toBe(true);
      const wsMessages = upstreamRequests[2]?.messages ?? [];
      expect(wsMessages.some(m => m.role === "user" && String(m.content).includes("Seoul"))).toBe(true);
      expect(wsMessages.some(m => m.role === "user" && String(m.content).includes("summarize"))).toBe(true);

      // Flush (shutdown) must write zero continuation files.
      await flushResponseState();
      expect(existsSync(join(home, "responses-state.json"))).toBe(false);
      expect(existsSync(responseSpillDirectory())).toBe(false);

      // Simulate restart: clear RAM and start a second server in memory-only mode.
      await server1.stop(true);
      resetLifecycleDrainStateForTests();
      clearResponseStateMemoryForTests();

      const server2 = startServer(0);
      try {
        const staleRes = await fetch(`http://127.0.0.1:${server2.port}/v1/responses`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            model: "mock/mock-model",
            store: false,
            stream: false,
            previous_response_id: body2.id,
            input: "continue after restart",
          }),
        });
        expect(staleRes.status).toBe(400);
        const staleErr = await staleRes.json() as { error?: { code?: string } };
        expect(staleErr.error?.code).toBe("previous_response_not_found");

        // Resending full history without previous_response_id succeeds.
        const resendRes = await fetch(`http://127.0.0.1:${server2.port}/v1/responses`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            model: "mock/mock-model",
            store: false,
            stream: false,
            input: [
              { role: "user", content: "Check weather in Seoul" },
              { role: "user", content: "Full history resent cleanly" },
            ],
          }),
        });
        expect(resendRes.status).toBe(200);

        await flushResponseState();
        expect(existsSync(join(home, "responses-state.json"))).toBe(false);
        expect(existsSync(responseSpillDirectory())).toBe(false);
      } finally {
        await server2.stop(true);
        resetLifecycleDrainStateForTests();
      }
    } finally {
      await server1.stop(true).catch(() => {});
      resetLifecycleDrainStateForTests();
      mockUpstream.stop(true);
    }
  });
});
