/**
 * Manifest for a captured OpenCodex home: what release wrote it, and the SHA-256 of every file.
 *
 * Git keeps neither empty directories nor full POSIX modes, so the manifest records both. A test
 * that restores a home reads them from here.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INIT_PID_NAMESPACE_SCOPE } from "../../src/lib/process-holder.mjs";
import { scanText } from "../privacy-scan";
import { errorText } from "./fixture-home-guard";

export const FIXTURE_MANIFEST_SCHEMA = "ocx-fixture-home/1";
export const FIXTURE_MANIFEST_NAME = "manifest.json";
export const FIXTURE_VARIANTS = ["clean", "interrupted"] as const;
export type FixtureVariant = (typeof FIXTURE_VARIANTS)[number];

export interface ReleaseSource {
  package: string;
  /** npm Subresource Integrity value of the published tarball. */
  integrity: string;
  gitTag: string;
  gitCommit: string;
}

export interface FixtureFile {
  /** Relative to the variant directory, always with forward slashes. */
  path: string;
  size: number;
  sha256: string;
  /** POSIX permission bits as written by the release; absent on Windows. */
  mode?: string;
}

export interface FixtureTree {
  files: FixtureFile[];
  emptyDirectories: string[];
}

export interface FixtureManifest {
  schema: typeof FIXTURE_MANIFEST_SCHEMA;
  version: string;
  source: ReleaseSource;
  platform: NodeJS.Platform;
  arch: string;
  bunVersion: string;
  /** Every package installed beside the release. Its own dependency ranges are resolved at capture time. */
  dependencies: Record<string, string>;
  /** Every credential, account and prompt in the home is made up. */
  syntheticOnly: true;
  /** Values the release stored inside the files, for a test that relocates the home. */
  captured: { userHome: string; port: number; upstreamPort: number };
  /** Fields whose machine-specific value was replaced by a made-up one of the same length. */
  neutralized: string[];
  variants: Record<FixtureVariant, FixtureTree>;
}

const RUNTIME_RECORD = "runtime-port.json";
const CREDENTIAL_RECORD = "local-credentials.json";
const LINUX_START = /^linux:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):(\d+)$/;
/** `:device:inode:size:mtime:ctime`, times in nanoseconds, as the credential record lists watched files. */
const FILE_IDENTITY = /:(\d+):(\d+)(:\d+:\d{16,}:\d{16,})/g;

/**
 * Replace what identifies the capturing machine: the boot id and start ticks (which give the boot
 * time), the host, boot, network and PID namespace digests that a running release stores beside its
 * PID, and the device and inode numbers of watched files. Lengths stay the same, so offsets inside
 * binary files do not move. Returns the replaced values, which the leak check then looks for.
 */
export function neutralizeHostIdentity(root: string): { fields: string[]; originals: string[] } {
  const record = JSON.parse(readFileSync(join(root, "interrupted", RUNTIME_RECORD), "utf8")) as { startTime?: unknown; ownerScope?: unknown };
  const replacements = new Map<string, string>();
  const fields: string[] = [];
  const started = typeof record.startTime === "string" ? LINUX_START.exec(record.startTime) : null;
  if (started) {
    const boot = "00000000-0000-4000-8000-000000000000";
    // The whole value first: once the boot id alone is replaced, it would no longer match.
    replacements.set(started[0], `linux:${boot}:${"1".repeat(started[2]!.length)}`);
    replacements.set(started[1]!, boot);
    fields.push(`${RUNTIME_RECORD}#startTime`);
  }
  for (const [name, value] of Object.entries(record.ownerScope ?? {})) {
    // The initial PID namespace is the same on every Linux machine. A container has one of its own.
    if (value === INIT_PID_NAMESPACE_SCOPE || typeof value !== "string") continue;
    if (!/^[0-9a-f]{32}$/.test(value)) throw new Error(`unexpected ownerScope.${name} in ${RUNTIME_RECORD}`);
    replacements.set(value, createHash("sha256").update(`ocx-fixture-home:${name}`).digest("hex").slice(0, 32));
    fields.push(`${RUNTIME_RECORD}#ownerScope.${name}`);
  }
  if (replacements.size === 0) throw new Error(`${RUNTIME_RECORD} names no owner identity; check what this release stores there`);
  for (const variant of FIXTURE_VARIANTS) {
    const path = join(root, variant, CREDENTIAL_RECORD);
    if (!existsSync(path)) continue;
    for (const [found, device, inode, rest] of readFileSync(path, "utf8").matchAll(FILE_IDENTITY)) {
      replacements.set(found, `:${"1".repeat(device!.length)}:${"1".repeat(inode!.length)}${rest}`);
      fields.push(`${CREDENTIAL_RECORD}#coverage.vector`);
    }
  }
  for (const file of describeTree(root).files) {
    const path = join(root, file.path);
    const before = readFileSync(path).toString("latin1");
    let after = before;
    for (const [from, to] of replacements) after = after.replaceAll(from, to);
    if (after !== before) writeFileSync(path, Buffer.from(after, "latin1"));
  }
  return { fields: [...new Set(fields)].sort(byText), originals: [...replacements.keys()] };
}

