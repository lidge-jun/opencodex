import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createOcxCoreFallbackBridge } from "../../src/lib/ocx-wasm-bridge";
import { repoPath } from "../helpers/repo-root";

const GOLDEN_PATH = repoPath("native", "ocx-e2e", "vectors", "wasm", "golden_parity_vectors.json");

type Golden = {
  name: string;
  request: Record<string, unknown>;
  expected?: unknown;
  expectedErrorCode?: string;
};

function withOneLeafChanged(value: unknown): unknown[] {
  if (Array.isArray(value) && value.length) return value.flatMap((item, index) => withOneLeafChanged(item).map(changed => value.with(index, changed)));
  if (value !== null && typeof value === "object" && Object.keys(value).length) {
    return Object.entries(value).flatMap(([key, field]) => withOneLeafChanged(field).map(changed => ({ ...value, [key]: changed })));
  }
  if (typeof value === "number") return [value + 1];
  if (typeof value === "string") return [value + "x"];
  if (typeof value === "boolean") return [!value];
  return ["changed"];
}

function readGolden(): Golden[] {
  return JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Golden[];
}

describe("moved WASM ABI golden vectors", () => {
  const bridge = createOcxCoreFallbackBridge();

  test("every expected answer matches the Bun bridge", () => {
    for (const vector of readGolden()) {
      const actual = JSON.parse(bridge.dispatchRawJson(JSON.stringify(vector.request))) as Record<string, unknown>;
      if (vector.expected !== undefined) expect(actual).toEqual(vector.expected);
      else expect((actual.error as { code?: string } | undefined)?.code).toBe(vector.expectedErrorCode);
    }
  });

  test("every expected leaf mutation fails the Bun reader", () => {
    for (const vector of readGolden()) {
      const actual = JSON.parse(bridge.dispatchRawJson(JSON.stringify(vector.request))) as Record<string, unknown>;
      if (vector.expected !== undefined) {
        for (const changed of withOneLeafChanged(vector.expected)) expect(actual).not.toEqual(changed);
      } else {
        expect((actual.error as { code?: string } | undefined)?.code).not.toBe((vector.expectedErrorCode ?? "") + "x");
      }
    }
  });
});
