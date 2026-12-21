import { afterEach, expect, test } from "bun:test";
import { authorizeDesktop, CompatibilitySetupError, parseCompatibilityCertificate, parseCompatibilityRuntime, runCompatibilityAction, runCompatibilitySetup } from "../src/desktop-compatibility-api";
import { DICTS } from "../src/i18n/catalogs";
const originalFetch = globalThis.fetch;
test("observation counters never upgrade response observations into native recovery proof", () => {
  const observation = { jsonSnapshots: 1, streamSnapshots: 3, validatedActiveStreams: 1, lastSnapshotAt: 1000,
    sourceProcessVerified: false, composerRecoveryVerified: false };
  const status = { supported: true, phase: "running", running: true,
    usage: { mode: "observe", phase: "observing", outputs: 0, appCacheConfirmed: false, observation } };
  expect(parseCompatibilityRuntime(status).usage?.observation).toEqual(observation);
  for (const invalid of [{ ...observation, sourceProcessVerified: true }, { ...observation, composerRecoveryVerified: true },
    { ...observation, streamSnapshots: -1 }, { ...observation, jsonSnapshots: "1" }, { ...observation, lastSnapshotAt: Infinity }]) {
    expect(() => parseCompatibilityRuntime({ ...status, usage: { ...status.usage, observation: invalid } })).toThrow("invalid_runtime_status");
  }
});
afterEach(() => { globalThis.fetch = originalFetch; });
test("status projection excludes private/unknown data and rejects coerced states", () => {
  const certificate = parseCompatibilityCertificate({ supported: true, state: "trusted", busy: null, fingerprint: "A".repeat(64), privateKey: "fixture-secret" });
  expect(JSON.stringify(certificate)).not.toContain("fixture-secret");
  expect(() => parseCompatibilityCertificate({ supported: true, state: ["trusted"], busy: null })).toThrow();
  expect(() => parseCompatibilityRuntime({ supported: true, phase: "off", running: true })).toThrow();
  expect(() => parseCompatibilityRuntime({ supported: true, phase: ["running"], running: true })).toThrow();
  expect(parseCompatibilityRuntime({ supported: true, phase: "running", running: true, contextFailure: "native_routing_unverified" }).contextFailure).toBe("native_routing_unverified");
  expect(() => parseCompatibilityRuntime({ supported: true, phase: "running", running: true, contextFailure: "untrusted-arbitrary-message" })).toThrow();
});
test("certificate actions bind the displayed fingerprint and never retry uncertain writes", async () => {
  const calls: RequestInit[] = [];
  globalThis.fetch = (async (_input, init) => { calls.push(init!); throw new TypeError("connection lost"); }) as typeof fetch;
  await expect(runCompatibilityAction("", { target: "certificate", action: "trust", fingerprint: "A".repeat(64) }, new AbortController().signal)).rejects.toThrow();
  expect(calls).toHaveLength(1);
  expect(JSON.parse(String(calls[0]!.body))).toEqual({ action: "trust", confirmed: true, fingerprint: "A".repeat(64) });
  await expect(runCompatibilityAction("", { target: "certificate", action: "renew" }, new AbortController().signal)).rejects.toThrow("certificate_fingerprint_required");
  expect(calls).toHaveLength(1);
});
test("only the deliberate apply action carries account-wide consent", async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = (async (_input, init) => { bodies.push(JSON.parse(String(init!.body))); return Response.json({ ok: true }); }) as typeof fetch;
  await runCompatibilityAction("", { target: "runtime", action: "start" }, new AbortController().signal);
  await runCompatibilityAction("", { target: "runtime", action: "apply" }, new AbortController().signal);
  expect(bodies).toEqual([{ action: "start", confirmed: true }, { action: "apply", confirmed: true, accountWideConsent: true }]);
});
test("the routed action asks for the standing routed-provider scope with account-wide consent", async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = (async (_input, init) => { bodies.push(JSON.parse(String(init!.body))); return Response.json({ ok: true }); }) as typeof fetch;
  await runCompatibilityAction("", { target: "runtime", action: "routed" }, new AbortController().signal);
  expect(bodies).toEqual([{ action: "apply", confirmed: true, accountWideConsent: true, scope: "routed-provider-capacity" }]);
});
test("one-click setup runs each missing step once, in order, and skips the ones already done", async () => {
  const run = async (state: { cert: string; phase: string; mode?: string; startup: boolean; routed: boolean; fingerprint?: string; stopAtEnd?: boolean; contextFailure?: string },
    confirmed?: string) => {
    const posts: { path: string; body: Record<string, unknown> }[] = [];
    globalThis.fetch = (async (input, init) => {
      const path = String(input).split("/").at(-1)!, body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (body) {
        posts.push({ path, body });
        if (body.action === "prepare") state.cert = "prepared"; if (body.action === "trust") state.cert = "trusted";
        if (body.action === "start") { state.phase = "running"; state.mode = "observe"; } if (body.action === "observe") state.mode = "observe";
        if (body.action === "apply") {
          if (state.mode !== "observe") return Response.json({ ok: false, activation: { accepted: false, reason: "activation-already-pending" } }, { status: 409 });
          state.mode = "routed"; if (state.stopAtEnd) { state.phase = "off"; state.mode = undefined; }
        }
        if (path === "settings") { state.startup = body.startOnProxyStart; state.routed = body.routedProviderUnlock; }
      }
      if (path === "certificate") return Response.json({ ok: true, certificate: { supported: true, state: state.cert, busy: null, ...(state.cert === "missing" ? {} : { fingerprint: state.fingerprint ?? "A".repeat(64) }) } });
      if (path === "settings") return Response.json({ ok: true, settings: { startOnProxyStart: state.startup, routedProviderUnlock: state.routed, revision: "a".repeat(64) } });
      return Response.json({ ok: true, runtime: { supported: true, phase: state.phase, running: state.phase === "running", contextFailure: state.contextFailure,
        ...(state.mode ? { usage: { mode: state.mode, phase: "observing", outputs: 0, appCacheConfirmed: false } } : {}) } });
    }) as typeof fetch;
    let failure: string | undefined;
    await runCompatibilitySetup("", new AbortController().signal, confirmed).catch((error: Error) => { failure = error.message; });
    const sent = posts.map(post => post.path === "settings" ? `settings:${post.body.startOnProxyStart}/${post.body.routedProviderUnlock}` : String(post.body.action));
    return failure ? [...sent, `error:${failure}`] : sent;
  };
  expect(await run({ cert: "missing", phase: "off", startup: false, routed: false })).toEqual(["prepare", "trust", "start", "settings:true/true", "apply"]);
  expect(await run({ cert: "trusted", phase: "running", mode: "observe", startup: true, routed: true })).toEqual(["apply"]);
  expect(await run({ cert: "trusted", phase: "running", mode: "routed", startup: true, routed: true })).toEqual([]);
  expect(await run({ cert: "trusted", phase: "running", mode: "observe", startup: false, routed: false,
    contextFailure: "native_routing_unverified" })).toEqual(["error:native_routing_unverified"]);
  // A running 3-minute trial is ended before the routed activation, which the server accepts only from observation.
  expect(await run({ cert: "trusted", phase: "running", mode: "apply", startup: true, routed: true })).toEqual(["observe", "apply"]);
  // An already prepared certificate is trusted only with the fingerprint the user confirmed.
  expect(await run({ cert: "prepared", phase: "off", startup: false, routed: false }, "A".repeat(64))).toEqual(["trust", "start", "settings:true/true", "apply"]);
  expect(await run({ cert: "prepared", phase: "off", startup: false, routed: false, fingerprint: "B".repeat(64) }, "A".repeat(64))).toEqual(["error:certificate_changed"]);
  // A service that is no longer running routed at the end is not reported as a finished setup.
  expect(await run({ cert: "trusted", phase: "running", mode: "observe", startup: true, routed: true, stopAtEnd: true })).toEqual(["apply", "error:setup_incomplete"]);
});
test.each(["rejected", "ambiguous"] as const)("a setup whose routed activation is %s after the save reports the saved preferences and the runtime apart", async outcome => {
  const state = { cert: "prepared", phase: "off", startup: false, routed: false }, writes: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const path = String(input).split("/").at(-1)!, body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (body) {
      writes.push(path === "settings" ? "settings" : String(body.action));
      if (body.action === "trust") state.cert = "trusted"; if (body.action === "start") state.phase = "running";
      if (path === "settings") { state.startup = body.startOnProxyStart; state.routed = body.routedProviderUnlock; }
      if (body.action === "apply") {
        if (outcome === "ambiguous") throw new TypeError("connection lost");
        return Response.json({ ok: false, activation: { accepted: false, reason: "native-context-changed" } }, { status: 409 });
      }
    }
    if (path === "certificate") return Response.json({ ok: true, certificate: { supported: true, state: state.cert, busy: null, fingerprint: "A".repeat(64) } });
    if (path === "settings") return Response.json({ ok: true, settings: { startOnProxyStart: state.startup, routedProviderUnlock: state.routed, revision: "b".repeat(64) } });
    return Response.json({ ok: true, runtime: { supported: true, phase: state.phase, running: state.phase === "running",
      ...(state.phase === "running" ? { usage: { mode: "observe", phase: "observing", outputs: 0, appCacheConfirmed: false } } : {}) } });
  }) as typeof fetch;
  const failure = await runCompatibilitySetup("", new AbortController().signal, "A".repeat(64)).then(() => null, (cause: unknown) => cause);
  expect(failure).toBeInstanceOf(CompatibilitySetupError);
  const partial = failure as CompatibilitySetupError;
  expect(partial.code).toBe(outcome === "rejected" ? "native-context-changed" : "connection_unconfirmed");
  expect(partial.settings).toMatchObject({ startOnProxyStart: true, routedProviderUnlock: true });
  expect(partial.status?.certificate.state).toBe("trusted");
  expect(partial.status?.runtime).toMatchObject({ phase: "running", usage: { mode: "observe" } });
  // Each write went out once: trust and the account-wide consent are never repeated by the status read.
  expect(writes).toEqual(["trust", "start", "settings", "apply"]);
});

