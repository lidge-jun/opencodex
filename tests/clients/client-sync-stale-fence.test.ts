import { expect, test } from "bun:test";

test("stale stopping verdict requires matching PID space and no teardown evidence", async () => {
  const { staleStoppingRuntimeVerdict } = await import("../../src/client/sync-runtime");
  const scope = { host: "same" };
  const record = { pid: 12345, port: 10100, clientStopping: true, ownerScope: scope };
  const deps = { ownScope: scope, platform: "darwin" as const,
    kill: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); },
    readStart: () => undefined, teardownEvidence: () => [] };
  expect(staleStoppingRuntimeVerdict(record, deps)).toBe("stale");
  expect(staleStoppingRuntimeVerdict({ ...record, ownerScope: { host: "foreign" } }, deps)).toBe("preserve");
  expect(staleStoppingRuntimeVerdict(record, { ...deps, teardownEvidence: () => [{ state: "quarantined" }] })).toBe("preserve");
  for (const state of ["valid", "invalid", "unscannable"] as const) {
    expect(staleStoppingRuntimeVerdict(record, { ...deps, teardownEvidence: () => [{ state }] })).toBe("preserve");
  }
  expect(staleStoppingRuntimeVerdict({ ...record, ownerScope: undefined }, deps)).toBe("preserve");
  expect(staleStoppingRuntimeVerdict(record, { ...deps, kill: () => {}, readStart: () => "new" })).toBe("preserve");
  // Reuse logic with placeholder identities; format validation has its own test below.
  expect(staleStoppingRuntimeVerdict({ ...record, startTime: "old" }, { ...deps, kill: () => {}, readStart: () => "new", validIdentity: () => true })).toBe("stale");
  const owner = { pid: 88, startTime: "darwin:1:0", nonce: "a".repeat(32) };
  expect(staleStoppingRuntimeVerdict({ ...record, clientStopOwner: owner }, { ...deps, observeOwner: () => "active" })).toBe("preserve");
  expect(staleStoppingRuntimeVerdict({ ...record, clientStopOwner: owner }, { ...deps, observeOwner: () => "unverified" })).toBe("preserve");
  expect(staleStoppingRuntimeVerdict({ ...record, clientStopOwner: owner }, { ...deps, observeOwner: () => "confirmed-stale" })).toBe("stale");
  expect(staleStoppingRuntimeVerdict({ ...record, startTime: "same" }, { ...deps, kill: () => {}, readStart: () => "same" })).toBe("preserve");
  expect(staleStoppingRuntimeVerdict({ ...record, startTime: "old" }, { ...deps, kill: () => { throw Object.assign(new Error(), { code: "EPERM" }); }, readStart: () => "new" })).toBe("preserve");
  expect(staleStoppingRuntimeVerdict({ ...record, clientStopOwner: owner }, { ...deps, platform: "linux", observeOwner: () => "confirmed-stale" })).toBe("preserve");
});

test("stale stopping admission rechecks new teardown evidence and record replacement", async () => {
  const { clientSyncRuntimeGuard } = await import("../../src/client/sync-runtime");
  const scope = { host: "same" };
  const original = { pid: 12345, port: 10100, clientStopping: true, ownerScope: scope };
  let current = original;
  let evidence: { state: "quarantined" }[] = [];
  const deps = { ownScope: scope, platform: "darwin" as const, readRuntime: () => current,
    kill: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); },
    readStart: () => undefined, teardownEvidence: () => evidence };
  const check = clientSyncRuntimeGuard(deps);
  expect(() => check()).not.toThrow();
  evidence = [{ state: "quarantined" }];
  expect(() => check()).toThrow();
  evidence = [];
  current = { ...original, port: 10101 };
  expect(() => check()).toThrow("client_runtime_changed");
});

test("route intent treats a proven stale stopping runtime as absent", async () => {
  const { assertRouteIntentPort } = await import("../../src/client/sync-runtime");
  const { runtimeOwnerScope, writeRuntimePort, removeRuntimePort } = await import("../../src/config/process-state");
  const pid = 2147483647;
  writeRuntimePort({ pid, port: 10100, clientStopping: true, ownerScope: runtimeOwnerScope() });
  try { expect(() => assertRouteIntentPort(10101)).not.toThrow(); }
  finally { removeRuntimePort(pid); }
});

