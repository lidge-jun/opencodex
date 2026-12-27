/**
 * The native set: the WebAssembly module and native programs that belong to one build.
 *
 * `scripts/generate-native-set.ts` records each file in `native/native-set.json` with its size and SHA-256,
 * and binds the list to the package version and source commit. A matching ABI number says that two builds can
 * talk to each other. It does not say that the file came from this build, so nothing is approved by ABI alone.
 *
 * A caller gets the verified bytes, never a path to read again: a file replaced after the check cannot change
 * what runs. The verifier takes every fact from the manifest, so a new artifact needs no change here.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { readBoundedRegularFileSync } from "./bounded-file-read";
import { runningPackageRoot } from "./package-tree-integrity";
import { packageCommit, packageVersion } from "./package-version";
import { isStandaloneBinary } from "./standalone";

export const NATIVE_SET_MANIFEST_PATH = "native/native-set.json";
export const CORE_WASM_ID = "core-wasm";
export const CORE_WASM_ABI = 1;
/**
 * What this code cannot do without, with the ABI it speaks. A manifest that leaves one out, calls it optional or
 * names another ABI is refused for it. An updater therefore checks a new release with that release's own code.
 */
export const REQUIRED_NATIVE_ARTIFACTS: ReadonlyMap<string, number> = new Map([[CORE_WASM_ID, CORE_WASM_ABI]]);
export const MAX_NATIVE_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_ARTIFACTS = 64;

export type NativeArtifactNeed = "required" | "optional";

export interface NativeSetArtifact {
  readonly id: string;
  /** Relative to the package root, below `native/`, with forward slashes. */
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly abi: number;
  /** Operating system and CPU, such as `linux-x64`. Absent for a file that runs on every host. */
  readonly target?: string;
  readonly need: NativeArtifactNeed;
}

export interface NativeSetManifest {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly commit: string;
  readonly artifacts: readonly NativeSetArtifact[];
}

export interface NativeBuildIdentity {
  readonly version: string;
  /** Null in a source checkout and a standalone binary. Only a released package knows its commit. */
  readonly commit: string | null;
}

export type NativeIntegrityCode =
  | "manifest_missing" | "manifest_unreadable" | "manifest_invalid"
  | "version_mismatch" | "commit_mismatch"
  | "entry_missing" | "target_mismatch" | "abi_mismatch"
  | "artifact_missing" | "artifact_unreadable" | "size_mismatch" | "sha256_mismatch";

export interface NativeIntegrityFailure {
  readonly code: NativeIntegrityCode;
  /** Null when the manifest itself was refused, which refuses every artifact. */
  readonly id: string | null;
  readonly need: NativeArtifactNeed;
  readonly expected?: string | number;
  readonly actual?: string | number;
}

export class NativeIntegrityError extends Error {
  override readonly name = "NativeIntegrityError";
  constructor(readonly failure: NativeIntegrityFailure, message?: string) {
    super(message ?? `native artifact ${failure.id ?? "manifest"} refused: ${failure.code}`);
  }
}

/** Where a native set is and which build it has to belong to. */
export interface NativeSetSource {
  /** Null for a build that carries no native set. Nothing is searched for then. */
  readonly root: string | null;
  readonly build: NativeBuildIdentity;
  readonly target: string;
  /** Test seam: counts reads and changes a file between them. */
  readonly readFile?: (path: string, limit: number) => Uint8Array;
}

export type NativeSetManifestResult =
  | { readonly ok: true; readonly manifest: NativeSetManifest }
  | { readonly ok: false; readonly failure: NativeIntegrityFailure };

export type NativeArtifactResult =
  | { readonly ok: true; readonly artifact: NativeSetArtifact; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly failure: NativeIntegrityFailure };

export function hostNativeTarget(platform: string = process.platform, arch: string = process.arch): string {
  return `${platform === "win32" ? "windows" : platform}-${arch}`;
}

/**
 * The set of the running package. Version and commit come from the package.json loaded at process start.
 * A standalone binary ships no set and does not know its commit, so files beside it belong to something else.
 */
export function runningNativeSet(standalone: boolean = isStandaloneBinary()): NativeSetSource {
  return {
    root: standalone ? null : runningPackageRoot(),
    build: { version: packageVersion(), commit: packageCommit() },
    target: hostNativeTarget(),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const isCount = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;

function isArtifactPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 200 || value === NATIVE_SET_MANIFEST_PATH) return false;
  const [top, ...rest] = value.split("/");
  return top === "native" && rest.length > 0 && rest.every(part => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part));
}

