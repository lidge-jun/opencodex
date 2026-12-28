/** A package root with a native set in it, and the build that the set belongs to. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NATIVE_SET_MANIFEST_PATH, type NativeSetArtifact, type NativeSetManifest, type NativeSetSource } from "../../src/lib/native-set";
import { OCX_CORE_ABI_VERSION } from "../../src/lib/ocx-wasm-bridge";
import { removeTreeWithRetry } from "./remove-tree";

export const FIXTURE_BUILD = { version: "9.8.7", commit: "a".repeat(40) } as const;
export const FIXTURE_TARGET = "linux-x64";
export const CORE_PATH = "native/ocx_core.wasm";

const roots: string[] = [];
process.on("exit", () => { for (const root of roots) removeTreeWithRetry(root); });

export function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ocx-native-set-"));
  roots.push(root);
  return root;
}

export function putFile(root: string, path: string, content: string | Uint8Array): void {
  const file = join(root, ...path.split("/"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

export function artifactFor(bytes: Uint8Array, overrides: Partial<NativeSetArtifact> = {}): NativeSetArtifact {
  return {
    id: "core-wasm", path: CORE_PATH, size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex"),
    abi: OCX_CORE_ABI_VERSION, need: "required", ...overrides,
  };
}

export function manifestFor(artifacts: readonly NativeSetArtifact[], overrides: Partial<NativeSetManifest> = {}): NativeSetManifest {
  return { schemaVersion: 1, ...FIXTURE_BUILD, artifacts, ...overrides };
}

export function nativeSetFixture(options: {
  /** Null leaves the manifest out, as in a source checkout, whose build also has no known commit. */
  manifest: NativeSetManifest | string | null;
  files?: Readonly<Record<string, Uint8Array>>;
  source?: Partial<NativeSetSource>;
}): { root: string; source: NativeSetSource } {
  const root = fixtureRoot();
  const { manifest, files = {} } = options;
  if (manifest !== null) putFile(root, NATIVE_SET_MANIFEST_PATH, typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  for (const [path, bytes] of Object.entries(files)) putFile(root, path, bytes);
  const build = manifest === null ? { version: FIXTURE_BUILD.version, commit: null } : FIXTURE_BUILD;
  return { root, source: { root, build, target: FIXTURE_TARGET, ...options.source } };
}

/** A set whose manifest describes exactly these core module bytes. */
export function nativeSetForBytes(bytes: Uint8Array): NativeSetSource {
  return nativeSetFixture({ manifest: manifestFor([artifactFor(bytes)]) }).source;
}