test("recheck observes a stop owner becoming unverified", async () => {
  const { clientSyncRuntimeGuard } = await import("../../src/client/sync-runtime");
  const scope = { host: "same" };
  const owner = { pid: 88, startTime: "darwin:1:0", nonce: "a".repeat(32) };
  const record = { pid: 12345, port: 10100, clientStopping: true, ownerScope: scope, clientStopOwner: owner };
  let status: "confirmed-stale" | "unverified" = "confirmed-stale";
  const deps = { ownScope: scope, platform: "darwin" as const, readRuntime: () => record,
    kill: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); },
    readStart: () => undefined, teardownEvidence: () => [], observeOwner: () => status };
  const check = clientSyncRuntimeGuard(deps);
  status = "unverified";
  expect(() => check()).toThrow();
});


test("malformed stop owner is not proof of a stale owner", async () => {
  const { staleStoppingRuntimeVerdict } = await import("../../src/client/sync-runtime");
  const scope = { host: "same" };
  const record = { pid: 12345, port: 10100, clientStopping: true, ownerScope: scope, clientStopOwner: null };
  const deps = { ownScope: scope, platform: "darwin" as const,
    kill: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); }, teardownEvidence: () => [] };
  expect(staleStoppingRuntimeVerdict(record as unknown as import("../../src/config/process-state").RuntimePortState, deps)).toBe("preserve");
});

test("malformed runtime creation identity is not evidence of PID reuse", async () => {
  const { staleStoppingRuntimeVerdict } = await import("../../src/client/sync-runtime");
  const scope = { host: "same" };
  const record = { pid: 12345, port: 10100, clientStopping: true, ownerScope: scope, startTime: 123 };
  const deps = { ownScope: scope, platform: "darwin" as const, kill: () => {}, readStart: () => "new", teardownEvidence: () => [] };
  expect(staleStoppingRuntimeVerdict(record as unknown as import("../../src/config/process-state").RuntimePortState, deps)).toBe("preserve");
});

test("a malformed creation identity string on a live runtime keeps the fence", async () => {
  const { staleStoppingRuntimeVerdict } = await import("../../src/client/sync-runtime");
  const scope = { host: "same" };
  const record = { pid: 12345, port: 10100, clientStopping: true as const, ownerScope: scope, startTime: "invalid" };
  // The pid is alive and reports a well-formed identity; a record identity that is not one proves nothing.
  const deps = { ownScope: scope, platform: "darwin" as const, kill: () => {}, teardownEvidence: () => [],
    readStart: () => "linux:00000000-0000-0000-0000-000000000000:42" };
  expect(staleStoppingRuntimeVerdict(record, deps)).toBe("preserve");
  // Both identities well-formed and different is still positive evidence of reuse.
  expect(staleStoppingRuntimeVerdict({ ...record, startTime: "linux:00000000-0000-0000-0000-000000000000:41" },
    { ...deps, validIdentity: () => true })).toBe("stale");
});

test("two well-formed, different creation identities prove PID reuse through the real validator", async () => {
  const { staleStoppingRuntimeVerdict } = await import("../../src/client/sync-runtime");
  const { readClientStopProcessStart, validCreationIdentity } = await import("../../src/client/stop-teardown-owner");
  const observed = readClientStopProcessStart(process.pid);
  expect(observed).toBeDefined();
  // Step the trailing field down (up only at its floor) so the identity stays within every platform's bounds.
  const recorded = observed!.replace(/\d+$/, field => String(BigInt(field) > 1n ? BigInt(field) - 1n : BigInt(field) + 1n));
  expect(validCreationIdentity(recorded)).toBe(true);
  const scope = { host: "same" };
  const record = { pid: 12345, port: 10100, clientStopping: true as const, ownerScope: scope, startTime: recorded };
  const deps = { ownScope: scope, platform: "darwin" as const, kill: () => {}, teardownEvidence: () => [], readStart: () => observed };
  expect(staleStoppingRuntimeVerdict(record, deps)).toBe("stale");
  expect(staleStoppingRuntimeVerdict({ ...record, startTime: observed! }, deps)).toBe("preserve");
});
