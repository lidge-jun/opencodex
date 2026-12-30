import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { fixtureArtifact, fixtureTar } from "./codex-cli-apply-artifact";
import type { CodexCliArtifactSet } from "../../src/codex/cli-update-artifacts";
import { verifyWindowsCodexCliLayout } from "../../src/codex/cli-update-windows-layout";

export const MAIN = "node_modules/@openai/codex", BACKING = "node_modules/@openai/codex-win32-x64";
export const NATIVE = "vendor/x86_64-pc-windows-msvc/bin/codex.exe", PACKAGE = "@openai/codex-win32-x64";
export const fileDigest = (bytes: string | Buffer) => createHash("sha256").update("codex-cli-observed-file-v1\0").update(bytes).digest("hex");
export function pe(machine = 0x8664, size = 65539): Buffer {
  const bytes = Buffer.alloc(size, 0x61);
  bytes.write("MZ"); bytes.writeUInt32LE(128, 60); bytes.write("PE\0\0", 128);
  bytes.writeUInt16LE(machine, 132); bytes.writeUInt16LE(1, 134);
  bytes.writeUInt16LE(240, 148); bytes.writeUInt16LE(2, 150); bytes.writeUInt16LE(0x20b, 152);
  return bytes;
}
export function fixture(alias = true) {
  const version = "1.2.3", backingVersion = alias ? `${version}-win32-x64` : version;
  const backingName = alias ? "@openai/codex" : PACKAGE;
  const mainFiles: Record<string, string | Buffer> = {
    "package.json": JSON.stringify({ name: "@openai/codex", version, bin: { codex: "bin/codex.js" },
      optionalDependencies: { [PACKAGE]: alias ? `npm:@openai/codex@${backingVersion}` : version } }),
    "bin/codex.js": "#!/usr/bin/env node\n// Synthetic entrypoint; never executed.\n",
    "README.md": "main auxiliary\n",
  };
  const backingFiles: Record<string, string | Buffer> = {
    "package.json": JSON.stringify({ name: backingName, version: backingVersion, os: ["win32"], cpu: ["x64"] }),
    [NATIVE]: pe(), "vendor/auxiliary.txt": "backing auxiliary\n",
  };
  const build = () => {
    const main = fixtureTar(mainFiles), backing = fixtureTar(backingFiles);
    const set: CodexCliArtifactSet = { platform: "win32", arch: "x64", main: fixtureArtifact(main, version),
      backing: fixtureArtifact(backing, backingVersion, PACKAGE, backingName) };
    return { main, backing, set };
  };
  return { mainFiles, backingFiles, build };
}
export const verify = (f: ReturnType<typeof fixture>) => {
  const input = f.build(); return verifyWindowsCodexCliLayout(input.set, input.main, input.backing);
};
export function editManifest(files: Record<string, string | Buffer>, change: (manifest: Record<string, any>) => void) {
  const value = JSON.parse(String(files["package.json"])); change(value); files["package.json"] = JSON.stringify(value);
}
export function rewriteTar(bytes: Buffer, change: (header: Buffer, name: string) => void): Buffer {
  const tar = gunzipSync(bytes);
  for (let offset = 0; offset < tar.length && tar[offset];) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString().replace(/\0.*$/s, "");
    const size = parseInt(header.subarray(124, 136).toString(), 8);
    change(header, name);
    header.fill(32, 148, 156);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(7, "0") + "\0", 148, 8);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return gzipSync(tar);
}
