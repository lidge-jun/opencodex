import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createScanner, LanguageVariant, SyntaxKind } from "typescript/unstable/ast";
import { fetchWithHeaderTimeout } from "../../src/server/responses/header-timeout";
import { providerFetch } from "../../src/server/responses/provider-fetch";
import { sendWithConnectionPolicy } from "../../src/server/responses/http-send";
import { createResponsesSendBudget } from "../../src/server/responses/request-send-budget";
import { createSidecarSendBudget } from "../../src/server/responses/sidecar-send-budget";
import { buildOpenAIChatPassthroughRequest, createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import { encodeNativeBunUploadBody } from "../../src/lib/proxy-env";
import type { OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { repoRoot as resolveRepoRoot } from "../helpers/repo-root";
import { createPhysicalSendReporter, createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { errorDestinationLabel, SendBudgetExhaustedError } from "../../src/lib/upstream-retry";
import { adapterSupportExecutor } from "../../src/lib/executor-physical-send-receipt";
import { physicalSendAccounting, storedPoolReplayDispatchNotifier } from "../../src/server/responses/deferred-send-reporter";

const repoRoot = resolveRepoRoot();
const transportModules = ["provider-fetch", "header-timeout", "http-send", "upstream-host"];

test("deferred accounting rejects reuse before counting an already consumed reservation", () => {
  const budget = createRequestExecutionBudget();
  const reservation = budget.reserveDispatch({ sendClass: "initial", targetKey: "fixture", countedExternally: true });
  if (!reservation.allowed) throw new Error("fixture reservation was refused");
  const accounting = physicalSendAccounting(createPhysicalSendReporter(budget, () => ({ poolId: "fixture" }), reservation.permit), {
    permit: reservation.permit, destination: () => errorDestinationLabel("https://fixture.example/v1"),
  });
  try {
    accounting.onPhysicalDispatch!();
    accounting.report(1);
    expect(budget.used).toBe(1);
    expect(() => accounting.onPhysicalDispatch!()).toThrow(SendBudgetExhaustedError);
    accounting.report(1);
    expect(budget.used).toBe(1);
  } finally { accounting.report.close?.(); reservation.permit.release(); }
  expect(budget.used).toBe(1);
});

test("an unpaced physical send does not yield after its caller's credential validation", async () => {
  const order: string[] = [];
  queueMicrotask(() => order.push("credential-change"));
  const executor = (async () => { order.push("send"); return new Response("ok"); }) as typeof fetch;
  const pending = fetchWithHeaderTimeout("https://fixture.example/v1", {}, new AbortController().signal, 0, false, executor);
  expect(order).toEqual(["send"]);
  await pending;
  expect(order).toEqual(["send", "credential-change"]);
});

describe("native Codex HTTP upload representation", () => {
  const endpoint = "https://chatgpt.com/backend-api/codex/responses";

  function captureFetch() {
    const calls: { input: Parameters<typeof fetch>[0]; init?: RequestInit }[] = [];
    const execute = (async (input, init) => {
      calls.push({ input, init });
      return new Response("ok");
    }) as typeof fetch;
    return { calls, execute };
  }

  test("sends large Unicode JSON as identical UTF-8 bytes without changing request metadata", async () => {
    const body = JSON.stringify({ input: "é🦊".repeat(200_000) });
    const signal = new AbortController().signal;
    const headers = { "content-type": "application/json", "x-request-test": "preserved" };
    const init: RequestInit = { method: "POST", body, headers, signal };
    const capture = captureFetch();

    await sendWithConnectionPolicy(capture.execute, endpoint, init);

    expect(capture.calls).toHaveLength(1);
    const sent = capture.calls[0]!;
    expect(sent.input).toBe(endpoint);
    expect(sent.init?.body instanceof Uint8Array).toBe(true);
    expect(Buffer.from(sent.init!.body as Uint8Array).equals(Buffer.from(body, "utf8"))).toBe(true);
    expect(sent.init?.method).toBe("POST");
    expect(sent.init?.signal).toBe(signal);
    expect(Object.fromEntries(new Headers(sent.init?.headers))).toEqual(headers);
    expect(sent.init?.redirect).toBe("manual");
    expect(init.body).toBe(body);
  });

  test("covers compact and rebuilt destinations at the final HTTP dispatch", async () => {
    const body = JSON.stringify({ input: "x".repeat(1024 * 1024) });
    const capture = captureFetch();
    const send = providerFetch({ adapter: "openai-responses", baseUrl: "https://gateway.example/v1", fetch: capture.execute }, undefined, {
      httpOnly: true,
      dispatchOverride: (_input, init, execute) => execute(new URL(`${endpoint}/compact`), init),
    });

    await send("https://gateway.example/v1/responses", { method: "POST", body });

    expect(capture.calls).toHaveLength(1);
    expect(String(capture.calls[0]!.input)).toBe(`${endpoint}/compact`);
    const sent = capture.calls[0]!.init?.body;
    expect(sent instanceof Uint8Array).toBe(true);
    expect(Buffer.from(sent as Uint8Array).equals(Buffer.from(body, "utf8"))).toBe(true);
  });

  test("preserves small strings and already encoded bodies by identity", async () => {
    const capture = captureFetch();
    const bodies: BodyInit[] = ["{}", Buffer.alloc(1024 * 1024, 120), new Blob(["unchanged"]), new ReadableStream()];
    for (const body of bodies) {
      await sendWithConnectionPolicy(capture.execute, new Request(endpoint), { method: "POST", body });
      expect(capture.calls.at(-1)!.init?.body).toBe(body);
    }
    expect(capture.calls).toHaveLength(bodies.length);
  });

  test("leaves other hosts, schemes, ports and endpoint paths unchanged", async () => {
    const body = "x".repeat(1024 * 1024);
    const capture = captureFetch();
    for (const target of ["https://api.openai.com/v1/responses", "https://gateway.example/v1/responses",
      "http://chatgpt.com/backend-api/codex/responses", "https://chatgpt.com:8443/backend-api/codex/responses",
      "https://chatgpt.com/backend-api/codex/models", "https://chatgpt.com/backend-api/codex/responses/other"]) {
      await sendWithConnectionPolicy(capture.execute, target, { method: "POST", body });
      expect(capture.calls.at(-1)!.init?.body).toBe(body);
    }
  });

  test("native Bun upload encodes custom openai-chat native and translated builders as UTF-8 bytes", () => {
    const provider = {
      adapter: "openai-chat", baseUrl: "https://edge.example.test/v1", authMode: "key", apiKey: "fixture-key",
    } as OcxProviderConfig;
    const content = "é🦊".repeat(60_000);
    const native = buildOpenAIChatPassthroughRequest(provider, {
      model: "fixture-model", messages: [{ role: "user", content }], stream: false,
    }, "fixture-model", false);
    const translated = createOpenAIChatAdapter(provider).buildRequest({
      modelId: "fixture-model", stream: false,
      context: { messages: [{ role: "user", content }], tools: [] }, options: {},
    } as OcxParsedRequest);
    for (const built of [native, translated]) {
      const body = built.body as string;
      expect(typeof body).toBe("string");
      expect(built.url).toBe("https://edge.example.test/v1/chat/completions");
      const init = { method: built.method, headers: built.headers, body };
      const encoded = encodeNativeBunUploadBody(built.url, init);
      expect(encoded).not.toBe(init);
      const sent = encoded?.body;
      expect(sent instanceof Uint8Array).toBe(true);
      expect(Buffer.from(sent as Uint8Array).equals(Buffer.from(body, "utf8"))).toBe(true);
      expect(new Headers(encoded?.headers).get("content-type")).toBe("application/json");
      expect(init.body).toBe(body);
    }
  });

  test("native Bun upload keeps canonical small strings and non-string bodies unchanged", () => {
    const small = "{}";
    expect(encodeNativeBunUploadBody(endpoint, { method: "POST", body: small })?.body).toBe(small);
    const bytes = new TextEncoder().encode("bytes");
    const byteInit: RequestInit = { method: "POST", body: bytes };
    expect(encodeNativeBunUploadBody("https://edge.example.test/v1/chat/completions", byteInit)).toBe(byteInit);
    const large = "x".repeat(1024 * 1024);
    const encodedLarge = encodeNativeBunUploadBody(endpoint, { method: "POST", body: large })?.body;
    expect(encodedLarge instanceof Uint8Array).toBe(true);
    expect(Buffer.from(encodedLarge as Uint8Array).equals(Buffer.from(large, "utf8"))).toBe(true);
  });

  test("nested dispatch preserves the encoded buffer and propagates failure without retry", async () => {
    const body = "x".repeat(1024 * 1024);
    const failure = Object.assign(new TypeError("test connection reset"), { code: "ECONNRESET" });
    let calls = 0;
    let encoded: BodyInit | null | undefined;
    const physical = (async (_input, init) => {
      calls += 1;
      expect(init?.body).toBe(encoded);
      throw failure;
    }) as typeof fetch;
    const nested = ((input, init) => {
      encoded = init?.body;
      expect(encoded instanceof Uint8Array).toBe(true);
      return sendWithConnectionPolicy(physical, input, init);
    }) as typeof fetch;

    await expect(sendWithConnectionPolicy(nested, endpoint, { method: "POST", body })).rejects.toBe(failure);
    expect(calls).toBe(1);
  });

  test.each([1024 * 1024 - 1, 1024 * 1024, 1024 * 1024 + 1])("uses the UTF-8 threshold at %i bytes", async size => {
    const body = "x".repeat(size);
    const capture = captureFetch();
    await sendWithConnectionPolicy(capture.execute, endpoint, { method: "POST", body });
    expect(capture.calls).toHaveLength(1);
    const sent = capture.calls[0]!.init?.body;
    if (size < 1024 * 1024) expect(sent).toBe(body);
    else {
      expect(sent instanceof Uint8Array).toBe(true);
      expect(Buffer.from(sent as Uint8Array).equals(Buffer.from(body, "utf8"))).toBe(true);
    }
  });

  test("a dispatch rebuilt away from native preserves the original string", async () => {
    const body = "한글🦊".repeat(150_000);
    const capture = captureFetch();
    const send = providerFetch({ adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: capture.execute }, undefined, {
      httpOnly: true,
      dispatchOverride: (_input, init, execute) => execute("https://gateway.example/v1/responses", init),
    });
    await send(endpoint, { method: "POST", body });
    expect(capture.calls).toHaveLength(1);
    expect(capture.calls[0]!.init?.body).toBe(body);
  });

  test("preserves the abort reason without invoking the executor", async () => {
    const controller = new AbortController();
    const failure = new DOMException("synthetic cancellation", "AbortError");
    controller.abort(failure);
    let calls = 0;
    const physical = (async () => {
      calls++;
      throw controller.signal.reason;
    }) as typeof fetch;
    await expect(sendWithConnectionPolicy(physical, endpoint, {
      method: "POST", body: "x".repeat(1024 * 1024), signal: controller.signal,
    })).rejects.toBe(failure);
    expect(calls).toBe(0);
  });
});

interface RuntimeImportScan {
  specifiers: string[];
  nonLiteralDynamicImports: string[];
}

const importTranspiler = new Bun.Transpiler({ loader: "ts" });

function nonLiteralDynamicImports(source: string): string[] {
  const scanner = createScanner(true, LanguageVariant.Standard, source);
  const imports: string[] = [];
  for (;;) {
    const token = scanner.scan();
    if (token === SyntaxKind.EndOfFile) return imports;
    if (token !== SyntaxKind.ImportKeyword) continue;
    if (scanner.scan() !== SyntaxKind.OpenParenToken) continue;
    const argument = scanner.scan();
    if (argument !== SyntaxKind.StringLiteral) imports.push(scanner.getTokenText());
  }
}

function runtimeImports(source: string): RuntimeImportScan {
  return {
    specifiers: [...new Set(importTranspiler.scanImports(source).map(item => item.path))].sort(),
    nonLiteralDynamicImports: nonLiteralDynamicImports(source),
  };
}

function expectRuntimeImportBoundary(source: string): string[] {
  const scan = runtimeImports(source);
  expect(scan.nonLiteralDynamicImports).toEqual([]);
  return scan.specifiers;
}

describe("Responses fetch-helper import boundary", () => {
  test("loads only transport-owned runtime dependencies", () => {
    const imports = transportModules.flatMap(name =>
      expectRuntimeImportBoundary(readFileSync(resolve(repoRoot, "src/server/responses", name + ".ts"), "utf8")));
    const internal = new Set(transportModules.map(name => "./" + name));
    expect([...new Set(imports.filter(name => !internal.has(name)))].sort()).toEqual([
      // Import-free receipt shared with adapter-owned dispatch.
      "../../lib/executor-physical-send-receipt",
      "../../lib/outbound-credential-registry",
      // Import-free proof that the executor preserves destination and credentials.
      "../../lib/passive-key-fetch-proof",
      "../../lib/provider-admission-wait",
      "../../lib/provider-egress",
      "../../lib/provider-tls-profile",
      "../../lib/proxy-env",
      "../../lib/redact",
      "../../lib/tls-context-proof",
      // Turn replay gate (import-free) and its receipt recorder (gate + upstream-retry only).
      "../../lib/turn-replay-gate",
      "../../lib/turn-replay-receipt",
      "../../lib/upstream-http-version",
      // Replay verdicts stay in the transport leaf: abort/context-overflow-verdict/error-destination/
      // redact -> redact-folding; none imports server or adapters.
      "../../lib/upstream-retry",
      // Import-free plugin rewrite slot (src/plugins/upstream-hooks.ts).
      "../../plugins/upstream-hooks",
      "../../providers/request-pacing",
      "../../usage/attempt-wire",
      // Turn-state handle redemption at the send (src/server/turn-state-handles.ts); node: built-ins only.
      "../turn-state-handles",
      "./attempt-wire-marks",
      "./codex-ws-incremental",
      // Opt-in outbound Codex history slimming at the final send.
      "./history-slim",
      "./pre-send",
      "./request-compression",
      // Combo admission checked again at the send (src/server/responses/send-admission.ts); node: built-ins only.
      "./send-admission",
      "./ws-upstream",
    ]);
  });

  test("the pre-send slot reaches only the Bun test entrypoint guard", () => {
    expect(expectRuntimeImportBoundary(readFileSync(resolve(repoRoot, "src/server/responses/pre-send.ts"), "utf8")))
      .toEqual(["../../lib/test-home-guard"]);
  });

  test("the physical-send receipt is an import-free runtime leaf", () => {
    expect(expectRuntimeImportBoundary(readFileSync(resolve(repoRoot, "src/lib/executor-physical-send-receipt.ts"), "utf8"))).toEqual([]);
  });

  test("the passive key transport proof is an import-free runtime leaf", () => {
    expect(expectRuntimeImportBoundary(readFileSync(resolve(repoRoot, "src/lib/passive-key-fetch-proof.ts"), "utf8"))).toEqual([]);
  });

  test("the TLS context proof is an import-free runtime leaf", () => {
    expect(expectRuntimeImportBoundary(readFileSync(resolve(repoRoot, "src/lib/tls-context-proof.ts"), "utf8"))).toEqual([]);
  });

  test("the guard recognizes runtime edges and ignores type-only imports", () => {
    const scan = runtimeImports([
      'import type { T } from "./types";',
      'import { type T2 } from "./more-types";',
      'export type { U } from "./other-types";',
      'export { type U2 } from "./more-other-types";',
      'import { a } from "./static";',
      'import "./side-effect";',
      'export { b } from "./re-export";',
      'const c = import("./dynamic");',
      'const moduleName = "./hidden";',
      'const d = import(moduleName);',
      'const e = import(`./template`);',
    ].join("\n"));
    expect(scan.specifiers).toEqual([
      "./dynamic",
      "./re-export",
      "./side-effect",
      "./static",
      "./template",
    ]);
    expect(scan.nonLiteralDynamicImports).toEqual([
      "moduleName",
      "`./template`",
    ]);
  });
});

describe("storedPoolReplayDispatchNotifier", () => {
  function pacedExecutor(pacing: () => Promise<void>, onStoredPool401ReplayDispatched?: () => void) {
    const sends: string[] = [];
    const fetch = async (input: Parameters<typeof globalThis.fetch>[0]) => {
      sends.push(String(input));
      return new Response("ok");
    };
    const wrapped = providerFetch({ adapter: "openai-responses", baseUrl: "https://example.test", fetch }, undefined, {
      httpOnly: true,
      onPhysicalDispatch: onStoredPool401ReplayDispatched
        ? storedPoolReplayDispatchNotifier({ kind: "stored" }, { onStoredPool401ReplayDispatched })
        : undefined,
    });
    wrapped.waitForPacing = async () => { await pacing(); return undefined; };
    return { wrapped, sends };
  }

  test("does not signal a dispatch when pacing admission rejects", async () => {
    // The signal bounds later account/model/combo recovery, so it has to describe a send that
    // actually happened. fetchWithHeaderTimeout awaits pacing BEFORE calling the executor, so a
    // caller signalling at its own call site would spend the budget for a request that never
    // reached the network.
    let dispatched = 0;
    const executor = pacedExecutor(() => Promise.reject(new Error("pacing closed")), () => { dispatched += 1; });

    await expect(fetchWithHeaderTimeout(
      "https://example.test/v1/responses",
      { method: "POST" },
      new AbortController().signal,
      1_000,
      false,
      executor.wrapped,
    )).rejects.toThrow("pacing closed");

    expect(executor.sends).toEqual([]);
    expect(dispatched).toBe(0);
  });

  test("signals after pacing admission, once per notifier, and preserves pacing", async () => {
    let dispatched = 0;
    let paced = 0;
    const order: string[] = [];
    const { wrapped: notifier, sends } = pacedExecutor(
      async () => { paced += 1; order.push("pacing"); },
      () => { dispatched += 1; order.push("dispatch"); },
    );

    const response = await fetchWithHeaderTimeout(
      "https://example.test/v1/responses",
      { method: "POST" },
      new AbortController().signal,
      1_000,
      false,
      notifier,
    );

    expect(response.status).toBe(200);
    expect(dispatched).toBe(1);
    // Pacing is still applied exactly once — a plain function wrapper would drop waitForPacing
    // and unpacedFetch, which fetchWithHeaderTimeout reads off the executor.
    expect(paced).toBe(1);
    expect(order).toEqual(["pacing", "dispatch"]);

    // A second send through the SAME notifier must not signal again. One replay is one dispatch,
    // and without the internal guard a retry inside the helper would report two.
    await fetchWithHeaderTimeout(
      "https://example.test/v1/responses",
      { method: "POST" },
      new AbortController().signal,
      1_000,
      false,
      notifier,
    );
    expect(dispatched).toBe(1);
    expect(paced).toBe(2);
    expect(sends).toEqual(["https://example.test/v1/responses", "https://example.test/v1/responses"]);
  });

  test("returns the executor untouched when there is nothing to notify", () => {
    const { wrapped } = pacedExecutor(async () => {});
    expect(adapterSupportExecutor(wrapped)).toBe(wrapped);
    const observed = pacedExecutor(async () => {}, () => { throw new Error("unexpected inference dispatch"); });
    expect(adapterSupportExecutor(observed.wrapped)).not.toBe(observed.wrapped);
  });

  // The header deadline that cut large local-model prompts: resolveConnectTimeoutMs hands a
  // non-positive budget for a local upstream with no explicit connectTimeoutMs, and the helper
  // must then arm no header clock so a slow prefill is bounded only by the caller's abort signal.
  describe("non-positive header budget arms no deadline", () => {
    const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

    async function capturedSignal(timeoutMs: number): Promise<AbortSignal> {
      let seen!: AbortSignal;
      const executor = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen = init!.signal as AbortSignal;
        // Stay open long enough that a positive budget would elapse mid-flight.
        await delay(40);
        return new Response("ok");
      }) as typeof fetch;
      await fetchWithHeaderTimeout("https://local.test/v1/responses", { method: "POST" }, new AbortController().signal, timeoutMs, false, executor);
      return seen;
    }

    test.each([0, -1])("budget %s never aborts the composed signal on its own", async timeoutMs => {
      const signal = await capturedSignal(timeoutMs);
      await delay(30);
      expect(signal.aborted).toBe(false);
    });

    test("a positive budget still arms the header clock", async () => {
      let seen!: AbortSignal;
      const executor = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen = init!.signal as AbortSignal;
        await delay(40);
        return new Response("ok");
      }) as typeof fetch;
      await fetchWithHeaderTimeout("https://public.test/v1/responses", { method: "POST" }, new AbortController().signal, 5, false, executor).catch(() => {});
      await delay(30);
      expect(seen.aborted).toBe(true);
    });
  });
  test.each([false, true])("notification failure releases the slot (pre-acquired=%s)", async preAcquired => {
    let releases = 0, sends = 0;
    const slot = { leased: true, bodyTracked: false, released: false, release() { releases += 1; } };
    const fetch = async () => { sends++; return new Response("unexpected"); };
    const notifier = providerFetch({ adapter: "openai-responses", baseUrl: "https://example.test", fetch }, undefined, {
      httpOnly: true,
      pacingSlot: slot,
      pacingSlotAcquired: !preAcquired,
      onPhysicalDispatch: storedPoolReplayDispatchNotifier({ kind: "stored" }, {
        onStoredPool401ReplayDispatched() { throw new Error("notification failed"); },
      }),
    });
    await expect((async () => preAcquired
      ? notifier.fetchWithPacingSlot!(slot, "https://example.test")
      : notifier("https://example.test"))()).rejects.toThrow("notification failed");
    expect(releases).toBe(1);
    expect(sends).toBe(0);
  });
});

