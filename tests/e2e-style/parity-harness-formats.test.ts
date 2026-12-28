import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { loadVectors } from "../../native/ocx-e2e/compare/load";
import { helperPath, repoPath } from "../helpers/repo-root";

const root = repoPath("native", "ocx-e2e", "vectors", "formats");
const kernels = ["body_limits", "envelopes", "no_proxy", "pid", "runtime_port", "usage", "zstd"];
const filenames = kernels.map(name => "formats." + name + ".json");

describe("shared format vectors", () => {
  test("the complete inventory loads together with unique ids", () => {
    expect(readdirSync(root).sort()).toEqual(filenames);
    expect(loadVectors(filenames, { root }).map(row => row.value.id)).toEqual(kernels.map(name => "formats." + name));
  });

  function checkVector(name: string) {
    const filename = "formats." + name + ".json";
    const [{ value }] = loadVectors([filename], { root });
    expect(value.id + ".json").toBe(filename);
    expect(value.kernel).toBe(value.id);
    expect(value.random).toEqual([]);
    expect(value.origin.kind).toBe("contract");
    // Process-state publication permanently sets an ownership bit. Keep it out of the test worker.
    const result = Bun.spawnSync([process.execPath, helperPath("parity-format-answer.ts")], {
      env: { ...process.env },
      stdin: Buffer.from(JSON.stringify({ kernel: value.kernel, input: value.input, now: value.now })),
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    const actual = JSON.parse(result.stdout.toString());
    const check = (expected: unknown) => {
      if (!isDeepStrictEqual(actual, expected)) throw new Error("format mismatch: " + value.id);
    };
    expect(actual).toEqual(value.expect);
    check(value.expect);
    const changed = structuredClone(value.expect);
    const data = changed.data as Record<string, unknown>;
    const first = Object.keys(data)[0]!;
    data[first] = "mutated answer";
    expect(() => check(changed)).toThrow("format mismatch");
  }

  test("formats.body_limits.json", () => checkVector("body_limits"));
  test("formats.envelopes.json", () => checkVector("envelopes"));
  test("formats.no_proxy.json", () => checkVector("no_proxy"));
  test("formats.pid.json", () => checkVector("pid"));
  test("formats.runtime_port.json", () => checkVector("runtime_port"));
  test("formats.usage.json", () => checkVector("usage"));
  test("formats.zstd.json", () => checkVector("zstd"));
});