function parseArtifact(raw: unknown): NativeSetArtifact | null {
  if (!isRecord(raw)) return null;
  const { id, path, size, sha256, abi, target, need } = raw;
  if (!matches(id, /^[a-z0-9][a-z0-9-]{0,63}$/) || !isArtifactPath(path)) return null;
  if (!isCount(size, MAX_NATIVE_ARTIFACT_BYTES) || !matches(sha256, /^[0-9a-f]{64}$/)) return null;
  if (!isCount(abi, 0xffff_ffff) || (need !== "required" && need !== "optional")) return null;
  if (target !== undefined && !matches(target, /^[a-z0-9]+-[a-z0-9]+$/)) return null;
  return { id, path, size, sha256, abi, ...(target === undefined ? {} : { target }), need };
}

/**
 * Null for anything that is not a complete, unambiguous manifest. Unknown fields are ignored, so an older
 * release can still check the set of a newer one.
 */
export function parseNativeSetManifest(text: string): NativeSetManifest | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!isRecord(raw) || raw.schemaVersion !== 1) return null;
  const { version, commit } = raw;
  if (!matches(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/) || !matches(commit, /^[0-9a-f]{40}$/)) return null;
  if (!Array.isArray(raw.artifacts) || raw.artifacts.length < 1 || raw.artifacts.length > MAX_ARTIFACTS) return null;
  const artifacts: NativeSetArtifact[] = [];
  for (const item of raw.artifacts) {
    const artifact = parseArtifact(item);
    if (!artifact) return null;
    for (const other of artifacts) {
      // Paths are compared without case because two of the supported file systems do so.
      if (other.path.toLowerCase() === artifact.path.toLowerCase()) return null;
      if (other.id !== artifact.id) continue;
      // One artifact may have a file per target. Any other repetition leaves the choice open.
      if (other.need !== artifact.need || !other.target || !artifact.target || other.target === artifact.target) return null;
    }
    artifacts.push(artifact);
  }
  return { schemaVersion: 1, version, commit, artifacts };
}

/**
 * Read a file once, in full. An absent file is told apart because an incomplete package is not a changed one.
 * Links are followed: `bun install --backend=symlink` installs every file as one, and the digest decides what
 * is accepted wherever the bytes come from.
 */
export function readNativeFile(
  path: string,
  source: Pick<NativeSetSource, "readFile">,
  limit: number = MAX_NATIVE_ARTIFACT_BYTES,
): { ok: true; bytes: Uint8Array } | { ok: false; missing: boolean } {
  try {
    const read = source.readFile ?? ((file, max) => readBoundedRegularFileSync(file, max, { followFinalSymlink: true }));
    return { ok: true, bytes: read(path, limit) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return { ok: false, missing: code === "ENOENT" || code === "ENOTDIR" };
  }
}

function readSetFile(source: NativeSetSource, path: string, limit?: number): ReturnType<typeof readNativeFile> {
  return source.root === null ? { ok: false, missing: true } : readNativeFile(join(source.root, ...path.split("/")), source, limit);
}

const refused = (
  code: NativeIntegrityCode, of: Pick<NativeIntegrityFailure, "id" | "need">,
  expected?: string | number, actual?: string | number,
): { ok: false; failure: NativeIntegrityFailure } => ({
  ok: false,
  failure: { code, id: of.id, need: of.need, ...(expected === undefined ? {} : { expected }), ...(actual === undefined ? {} : { actual }) },
});
const MANIFEST = { id: null, need: "required" } as const;

/** The manifest at `source.root`, refused unless it names the build that `source.build` describes. */
export function readNativeSetManifest(source: NativeSetSource): NativeSetManifestResult {
  const file = readSetFile(source, NATIVE_SET_MANIFEST_PATH, MAX_MANIFEST_BYTES);
  if (!file.ok) return refused(file.missing ? "manifest_missing" : "manifest_unreadable", MANIFEST);
  const manifest = parseNativeSetManifest(new TextDecoder().decode(file.bytes));
  if (!manifest) return refused("manifest_invalid", MANIFEST);
  const { version, commit } = source.build;
  if (manifest.version !== version) return refused("version_mismatch", MANIFEST, version, manifest.version);
  if (commit !== null && manifest.commit !== commit) return refused("commit_mismatch", MANIFEST, commit, manifest.commit);
  return { ok: true, manifest };
}

/** The entry that a host uses. Every check and every load goes through here, so they cannot disagree. */
function selectArtifact(
  manifest: NativeSetManifest, id: string, target: string, abi: number | undefined = REQUIRED_NATIVE_ARTIFACTS.get(id),
): { ok: true; artifact: NativeSetArtifact } | { ok: false; failure: NativeIntegrityFailure } {
  const candidates = manifest.artifacts.filter(artifact => artifact.id === id);
  if (candidates.length === 0 || (REQUIRED_NATIVE_ARTIFACTS.has(id) && candidates[0]!.need !== "required")) {
    return refused("entry_missing", { id, need: "required" });
  }
  const artifact = candidates.find(candidate => candidate.target === undefined || candidate.target === target);
  if (!artifact) {
    return refused("target_mismatch", candidates[0]!, target, candidates.map(candidate => candidate.target).join(","));
  }
  if (abi !== undefined && artifact.abi !== abi) return refused("abi_mismatch", artifact, abi, artifact.abi);
  return { ok: true, artifact };
}

function checkBytes(artifact: NativeSetArtifact, bytes: Uint8Array): NativeArtifactResult {
  if (bytes.byteLength !== artifact.size) return refused("size_mismatch", artifact, artifact.size, bytes.byteLength);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== artifact.sha256) return refused("sha256_mismatch", artifact, artifact.sha256, sha256);
  return { ok: true, artifact, bytes };
}