test.each(["direct", "combo", "credential replacement"] as const)("%s sidecar cancellation leaves the HTTP send uncharged", async mode => {
  const budget = createRequestExecutionBudget();
  const intent = { sendClass: mode === "credential replacement" ? "auth-recovery" : "initial",
    targetKey: "fixture", countedExternally: true } as const;
  const booked = mode === "direct" ? undefined : budget.reserveDispatch(intent);
  if (booked && !booked.allowed) throw new Error("fixture booking was denied");
  const permit = booked?.permit;
  const remaining = budget.remainingBaseSends(100) + (permit ? 1 : 0);
  const controller = new AbortController();
  const options = { sendBudget: budget, ...(mode === "combo" && permit
    ? { comboInitialSend: { permit }, comboAttempt: true } : {}) };
  const sendBudget = createResponsesSendBudget({ options, req: new Request("http://localhost/v1/responses"),
    logCtx: { model: "fixture", provider: "fixture" } });
  const sidecar = createSidecarSendBudget(options, sendBudget, () => undefined);
  if (mode === "credential replacement") sidecar.ownCredentialHop(permit);
  const receipt = sidecar.fetchOptions(createOpenAIChatAdapter({ adapter: "openai-chat", baseUrl: "https://fixture.example/v1" })).onPhysicalDispatch;
  let attemptOpened = false;
  let executorCalls = 0;
  const physical = (async (_input, init) => {
    executorCalls++;
    init?.signal?.throwIfAborted();
    throw new Error("unexpected upstream send");
  }) as typeof fetch;
  const send = providerFetch({ adapter: "openai-chat", baseUrl: "https://fixture.example/v1", fetch: physical }, undefined, {
    httpOnly: true,
    dispatchOverride: (input, init, execute) => {
      controller.abort();
      return execute(input, init);
    },
    onPhysicalDispatch: () => {
      receipt?.();
      attemptOpened = true;
    },
  });
  try {
    await expect(send("https://fixture.example/v1", { signal: controller.signal })).rejects.toHaveProperty("name", "AbortError");
  } finally {
    sidecar.release();
  }
  expect({ used: budget.used, attemptOpened, remaining: budget.remainingBaseSends(100) })
    .toEqual({ used: 0, attemptOpened: false, remaining });
  expect(executorCalls).toBe(0);
});
