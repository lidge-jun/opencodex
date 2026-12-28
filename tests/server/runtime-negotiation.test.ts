import { expect, test } from "bun:test";
import future from "../fixtures/runtime-capabilities.json";
import { negotiateRuntimeCapabilities, RuntimeCapabilityCache } from "../../src/protocols/runtime-capabilities";

test("N-1 fallback grants no optional features and errors cannot downgrade", () => {
  expect(negotiateRuntimeCapabilities(404, null)).toBeNull();
  for (const status of [401, 403, 500]) expect(() => negotiateRuntimeCapabilities(status, future)).toThrow();
});

test("unknown engine survives negotiation, unknown optional is ignored and unknown required refuses", () => {
  expect(negotiateRuntimeCapabilities(200, future)).toMatchObject({ engine: "rust-m1", optional: [] });
  expect(() => negotiateRuntimeCapabilities(200, { ...future, required: ["future/2"] })).toThrow(/future\/2.*[Uu]pdate/);
  for (const change of [{ schema: 2 }, { component: "other" }, { buildSha: undefined }, { required: null },
    { stateRead: { config: [3, 2] } }, { abi: { wasm: 0.1 } }, { protocol: 1 }]) {
    expect(() => negotiateRuntimeCapabilities(200, { ...future, ...change })).toThrow();
  }
});

test("cache drops previous values on a pid, boot, build, version, endpoint or engine change", () => {
  const identity = { pid: 11, bootId: "a", port: 1212, version: future.version, engine: future.engine, buildSha: null };
  for (const change of [{ pid: 12 }, { bootId: "b" }, { buildSha: "a".repeat(40) }, { port: 1213 },
    { version: "3.0.1" }, { engine: "custom" }]) {
    const cache = new RuntimeCapabilityCache();
    const read = (peer: { engine: string; version: string; buildSha: string | null; pid: number; port: number; bootId: string }) =>
      cache.readVerified(peer, 200, JSON.stringify({ ...future, version: peer.version, engine: peer.engine, buildSha: peer.buildSha }));
    const first = read(identity);
    expect(read(identity)).toBe(first);
    expect(read({ ...identity, ...change })).not.toBe(first);
    expect(read(identity)).not.toBe(first);
    expect(() => cache.readVerified(identity, 200, JSON.stringify({ ...future, required: ["future/2"] }))).toThrow(/future/);
  }
});

for (const warm of [false, true]) {
  test(`a ${warm ? "warm" : "cold"} cache distinguishes an omitted build SHA from explicit null`, () => {
    const identity = { pid: 11, port: 1212, bootId: "a", engine: future.engine, version: future.version };
    const text = JSON.stringify(future);
    for (const missing of [identity, { ...identity, buildSha: undefined }]) {
      const cache = new RuntimeCapabilityCache();
      if (warm) expect(cache.readVerified({ ...identity, buildSha: null }, 200, text)?.buildSha).toBeNull();
      expect(() => cache.readVerified(missing, 200, text)).toThrow(/verify/);
    }
  });
}
