/**
 * The native set manifest (native/native-set.json) that src/lib/native-set.ts checks at startup and before the
 * core WebAssembly module is loaded.
 *
 *   generate [--root <dir>] [--commit <sha>] [--target <os-cpu>] [--core-wasm <built .wasm>]
 *            Copies the built module into place, records every bundled artifact with its size and SHA-256, and
 *            loads the module once through the runtime bridge. release.yml runs it before npm pack.
 *   verify   --root <dir> --version <version> --commit <sha> [--manifest-sha256 <digest>]
 *            Checks an unpacked npm package without running anything from it. release.yml runs it in verify-release,
 *            with the digest that generate printed, so replacing the module and its manifest together is noticed.
 *
 * To ship another native artifact, add it to NATIVE_SET_SPECS and to "files" in package.json. The runtime reads
 * the rest from the manifest.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CORE_WASM_ID, NATIVE_SET_MANIFEST_PATH, NativeIntegrityError, hostNativeTarget, parseNativeSetManifest, readNativeFile,
  readNativeSetEntry, readNativeSetManifest,
  type NativeArtifactNeed, type NativeBuildIdentity, type NativeSetArtifact, type NativeSetManifest,
} from "../src/lib/native-set";
import { OCX_CORE_ABI_VERSION, loadOcxCoreBridge } from "../src/lib/ocx-wasm-bridge";
import { withoutGitRepositoryEnv } from "./git-repository-env";

export interface NativeSetSpec {
  readonly id: string;
  readonly path: string;
  /** Raise it when a caller and the artifact can no longer talk to each other. */
  readonly abi: number;
  readonly need: NativeArtifactNeed;
  /** The file runs on one operating system and CPU only. */
  readonly perTarget?: true;
}

export const NATIVE_SET_SPECS: readonly NativeSetSpec[] = [
  { id: CORE_WASM_ID, path: "native/ocx_core.wasm", abi: OCX_CORE_ABI_VERSION, need: "required" },
  // No release builds it yet. The entry appears once a build puts the file there.
  { id: "ocx-acp", path: "native/bin/ocx-acp", abi: 1, need: "optional", perTarget: true },
];

const at = (root: string, path: string): string => join(root, ...path.split("/"));
export const manifestDigest = (root: string): string =>
  createHash("sha256").update(readFileSync(at(root, NATIVE_SET_MANIFEST_PATH))).digest("hex");

/** The manifest for the files under `root`. A missing required artifact fails, and an optional one is left out. */
export function buildNativeSetManifest(
  root: string, build: { version: string; commit: string }, target: string,
  specs: readonly NativeSetSpec[] = NATIVE_SET_SPECS,
): NativeSetManifest {
  const artifacts: NativeSetArtifact[] = [];
  for (const { id, path, abi, need, perTarget } of specs) {
    const file = readNativeFile(at(root, path), {});
    if (!file.ok) {
      if (file.missing && need === "optional") continue;
      throw new Error(`${need} native artifact ${id} is ${file.missing ? "missing" : "unreadable"}: ${path}`);
    }
    const sha256 = createHash("sha256").update(file.bytes).digest("hex");
    artifacts.push({ id, path, size: file.bytes.byteLength, sha256, abi, ...(perTarget ? { target } : {}), need });
  }
  const manifest: NativeSetManifest = { schemaVersion: 1, version: build.version, commit: build.commit, artifacts };
  // The runtime's own parser decides what is valid, so a manifest it would refuse is never written.
  if (!parseNativeSetManifest(JSON.stringify(manifest))) throw new Error("the native set manifest would be refused at startup");
  return manifest;
}

