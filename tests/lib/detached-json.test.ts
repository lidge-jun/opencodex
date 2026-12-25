import { expect, test } from "bun:test";
import { detachJson } from "../../src/lib/detached-json";

const roundTrip = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

test("a detached copy equals a JSON round trip", () => {
  const value = { text: "é\ud800\"", dropped: undefined, list: [1, undefined, null, true, false, "x"], empty: {}, none: [],
    numbers: [NaN, Infinity, -0, 1.5, 1e21], nested: { deep: [{ a: { b: [] } }] } };
  const detached = detachJson(value);
  expect(detached as unknown).toStrictEqual(roundTrip(value));
  expect(Object.is((detached.numbers as number[])[2], 0)).toBe(true);
  expect("dropped" in detached).toBe(false);
});

test("a __proto__ key stays an own property and never becomes the prototype", () => {
  const detached = detachJson(JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>);
  expect(Object.keys(detached)).toEqual(["__proto__"]);
  expect(Object.getPrototypeOf(detached)).toBe(Object.prototype);
  expect(detached.polluted).toBeUndefined();
});

test("mutating either side leaves the other unchanged, including a container used twice", () => {
  const shared = { name: "tool" };
  const source = { tools: [shared, shared] };
  const detached = detachJson(source);
  detached.tools[0]!.name = "changed";
  expect(source.tools[0]!.name).toBe("tool");
  expect(detached.tools[1]!.name).toBe("tool");
  source.tools.push({ name: "late" });
  expect(detached.tools.length).toBe(2);
});

test("nesting deeper than the call stack is copied", () => {
  let value: unknown[] = [];
  for (let depth = 0; depth < 200_000; depth++) value = [value];
  let depth = 0;
  for (let node = detachJson(value); node.length > 0; node = node[0] as unknown[]) depth++;
  expect(depth).toBe(200_000);
});

test("non-JSON values are refused", () => {
  expect(() => detachJson({ run: () => 1 })).toThrow(TypeError);
});
