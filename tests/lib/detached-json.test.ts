import { expect, test } from "bun:test";
import { detachJson } from "../../src/lib/detached-json";
import { repoPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const roundTrip = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

test("a detached copy equals a JSON round trip", () => {
  const value = { text: "é\ud800\"", dropped: undefined, list: [1, undefined, null, true, false, "x"], empty: {}, none: [],
    numbers: [NaN, Infinity, -0, 1.5, 1e21], nested: { deep: [{ a: { b: [] } }] } };
  const detached = detachJson(value, () => {});
  expect(detached as unknown).toStrictEqual(roundTrip(value));
  expect(Object.is((detached.numbers as number[])[2], 0)).toBe(true);
  expect("dropped" in detached).toBe(false);
});

test("a __proto__ key stays an own property and never becomes the prototype", () => {
  const detached = detachJson(JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>, () => {});
  expect(Object.keys(detached)).toEqual(["__proto__"]);
  expect(Object.getPrototypeOf(detached)).toBe(Object.prototype);
  expect(detached.polluted).toBeUndefined();
});

test("mutating either side leaves the other unchanged, including a container used twice", () => {
  const shared = { name: "tool" };
  const source = { tools: [shared, shared] };
  const detached = detachJson(source, () => {});
  detached.tools[0]!.name = "changed";
  expect(source.tools[0]!.name).toBe("tool");
  expect(detached.tools[1]!.name).toBe("tool");
  source.tools.push({ name: "late" });
  expect(detached.tools.length).toBe(2);
});

// Heap growth is only meaningful in a process that holds nothing else, so each shape gets its own.
test.each([
  ["empty arrays", "() => []"],
  ["empty objects", "() => ({})"],
  ["objects with unique keys", "(_, index) => ({ ['key' + index]: 1 })"],
])("admission covers the memory of many %s, not their JSON size", (_name, element) => {
  const count = 100_000;
  const child = Bun.spawnSync([process.execPath, "-e", `
    const { detachJson } = await import("./src/lib/detached-json");
    const source = Array.from({ length: ${count} }, ${element});
    let admitted = 0;
    Bun.gc(true);
    const before = process.memoryUsage().heapUsed;
    const detached = detachJson(source, bytes => { admitted += bytes; });
    Bun.gc(true);
    const grown = process.memoryUsage().heapUsed - before;
    console.log(JSON.stringify({ admitted, grown, copied: detached.length, kept: source.length }));
  `], { cwd: repoPath(), timeout: SPAWN_BUDGET_MS });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  const { admitted, grown, copied, kept } = JSON.parse(child.stdout.toString()) as Record<string, number>;
  expect([copied, kept]).toEqual([count, count]);
  expect(grown).toBeGreaterThan(count * 40);
  expect(admitted).toBeGreaterThanOrEqual(grown!);
}, SPAWN_BUDGET_MS);

test("admission runs before each container is copied", () => {
  const refusal = new Error("refused");
  let calls = 0;
  expect(() => detachJson([[1], [2]], () => { if (++calls === 2) throw refusal; })).toThrow(refusal);
  expect(calls).toBe(2);
});

test("nesting deeper than the call stack is copied", () => {
  let value: unknown[] = [];
  for (let depth = 0; depth < 200_000; depth++) value = [value];
  let depth = 0;
  for (let node = detachJson(value, () => {}); node.length > 0; node = node[0] as unknown[]) depth++;
  expect(depth).toBe(200_000);
});

test("non-JSON values are refused", () => {
  expect(() => detachJson({ run: () => 1 }, () => {})).toThrow(TypeError);
});
