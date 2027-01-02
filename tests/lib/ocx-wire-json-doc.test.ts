import { beforeAll, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { repoPath } from "../helpers/repo-root";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const cargo = rustToolchainEnv("cargo");
const skipped = !process.env.CI && cargo.bin === null;

function jsMergePatch(target: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    return patch;
  }
  const base: Record<string, unknown> =
    target !== null && typeof target === "object" && !Array.isArray(target)
      ? { ...(target as Record<string, unknown>) }
      : {};
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === null) {
      delete base[key];
    } else {
      base[key] = jsMergePatch(base[key], value);
    }
  }
  return base;
}

describe.skipIf(skipped)("ocx-wire JsonDoc parity against Bun JSON", () => {
  let parityBin = "";

  const runBatch = (commands: readonly string[]): string[] => {
    const result = Bun.spawnSync([parityBin], {
      stdin: Buffer.from(commands.join("\n") + "\n", "utf8"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const lines = result.stdout.toString().replace(/\r\n/g, "\n").split("\n");
    expect(lines.pop()).toBe("");
    return lines;
  };

  beforeAll(() => {
    expect(cargo.bin, cargo.describe()).not.toBeNull();
    const manifest = repoPath("native", "ocx-wire", "Cargo.toml");
    const build = Bun.spawnSync(
      [cargo.bin!, "build", "--locked", "--manifest-path", manifest, "--example", "json_doc_parity"],
      {
        env: { ...cargo.env, CARGO_INCREMENTAL: "0" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 120_000,
      },
    );
    expect(build.exitCode, `${build.stderr.toString()}\n${cargo.describe()}`).toBe(0);
    const targetDir = process.env.CARGO_TARGET_DIR?.trim();
    const root = targetDir ? resolve(targetDir) : repoPath("native", "target");
    const suffix = process.platform === "win32" ? ".exe" : "";
    parityBin = join(root, "debug", "examples", `json_doc_parity${suffix}`);
  }, 120_000);

  test("round-trips key order, array indices, duplicates, numbers, surrogates, emoji, and env literals byte-for-byte", () => {
    const numericSamples = [
      "0", "-0", "-0.0", "1.0", "-1.0", "0.1", "0.2", "0.3", "-0.125",
      "9007199254740991", "9007199254740992", "9007199254740993", "-9007199254740991", "-9007199254740993",
      "1e20", "1e21", "-1e20", "-1e21", "999999999999999900000", "100000000000000000000",
      "1e-6", "1e-7", "0.000001", "0.0000009999999999999999", "0.00000123", "0.000000123",
      "5e-324", "2.2250738585072014e-308", "1.7976931348623157e308", "-1.7976931348623157e308",
      "1e400", "-1e400", "1e-400", "-1e-400", "1234567890.1234567", "3.141592653589793",
    ];
    for (let exp = -30; exp <= 30; exp += 3) {
      numericSamples.push(`1.2345678901234567e${exp}`, `-9.876543210987654e${exp}`);
    }

    const rawPayloads = [
      "{}",
      "[]",
      "null",
      "true",
      "false",
      '{"z":1,"a":2,"m":3}',
      '{"b":1,"2":1,"10":1,"0":1,"01":1,"4294967294":1,"4294967295":1,"-1":1}',
      '{"a":1,"b":2,"a":3,"2":10,"0":20,"2":30}',
      '{"\\ud83d\\ude00":1,"😀":2}',
      '{"\\ud800":1,"a":2,"\\udc00":3}',
      '"\\ud800"',
      '"\\udc00"',
      '"a\\ud800b\\udfffc"',
      '"\\ud83d\\ude00"',
      '"\\udc00\\ud800"',
      '"\\ud800\\ud83d\\ude00"',
      '"\\uD800\\u1234"',
      '"\\u0000\\b\\t\\n\\u000b\\f\\r\\u001f\\"\\\\/\\u007f\\u2028\\u2029"',
      '{"env_ref":"${OCX_ENDPOINT_URL}","nested":{"placeholder":"${OCX_PROFILE_NAME}","keep":[1.0,-0,"👨‍👩‍👧‍👦","한글"]}}',
      ...numericSamples,
    ];

    const outputs = runBatch(rawPayloads.map((raw) => `ROUNDTRIP\t${raw}`));
    expect(outputs).toHaveLength(rawPayloads.length);
    for (let i = 0; i < rawPayloads.length; i += 1) {
      const raw = rawPayloads[i]!;
      const expected = JSON.stringify(JSON.parse(raw));
      expect(outputs[i], `case ${i}: ${raw}`).toBe(`OK\t${expected}`);
    }
  });

  test("matches Bun JSON.stringify pretty-print output byte-for-byte", () => {
    const payloads = [
      "{}",
      "[]",
      '{"z":1,"2":2,"nested":{"empty_obj":{},"empty_arr":[],"list":[1.0,"${ENV_VAR}","\\ud800"]}}',
    ];
    const outputs = runBatch(payloads.map((raw) => `PRETTY\t2\t${raw}`));
    for (let i = 0; i < payloads.length; i += 1) {
      const expected = JSON.stringify(JSON.parse(payloads[i]!), null, 2).replaceAll("\n", "\\n");
      expect(outputs[i], payloads[i]).toBe(`OK\t${expected}`);
    }
  });

  test("matches JavaScript surgical set, remove, and RFC 7396 merge patch semantics", () => {
    const base = '{"unknown":"${KEEP_ME}","z":1,"2":2,"nested":{"keep":"${NESTED}","drop":true,"a":10}}';
    const patch = '{"z":null,"nested":{"drop":null,"added":20},"10":3,"fresh":{"ok":1,"gone":null}}';

    const [setOut, removeOut, mergeOut] = runBatch([
      `SET\t${base}\tz\t99.0`,
      `REMOVE\t${base}\tz`,
      `MERGE\t${base}\t${patch}`,
    ]);

    const setExpected = JSON.parse(base) as Record<string, unknown>;
    setExpected.z = 99.0;
    expect(setOut).toBe(`OK\t${JSON.stringify(setExpected)}`);

    const removeExpected = JSON.parse(base) as Record<string, unknown>;
    delete removeExpected.z;
    expect(removeOut).toBe(`OK\t${JSON.stringify(removeExpected)}`);

    const mergeExpected = jsMergePatch(JSON.parse(base), JSON.parse(patch));
    expect(mergeOut).toBe(`OK\t${JSON.stringify(mergeExpected)}`);
  });

  test("rejects malformed JSON inputs that Bun JSON.parse rejects", () => {
    const invalid = [
      "\uFEFF{}",
      "01",
      "-01",
      "+1",
      "1.",
      ".5",
      "1e",
      "[1,]",
      '{"a":1,}',
      '"\\x20"',
      '"\\u123"',
      "1 2",
    ];
    const outputs = runBatch(invalid.map((raw) => `ROUNDTRIP\t${raw}`));
    for (let i = 0; i < invalid.length; i += 1) {
      expect(() => JSON.parse(invalid[i]!)).toThrow();
      expect(outputs[i], invalid[i]).toStartWith("ERR\t");
    }
  });
});