/** Read one manifest entry from disk once and return the bytes that were checked. */
export function readNativeSetEntry(artifact: NativeSetArtifact, source: NativeSetSource): NativeArtifactResult {
  const file = readSetFile(source, artifact.path);
  if (!file.ok) return refused(file.missing ? "artifact_missing" : "artifact_unreadable", artifact);
  return checkBytes(artifact, file.bytes);
}

/** The verified bytes of the artifact this host should use. `abi` is the version the caller speaks. */
export function readNativeArtifact(id: string, abi: number, source: NativeSetSource): NativeArtifactResult {
  const set = readNativeSetManifest(source);
  if (!set.ok) return set;
  const selected = selectArtifact(set.manifest, id, source.target, abi);
  return selected.ok ? readNativeSetEntry(selected.artifact, source) : selected;
}

/** Check bytes that came from somewhere else, such as an operator's path, against this build's entry. */
export function verifyNativeArtifactBytes(id: string, abi: number, bytes: Uint8Array, source: NativeSetSource): NativeArtifactResult {
  const set = readNativeSetManifest(source);
  if (!set.ok) return set;
  const selected = selectArtifact(set.manifest, id, source.target, abi);
  return selected.ok ? checkBytes(selected.artifact, bytes) : selected;
}

/**
 * `fallback`: a refused required artifact is reported and its TypeScript copy serves instead.
 * `strict`: it fails the set, for an update that has to roll back once that copy is gone.
 */
export type NativeSetMode = "fallback" | "strict";

export type NativeSetReport =
  | {
    readonly ok: true;
    /** False for a source checkout or standalone binary that carries no native set. */
    readonly packaged: boolean;
    readonly verified: readonly string[];
    readonly failures: readonly NativeIntegrityFailure[];
  }
  | { readonly ok: false; readonly failure: NativeIntegrityFailure; readonly failures: readonly NativeIntegrityFailure[] };

/** Check every artifact this host would use. A refused optional artifact never fails the set. */
export function verifyNativeSet(source: NativeSetSource, mode: NativeSetMode): NativeSetReport {
  const set = readNativeSetManifest(source);
  if (!set.ok) {
    if (mode === "strict") return { ok: false, failure: set.failure, failures: [set.failure] };
    const expected = source.build.commit !== null || set.failure.code !== "manifest_missing";
    return { ok: true, packaged: expected, verified: [], failures: expected ? [set.failure] : [] };
  }
  const verified: string[] = [];
  const failures: NativeIntegrityFailure[] = [];
  const { artifacts } = set.manifest;
  for (const id of new Set([...REQUIRED_NATIVE_ARTIFACTS.keys(), ...artifacts.map(artifact => artifact.id)])) {
    const selected = selectArtifact(set.manifest, id, source.target);
    const result = selected.ok ? readNativeSetEntry(selected.artifact, source) : selected;
    if (result.ok) verified.push(id);
    else failures.push(result.failure);
  }
  const failure = failures.find(candidate => candidate.need === "required");
  if (mode === "strict" && failure) return { ok: false, failure, failures };
  return { ok: true, packaged: true, verified, failures };
}

/** One line per refusal. It names no local path. */
export function warnNativeIntegrity(failure: NativeIntegrityFailure, warn: (line: string) => void = console.warn): void {
  const action = failure.id === null ? "native_set_disabled"
    : failure.need === "optional" ? "capability_disabled" : "typescript_fallback";
  warn(`[native-set] ${JSON.stringify({ event: "native_artifact_refused", ...failure, action })}`);
}

/** Report what a starting server will not use. It never throws: the TypeScript copies still serve. */
export function reportNativeSetAtStartup(
  source: NativeSetSource = runningNativeSet(),
  warn: (line: string) => void = console.warn,
): NativeSetReport {
  const report = verifyNativeSet(source, "fallback");
  for (const failure of report.failures) warnNativeIntegrity(failure, warn);
  return report;
}