const byText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

/** Hash a directory. Links and special files are refused: a fixture holds plain files only. */
export function describeTree(root: string, platform: NodeJS.Platform = process.platform): FixtureTree {
  const files: FixtureFile[] = [];
  const emptyDirectories: string[] = [];
  const walk = (directory: string, prefix: string): void => {
    const names = readdirSync(directory).sort(byText);
    if (names.length === 0 && prefix !== "") emptyDirectories.push(prefix);
    for (const name of names) {
      const path = join(directory, name);
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        walk(path, relative);
        continue;
      }
      if (!stat.isFile()) throw new Error(`${relative} is not a regular file`);
      const bytes = readFileSync(path);
      files.push({
        path: relative,
        size: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        ...(platform === "win32" ? {} : { mode: (stat.mode & 0o777).toString(8).padStart(4, "0") }),
      });
    }
  };
  walk(root, "");
  return { files: files.sort((a, b) => byText(a.path, b.path)), emptyDirectories: emptyDirectories.sort(byText) };
}

export function writeManifest(root: string, manifest: FixtureManifest): void {
  writeFileSync(join(root, FIXTURE_MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
}

export function readManifest(root: string): FixtureManifest {
  return JSON.parse(readFileSync(join(root, FIXTURE_MANIFEST_NAME), "utf8")) as FixtureManifest;
}

export interface ExpectedRelease {
  version: string;
  source: ReleaseSource;
  /** The Bun version the release ships and therefore has to run on. */
  bun: string;
}

/** Every way a stored fixture differs from its manifest or from the pinned release. Empty means intact. */
export function verifyFixture(root: string, expected: ExpectedRelease): string[] {
  let manifest: FixtureManifest;
  try {
    manifest = readManifest(root);
  } catch (error) {
    return [`manifest is unreadable: ${errorText(error)}`];
  }
  const problems: string[] = [];
  if (manifest.schema !== FIXTURE_MANIFEST_SCHEMA) problems.push(`unknown manifest schema: ${String(manifest.schema)}`);
  if (manifest.version !== expected.version) problems.push(`manifest version is ${String(manifest.version)}, expected ${expected.version}`);
  for (const key of ["package", "integrity", "gitTag", "gitCommit"] as const) {
    if (manifest.source?.[key] !== expected.source[key]) problems.push(`source.${key} does not match the pinned release`);
  }
  if (manifest.syntheticOnly !== true) problems.push("the manifest does not carry the synthetic-only marker");
  if (manifest.bunVersion !== expected.bun) problems.push("bunVersion does not match the pinned release");
  if (typeof manifest.captured?.userHome !== "string" || !Number.isInteger(manifest.captured.port) || !Number.isInteger(manifest.captured.upstreamPort)) {
    problems.push("the manifest does not record the captured home and ports");
  }
  for (const name of Object.keys(manifest.variants ?? {})) {
    if (!(FIXTURE_VARIANTS as readonly string[]).includes(name)) problems.push(`unknown variant: ${name}`);
  }
  const allowed = new Set<string>([FIXTURE_MANIFEST_NAME, ...FIXTURE_VARIANTS]);
  for (const name of readdirSync(root)) if (!allowed.has(name)) problems.push(`unlisted entry: ${name}`);
  for (const variant of FIXTURE_VARIANTS) problems.push(...verifyVariant(root, variant, manifest.variants?.[variant]));
  return problems;
}

function verifyVariant(root: string, variant: FixtureVariant, listed: FixtureTree | undefined): string[] {
  if (!listed || !Array.isArray(listed.files) || listed.files.length === 0) return [`${variant}: the manifest lists no files`];
  let actual: FixtureTree;
  try {
    actual = describeTree(join(root, variant));
  } catch (error) {
    return [`${variant}: ${errorText(error)}`];
  }
  const problems: string[] = [];
  const found = new Map(actual.files.map(file => [file.path, file]));
  const seen = new Set<string>();
  for (const file of listed.files) {
    if (seen.has(file.path)) problems.push(`${variant}/${file.path}: listed twice`);
    seen.add(file.path);
    const current = found.get(file.path);
    if (!current) problems.push(`${variant}/${file.path}: missing`);
    else if (current.sha256 !== file.sha256 || current.size !== file.size) problems.push(`${variant}/${file.path}: content changed`);
  }
  for (const path of found.keys()) if (!seen.has(path)) problems.push(`${variant}/${path}: not in the manifest`);
  return problems;
}

/**
 * Verify every platform copy of one release and the directories above them. `homesRoot` can hold
 * directories of other releases, which have their own checks, but no loose files.
 */
export function verifyReleaseHomes(homesRoot: string, expected: ExpectedRelease): string[] {
  const problems: string[] = [];
  for (const entry of readdirSync(homesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) problems.push(`unexpected entry beside the releases: ${entry.name}`);
  }
  const directory = `v${expected.version}`;
  let platforms = 0;
  for (const entry of readdirSync(join(homesRoot, directory), { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      problems.push(`unexpected entry beside the platforms: ${entry.name}`);
      continue;
    }
    platforms += 1;
    const root = join(homesRoot, directory, entry.name);
    const found = verifyFixture(root, expected);
    problems.push(...found.map(problem => `${entry.name}: ${problem}`));
    if (found.length > 0) continue;
    const { platform, arch } = readManifest(root);
    if (`${platform}-${arch}` !== entry.name) problems.push(`${entry.name}: the manifest names ${platform}-${arch}`);
  }
  if (platforms === 0) problems.push(`${directory}: no platform copy`);
  return problems;
}

/**
 * One spelling for text that can hold paths: lower case, with every run of slashes and backslashes
 * as one slash. JSON doubles each backslash, and the release stores some JSON inside JSON.
 */
function foldPaths(text: string): string {
  return text.replace(/[\\/]+/g, "/").toLowerCase();
}

/** A value to look for in the folded latin1 text of a file, so its UTF-8 bytes are read the same way. */
function foldValue(value: string): string {
  return foldPaths(Buffer.from(value, "utf8").toString("latin1"));
}

/** In folded text, a home directory of any account or the directory of a per-user runtime manager. */
const USER_PATH = /\/(?:home|users)\/[^/\s"']+|(?<![\w.-])\/root(?![\w.-])|\/(?:\.?(?:nvm|fnm|volta|asdf)|\.bun)\//;

/**
 * Files that hold a path of a real account, such as the folder of a Node.js or Bun install. Unlike
 * `findFixtureLeaks` this needs no knowledge of the capturing machine, so CI can repeat it. Paths
 * below `userHome`, the temporary home of the capture, are expected.
 */
export function findUserPaths(root: string, userHome: string): string[] {
  const own = foldValue(userHome);
  return describeTree(root).files.filter(file => {
    const text = foldPaths(readFileSync(join(root, file.path)).toString("latin1"));
    return USER_PATH.test(text.replaceAll(own, "<capture home>"));
  }).map(file => `${file.path}: path of a user account`);
}

/**
 * Personal or machine data in a captured tree, by file and kind. Values are not returned:
 * whatever this finds must not be copied into a log. `forbidden` holds exact values to look for,
 * such as the real home directory.
 *
 * The repository privacy scan reads text extensions only, so this also covers SQLite and
 * extensionless files.
 */
export function findFixtureLeaks(root: string, forbidden: readonly string[] = []): string[] {
  const values = [...new Set(forbidden.filter(text => text.length > 0).map(foldValue))];
  const leaks: string[] = [];
  for (const file of describeTree(root).files) {
    const text = readFileSync(join(root, file.path)).toString("latin1");
    for (const finding of scanText(file.path, text)) leaks.push(`${file.path}: ${finding.kind}`);
    const folded = foldPaths(text);
    if (values.some(value => folded.includes(value))) leaks.push(`${file.path}: names this machine or its real home`);
  }
  return leaks;
}