export function writeNativeSetManifest(root: string, manifest: NativeSetManifest): string {
  const path = at(root, NATIVE_SET_MANIFEST_PATH);
  const temporary = `${path}.${randomUUID()}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return path;
}

/** Files the manifest has to account for: WebAssembly modules, and everything in native/bin. */
function bundledArtifacts(root: string): string[] {
  const names = (dir: string): string[] => existsSync(at(root, dir)) ? readdirSync(at(root, dir)) : [];
  return [
    ...names("native").filter(name => name.endsWith(".wasm")).map(name => `native/${name}`),
    ...names("native/bin").map(name => `native/bin/${name}`),
  ];
}

/** npm packs plain files only. A link in a packed tree would be checked here and be absent after installation. */
function requirePlainFile(root: string, path: string): void {
  if (realpathSync(at(root, path)) !== at(realpathSync(root), path)) throw new Error(`${path} is a link`);
}

/**
 * Check every artifact of a packed tree, those for other hosts and the optional ones included.
 * `manifestSha256` is the digest of the manifest as it was generated.
 */
export function verifyPackedNativeSet(
  root: string, build: NativeBuildIdentity, manifestSha256?: string, specs: readonly NativeSetSpec[] = NATIVE_SET_SPECS,
): NativeSetManifest {
  const source = { root, build, target: hostNativeTarget() };
  const set = readNativeSetManifest(source);
  if (!set.ok) throw new NativeIntegrityError(set.failure);
  const { manifest } = set;
  requirePlainFile(root, NATIVE_SET_MANIFEST_PATH);
  if (manifestSha256 !== undefined && manifestDigest(root) !== manifestSha256) {
    throw new Error("the packed native set manifest is not the one that was generated");
  }
  for (const spec of specs) {
    const entries = manifest.artifacts.filter(artifact => artifact.id === spec.id);
    if (entries.length === 0 && spec.need === "required") throw new Error(`the native set does not list ${spec.id}`);
    for (const entry of entries) {
      if (entry.path !== spec.path || entry.abi !== spec.abi || entry.need !== spec.need || (entry.target !== undefined) !== (spec.perTarget === true)) {
        throw new Error(`the native set describes ${spec.id} differently from this release`);
      }
    }
  }
  for (const artifact of manifest.artifacts) {
    const result = readNativeSetEntry(artifact, source);
    if (!result.ok) throw new NativeIntegrityError(result.failure);
    requirePlainFile(root, artifact.path);
  }
  const unlisted = bundledArtifacts(root).filter(path => !manifest.artifacts.some(artifact => artifact.path === path));
  if (unlisted.length > 0) throw new Error(`the native set does not list ${unlisted.join(", ")}`);
  return manifest;
}

function checkoutCommit(root: string): string {
  const result = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root, env: withoutGitRepositoryEnv(process.env), stdout: "pipe", stderr: "pipe" });
  if (!result.success) throw new Error(`cannot read the source commit: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

function generate(root: string, options: { commit?: string; target?: string; "core-wasm"?: string }): void {
  const commit = checkoutCommit(root);
  if (options.commit !== undefined && options.commit !== commit) throw new Error(`the checkout is at ${commit}, not at ${options.commit}`);
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  const target = options.target ?? hostNativeTarget();
  // A failure below must not leave the manifest of an earlier build beside the new files.
  rmSync(at(root, NATIVE_SET_MANIFEST_PATH), { force: true });
  if (options["core-wasm"] !== undefined) {
    writeFileSync(at(root, NATIVE_SET_SPECS.find(spec => spec.id === CORE_WASM_ID)!.path), readFileSync(resolve(options["core-wasm"])));
  }
  const manifest = buildNativeSetManifest(root, { version, commit }, target);
  const path = writeNativeSetManifest(root, manifest);
  try {
    const { backend } = loadOcxCoreBridge({ requireWasm: true, nativeSet: { root, build: { version, commit }, target } });
    console.log(`The core WebAssembly module loads (${backend})`);
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
  report("Recorded", manifest);
  const digest = manifestDigest(root);
  console.log(`Manifest sha256 ${digest}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `manifest_sha256=${digest}\n`);
}

function report(verb: string, manifest: NativeSetManifest): void {
  console.log(`${verb} ${manifest.artifacts.length} native artifact(s) for ${manifest.version} at ${manifest.commit}`);
  for (const { id, target, size, sha256 } of manifest.artifacts) console.log(`  ${id}${target ? ` (${target})` : ""}: ${size} bytes, sha256 ${sha256}`);
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    args: Bun.argv.slice(2), allowPositionals: true, strict: true,
    options: {
      root: { type: "string" }, version: { type: "string" }, commit: { type: "string" }, target: { type: "string" },
      "core-wasm": { type: "string" }, "manifest-sha256": { type: "string" },
    },
  });
  const [command, ...extra] = positionals;
  const root = resolve(values.root ?? join(import.meta.dir, ".."));
  if (command === "generate" && extra.length === 0 && values.version === undefined && values["manifest-sha256"] === undefined) {
    generate(root, values);
  } else if (command === "verify" && extra.length === 0 && values.root && values.version && values.commit && !values.target && !values["core-wasm"]) {
    report("Verified", verifyPackedNativeSet(root, { version: values.version, commit: values.commit }, values["manifest-sha256"]));
  } else {
    throw new Error("Usage: generate-native-set.ts generate [--root <dir>] [--commit <sha>] [--target <os-cpu>] [--core-wasm <file>] | verify --root <dir> --version <version> --commit <sha> [--manifest-sha256 <digest>]");
  }
}