test("Desktop authorization checks its own status, keeps codes out of errors and never replays the old action", async () => {
  const paths: string[] = [];
  globalThis.fetch = (async (input, init) => {
    paths.push(`${init?.method ?? "GET"} ${String(input)}`);
    return Response.json(init?.method === "POST" ? { ok: true, authorized: true } : { ok: true, supported: true, authorized: true });
  }) as typeof fetch;
  expect(await authorizeDesktop("", "ocx_pair_" + "A".repeat(43), new AbortController().signal)).toEqual({ supported: true, authorized: true, rememberedSession: false });
  expect(paths).toEqual(["POST /api/codex/desktop-compatibility/authorization", "GET /api/codex/desktop-compatibility/authorization"]);
  paths.length = 0;
  globalThis.fetch = (async input => { paths.push(String(input)); return Response.json({ error: "desktop_authorization_required" }, { status: 403 }); }) as typeof fetch;
  await expect(runCompatibilityAction("", { target: "runtime", action: "stop" }, new AbortController().signal)).rejects.toThrow("desktop_authorization_required");
  expect(paths).toHaveLength(1);
});
test("build assessment projection is strict, optional and keeps observed and assessed versions distinct", () => {
  const base = { supported: true, phase: "off", running: false };
  expect(parseCompatibilityRuntime(base).buildAssessment).toBeUndefined();
  expect(parseCompatibilityRuntime({ ...base, buildAssessment: null }).buildAssessment).toBeNull();
  const assessed = { assessedVersion: "26.924.2738.0", observedVersion: "26.1007.9446.0", verified: false, completedAt: 1770000000000 };
  expect(parseCompatibilityRuntime({ ...base, buildAssessment: assessed }).buildAssessment).toEqual(assessed);
  expect(parseCompatibilityRuntime({ ...base, buildAssessment: { ...assessed, observedVersion: "26.924.2738.0", verified: true } }).buildAssessment?.verified).toBe(true);
  expect(parseCompatibilityRuntime({ ...base, buildAssessment: { ...assessed, verified: true } }).buildAssessment).toMatchObject({ observedVersion: "26.1007.9446.0", verified: true });
  for (const invalid of [{ ...assessed, verified: true, observedVersion: null }, { ...assessed, assessedVersion: "26.924" }, { ...assessed, observedVersion: "C:\\path" },
    { ...assessed, verified: "true" }, { ...assessed, completedAt: 1.5 }, { ...assessed, completedAt: Infinity },
    { ...assessed, observedVersion: undefined }, "C:\\Program Files\\WindowsApps", 42])
    expect(() => parseCompatibilityRuntime({ ...base, buildAssessment: invalid })).toThrow("invalid_runtime_status");
});
test("every supported locale contains the complete compatibility consent namespace", () => {
  const keys = Object.keys(DICTS.en).filter(key => key.startsWith("desktopCompat."));
  expect(keys.length).toBeGreaterThan(20);
  for (const [locale, catalog] of Object.entries(DICTS)) {
    expect(Object.keys(catalog).filter(key => key.startsWith("desktopCompat."))).toEqual(keys);
    for (const key of keys) expect((catalog as Record<string, string>)[key]?.length).toBeGreaterThan(0);
    if (locale !== "en") expect(catalog["desktopCompat.trialRisk"]).not.toBe(DICTS.en["desktopCompat.trialRisk"]);
  }
});
