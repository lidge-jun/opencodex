import { expect, test } from "bun:test";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";
import { CLEANUP_WRITES, READ_ONLY_POSTS, SESSION_WRITES, WRITES_MISSING_FROM_LEGACY } from "../../src/protocols/management-write-compatibility";
import { isMissingFromLegacy, isVersionedWrite } from "../src/management-write-routes";
import legacy from "./fixtures/management-writes-v2.100.38.json";

const key = ([method, path]: readonly [string, string]) => method + " " + path;
/** A concrete request path for a registry pattern. */
const example = (path: string) => path.replace(/\{[^}]+\}/g, "example%2Fid");
const writes = MANAGEMENT_ROUTES.filter(route => route.mutates);

test("every write route that v2.100.38 does not have is listed", () => {
  const known = new Set(legacy.writes);
  const added = writes.map(route => key([route.method, route.path])).filter(route => !known.has(route));
  // A new write route belongs in WRITES_MISSING_FROM_LEGACY (src/protocols/management-write-compatibility.ts):
  // the dashboard must not send it to an older server.
  expect(WRITES_MISSING_FROM_LEGACY.map(key).sort()).toEqual(added.sort());
  expect(added.length).toBeGreaterThan(0);
});

test("the POST routes left open on a read-only page are exactly the registry's non-mutating ones", () => {
  const readOnly = MANAGEMENT_ROUTES.filter(route => !route.mutates && route.method !== "GET").map(route => key([route.method, route.path]));
  expect(READ_ONLY_POSTS.map(key).sort()).toEqual(readOnly.sort());
});

test("every other write in the registry is checked against the running server", () => {
  const session = new Set(SESSION_WRITES.map(key));
  for (const route of writes) {
    const path = example(route.path);
    expect([key([route.method, route.path]), isVersionedWrite(route.method, path)])
      .toEqual([key([route.method, route.path]), !session.has(key([route.method, route.path]))]);
  }
  for (const [method, path] of READ_ONLY_POSTS) expect(isVersionedWrite(method, example(path))).toBe(false);
});

test("cleanup writes are guarded writes that v2.100.38 has too", () => {
  for (const [method, path] of CLEANUP_WRITES) {
    expect(writes.some(route => route.method === method && route.path === path)).toBe(true);
    expect([isVersionedWrite(method, path), isMissingFromLegacy(method, path)]).toEqual([true, false]);
  }
});

test("a route nobody listed is treated as a write, and a pattern matches only its own depth", () => {
  expect(isVersionedWrite("POST", "/api/not-in-the-registry")).toBe(true);
  expect(isVersionedWrite("POST", "/api/keys/reveal/")).toBe(false);
  expect(isVersionedWrite("POST", "/api/keys/reveal/extra")).toBe(true);
  expect(isVersionedWrite("DELETE", "/api/keys/reveal")).toBe(true);
  expect(isMissingFromLegacy("POST", "/api/claude-cli/accounts")).toBe(true);
  expect(isMissingFromLegacy("GET", "/api/claude-cli/accounts")).toBe(false);
});
