import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { rewriteMachOUuid } from "../../scripts/lib/macho-uuid";
import { repoPath } from "../helpers/repo-root";

function fixture(commands: Array<[number, number]> = [[0x1b, 24], [2, 8]]): Buffer {
  const data = Buffer.alloc(32 + commands.reduce((n, [, size]) => n + size, 0));
  data.writeUInt32LE(0xfeedfacf, 0);
  data.writeUInt32LE(commands.length, 16);
  data.writeUInt32LE(data.length - 32, 20);
  let offset = 32;
  for (const [cmd, size] of commands) {
    data.writeUInt32LE(cmd, offset);
    data.writeUInt32LE(size, offset + 4);
    offset += size;
  }
  return data;
}

const rewrite = (data: Buffer, version = "1.0.0", arch = "arm64") =>
  rewriteMachOUuid(data, "opencodex", version, arch);

test("rewrites only the UUID payload deterministically per version and architecture", () => {
  const original = fixture();
  const changed = Buffer.from(original);
  const uuid = rewrite(changed);
  expect(uuid).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
  expect(changed.subarray(0, 40)).toEqual(original.subarray(0, 40));
  expect(changed.subarray(40, 56)).toEqual(Buffer.from(uuid.replaceAll("-", ""), "hex"));
  expect(changed.subarray(56)).toEqual(original.subarray(56));
  expect(rewrite(fixture())).toBe(uuid);
  expect(rewrite(fixture(), "1.0.1")).not.toBe(uuid);
  expect(rewrite(fixture(), "1.0.0", "x86_64")).not.toBe(uuid);
});

test("rejects fat files and malformed or ambiguous load commands without mutation", () => {
  const fat = fixture(); fat.writeUInt32LE(0xcafebabe, 0);
  const missing = fixture([[2, 8]]);
  const duplicate = fixture([[0x1b, 24], [0x1b, 24]]);
  const badSize = fixture([[0x1b, 32]]);
  const truncated = fixture(); truncated.writeUInt32LE(1000, 20);
  for (const [input, error] of [[fat, /fat Mach-O/], [missing, /not found/], [duplicate, /multiple/], [badSize, /LC_UUID size/], [truncated, /exceed/]] as const) {
    const before = Buffer.from(input);
    expect(() => rewrite(input)).toThrow(error);
    expect(input).toEqual(before);
  }
});

test("standalone Darwin rewrite precedes signing and desktop universal assembly", () => {
  const build = readFileSync(repoPath("scripts", "build-standalone.ts"), "utf8");
  const sidecar = readFileSync(repoPath("desktop", "scripts", "prepare-sidecar.ts"), "utf8");
  const release = readFileSync(repoPath(".github", "workflows", "release.yml"), "utf8");
  const at = (text: string, marker: string) => {
    const index = text.indexOf(marker);
    expect(index, marker).toBeGreaterThanOrEqual(0);
    return index;
  };
  const call = at(build, 'rewriteMachOUuidFile(executable, "opencodex", version, arch)');
  const guard = at(build, 'if (target.startsWith("bun-darwin-"))');
  expect(call).toBeGreaterThan(guard);
  expect(call).toBeLessThan(at(build.slice(guard), "\n}\n") + guard);
  expect(call).toBeGreaterThan(at(build, "await Bun.build("));
  expect(call).toBeLessThan(at(build, '"codesign"'));
  expect(sidecar).toContain('"build:standalone"');
  expect(at(release, "lipo -create")).toBeGreaterThan(at(release, "prepare-sidecar.ts --target x86_64-apple-darwin"));
});
