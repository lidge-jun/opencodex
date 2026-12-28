import { describe, expect, test } from "bun:test";
import { exceedsJsonContainerLimit, JsonContainerCounter } from "../../src/lib/json-container-count";

const encode = (text: string) => new TextEncoder().encode(text);

function countIn(text: string, chunkBytes: number): number {
  const bytes = encode(text);
  const counter = new JsonContainerCounter(Number.MAX_SAFE_INTEGER);
  for (let at = 0; at < bytes.length; at += chunkBytes) counter.add(bytes.subarray(at, at + chunkBytes));
  return counter.count;
}

/** The answer JSON.parse gives, to compare the byte scan with. */
function containersOf(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  return 1 + Object.values(value).reduce((sum: number, item) => sum + containersOf(item), 0);
}

const far = "x".repeat(300);
const bodies: Record<string, unknown> = {
  "nested objects and arrays": { a: [{ b: [] }, {}, [[1]]], c: null },
  "brackets inside strings and keys": { "[{": "[[{{", b: ["}]", "{"] },
  "escaped quotes before brackets": { a: "\"[{\"", b: "\\\"[", c: ["\\"] },
  "runs of backslashes": { a: "\\", b: "\\\\[", c: "\\\\\\\"{", d: [] },
  "multi-byte characters": { "é[": "😀{", b: ["한글[", {}] },
  "a closing quote far from the opening one": { a: far + "[", b: far + "\\", c: [far + "\"[" + far], d: {} },
};

describe("JSON container count", () => {
  for (const [name, body] of Object.entries(bodies)) {
    test(name + ", at every chunk size", () => {
      const text = JSON.stringify(body);
      const expected = containersOf(body);
      for (let size = 1; size <= encode(text).length; size++) expect(countIn(text, size)).toBe(expected);
    });
  }

  test("unicode escapes and whitespace do not change the count", () => {
    expect(countIn(' { "a" : "\\u005b\\u0022[" ,\n "b" : [ ] } ', 1)).toBe(2);
  });

  test("allows the limit itself, then stops inside the chunk that passes it", () => {
    const counter = new JsonContainerCounter(3);
    expect(counter.add(encode("[[["))).toBe(false);
    expect(counter.add(encode("[[[[[["))).toBe(true);
    expect(counter.count).toBe(4);
  });

  test("a chunk that is a view into a larger buffer counts only its own bytes", () => {
    const counter = new JsonContainerCounter(10);
    counter.add(encode("[[[[[[[[").subarray(2, 4));
    expect(counter.count).toBe(2);
  });

  test("complete text and bytes give the same answer", () => {
    for (const [text, over] of [["[[],[]]", false], ["[[],[],[]]", true], ['["[[[[[["]', false]] as const) {
      expect(exceedsJsonContainerLimit(text, 3)).toBe(over);
      expect(exceedsJsonContainerLimit(encode(text), 3)).toBe(over);
    }
  });
});
