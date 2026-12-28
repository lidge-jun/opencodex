#!/usr/bin/env bun
/**
 * Capture a Windows OpenCodex home written by the published package.
 *
 *   bun scripts/capture-fixture-home-win.ts --work-dir <new folder in the OS temp folder> [--out <folder>]
 *
 * The state files come from `@bitkyc08/opencodex@2.100.38` itself: its CLI, its server and its own store
 * writers. The current source tree never writes them, because a fixture made by current code cannot show
 * that current code reads what an older release left behind.
 *
 * Every credential is a marked fake. The script refuses to run when the work folder or the output folder is,
 * contains, or resolves into a real user home, and it never opens one.
 */
import { dlopen, ptr, read, type Pointer } from "bun:ffi";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir, hostname, release, tmpdir, userInfo } from "node:os";
import { join, relative, resolve, sep, win32 } from "node:path";
import { resolveTrustedWindowsSystemDirectory } from "../src/lib/windows-elevation";
import { scanText } from "./privacy-scan";

export const FIXTURE_PACKAGE = "@bitkyc08/opencodex";
export const FIXTURE_VERSION = "2.100.38";
export const FIXTURE_PLATFORM = "win32";
/** The registry's integrity value for the pinned tarball. A republished or altered package stops the capture. */
export const FIXTURE_INTEGRITY =
  "sha512-UB7QyFDAMDfkdPV15ChVrl4ZfoAmfFJysJ6vGZn05s9b2MXkyk7CeCX2yS2RDmBa4CIDx7tr3+pSkf5GclnImg==";
export const WORK_DIR_PREFIX = "ocx-fixture-home-";
/** Dependencies resolve as they did just after this release, so a later capture installs the same versions. */
const DEPENDENCIES_BEFORE = "2026-12-27T06:00:00.000Z";
/** Every credential in the fixture starts with this, so a real one cannot pass for a fixture value. */
export const FAKE_SECRET_PREFIX = "ocx_test_fixture_";
/** The runtime reads its generated secrets only as 43 base64url characters. An admin token adds a prefix. */
const ADMIN_TOKEN_PREFIX = "ocx_admin_";
const FAKE_ADMIN_TOKEN = ADMIN_TOKEN_PREFIX + (FAKE_SECRET_PREFIX + "admin_token_").padEnd(43, "0");
const FAKE_ATTESTATION_SECRET = (FAKE_SECRET_PREFIX + "attestation_").padEnd(43, "0");
/** Some values are read only as 64 hexadecimal digits or 32 bytes, so the marker is written in that form. */
const FAKE_HEX_SECRET = Buffer.from(FAKE_SECRET_PREFIX + "quota_pool_key_").toString("hex");
const FAKE_LEDGER_SALT = Buffer.from(FAKE_SECRET_PREFIX + "ledger_salt_000").toString("hex");
const FAKE_REPLAY_SALT = FAKE_SECRET_PREFIX + "replay_salt_000";
const FAKE_AFFINITY_KEY = FAKE_SECRET_PREFIX + "affinity_key_00";
/** The runtime record names its host by an unsalted 32-digit digest, which would confirm a guessed host name. */
const FAKE_HOST_DIGEST = Buffer.from("ocx_test_fixture").toString("hex");
export const MANIFEST_FILE = "manifest.json";
export const HOME_FOLDER = "home";
/** Git would otherwise turn CRLF into LF at commit, and the hashes would no longer match. */
const ATTRIBUTES_FILE = ".gitattributes";
const ATTRIBUTES_TEXT = HOME_FOLDER + "/** -text\n";
/** Where the captured profile appears to live once the machine's own paths are replaced. */
export const PLACEHOLDER_PROFILE = win32.join("C:\\", "Users", "example");
const PLACEHOLDER_SID = "S-1-5-21-1000000000-2000000000-3000000000-1001";
const PLACEHOLDER_HOME = win32.join(PLACEHOLDER_PROFILE, ".opencodex");
/** The service files list the folder of node.exe, which a version manager keeps inside the real profile. */
const PLACEHOLDER_NODE_DIR = win32.join("C:\\", "Program Files", "nodejs");
const REGISTRY_FOLDER = "ocx-homes/";

const REPO_ROOT = resolve(import.meta.dir, "..");
const FIXTURES_ROOT = join(REPO_ROOT, "tests", "fixtures", "homes");

// ── Isolation guard ──────────────────────────────────────────────────────────

export class CaptureRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaptureRefusal";
  }
}

export interface FolderEntry {
  readonly name: string;
  readonly link: boolean;
}

export interface IsolationContext {
  /** Every spelling of the user's real profile folder. The first one is the account's own. */
  readonly homes: readonly string[];
  /** Real state folders that live somewhere else, such as a custom OPENCODEX_HOME. */
  readonly stateRoots: readonly string[];
  readonly tempDir: string;
  /** What a folder holds. This opens the folder and none of its entries. Null when there is no such folder. */
  readonly list: (folder: string) => readonly FolderEntry[] | null;
  /** Where a link leads, read from the link itself. */
  readonly readLink: (path: string) => string;
}

const HOME_STATE_FOLDERS = [".opencodex", ".codex", ".claude", ".grok"];

function listFolder(folder: string): FolderEntry[] | null {
  try {
    return readdirSync(folder, { withFileTypes: true }).map(entry => ({ name: entry.name, link: entry.isSymbolicLink() }));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new CaptureRefusal("a folder on the way to a chosen path cannot be listed, so it cannot be checked");
  }
}

/**
 * The profile folder Windows records for this account, asked for by the process token.
 *
 * Bun's homedir() and userInfo() both answer with USERPROFILE, so in a shell that rewrote it they would hide the
 * real home from this guard. Without an answer from Windows the capture refuses to run.
 */
export function accountProfile(): string {
  if (process.platform !== "win32") return homedir();
  const TOKEN_QUERY = 0x0008;
  const MAX_PATH_UNITS = 32_768;
  const system = resolveTrustedWindowsSystemDirectory();
  const kernel = dlopen(win32.join(system, "kernel32.dll"), {
    GetCurrentProcess: { args: [], returns: "ptr" }, CloseHandle: { args: ["ptr"], returns: "i32" },
  });
  const security = dlopen(win32.join(system, "advapi32.dll"), { OpenProcessToken: { args: ["ptr", "u32", "ptr"], returns: "i32" } });
  const profiles = dlopen(win32.join(system, "userenv.dll"), { GetUserProfileDirectoryW: { args: ["ptr", "ptr", "ptr"], returns: "i32" } });
  const handle = Buffer.alloc(8);
  const refusal = "Windows did not name this account's profile folder, so the real home cannot be protected";
  if (security.symbols.OpenProcessToken(kernel.symbols.GetCurrentProcess(), TOKEN_QUERY, ptr(handle)) === 0) {
    throw new CaptureRefusal(refusal);
  }
  const token = read.ptr(ptr(handle), 0) as Pointer;
  try {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(MAX_PATH_UNITS);
    const text = Buffer.alloc(MAX_PATH_UNITS * 2);
    const found = profiles.symbols.GetUserProfileDirectoryW(token, ptr(text), ptr(size)) !== 0;
    const path = found ? text.toString("utf16le").split("\0")[0] ?? "" : "";
    if (!/^[A-Za-z]:\\./.test(path)) throw new CaptureRefusal(refusal);
    return path;
  } finally {
    kernel.symbols.CloseHandle(token);
  }
}

export function machineIsolationContext(env: NodeJS.ProcessEnv = process.env): IsolationContext {
  const homes = [accountProfile(), homedir(), env.USERPROFILE, env.HOME, env.OCX_REAL_HOME];
  const stateRoots = [
    env.OPENCODEX_HOME, env.CODEX_HOME, env.CLAUDE_CONFIG_DIR, env.OCX_REAL_CLAUDE_CONFIG_DIR, env.GROK_HOME,
  ];
  return {
    homes: absoluteFolders(homes), stateRoots: absoluteFolders(stateRoots), tempDir: tmpdir(),
    list: listFolder, readLink: path => readlinkSync(path),
  };
}

/** Each folder as an absolute path, read the way OpenCodex reads it: ~ is the home, a relative path starts here. */
function absoluteFolders(paths: readonly (string | undefined)[]): string[] {
  const named = paths.map(path => path?.trim() ?? "").filter(path => path !== "");
  return [...new Set(named.map(path =>
    win32.resolve(withoutDevicePrefix(/^~(?:[\\/]|$)/.test(path) ? homedir() + path.slice(1) : path))))];
}

function withoutDevicePrefix(path: string): string {
  return path.replace(/^\\\\[?.]\\UNC\\/i, "\\\\").replace(/^\\\\[?.]\\(?=[A-Za-z]:)/, "").replace(/^\\\?\?\\(?=[A-Za-z]:)/, "");
}

/** Whether child is parent or sits below it. win32.relative compares names without case, as Windows does. */
function isWithin(parent: string, child: string): boolean {
  const rel = win32.relative(parent, child);
  return rel === "" || (!win32.isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\"));
}

function samePath(a: string, b: string): boolean {
  return win32.relative(a, b) === "";
}

function namesBelowDrive(path: string): string[] {
  return win32.resolve(path).slice(3).split("\\").filter(Boolean);
}

/**
 * Only the account's own drive is accepted. Any other letter can stand for a folder or a network share, and
 * finding out which would mean opening it.
 */
function assertPlainWindowsPath(label: string, path: string, context: IsolationContext): void {
  if (!/^[A-Za-z]:[\\/]/.test(path)) {
    throw new CaptureRefusal(label + " must be an absolute path on a drive letter");
  }
  // Windows drops a trailing dot or space from a name, so such a spelling can name a protected folder.
  const names = path.slice(3).split(/[\\/]+/).filter(name => name !== "" && name !== "." && name !== "..");
  if (names.some(name => /[. ]$/.test(name) || name.includes(":"))) {
    throw new CaptureRefusal(label + " contains a name that Windows would rewrite");
  }
  if (path[0]?.toLowerCase() !== context.homes[0]?.[0]?.toLowerCase()) {
    throw new CaptureRefusal(label + " must be on the same drive as the user profile");
  }
}

function assertNotInRealState(label: string, path: string, context: IsolationContext): void {
  for (const home of context.homes) for (const folder of HOME_STATE_FOLDERS) {
    if (isWithin(win32.join(home, folder), path)) {
      throw new CaptureRefusal(label + " is inside a real user home (" + folder + ")");
    }
  }
  if (context.stateRoots.some(root => isWithin(root, path))) {
    throw new CaptureRefusal(label + " overlaps a state folder this environment already uses");
  }
}

/** Refuse a path that is a real home, contains one, or sits in the state one holds. */
function assertOutsideRealState(label: string, path: string, context: IsolationContext, mayContainState: boolean): void {
  if (context.homes.some(home => isWithin(path, home))) {
    throw new CaptureRefusal(label + " is a real user home or contains one");
  }
  assertNotInRealState(label, path, context);
  if (!mayContainState && context.stateRoots.some(root => isWithin(path, root))) {
    throw new CaptureRefusal(label + " overlaps a state folder this environment already uses");
  }
}

function findEntry(label: string, entries: readonly FolderEntry[] | null, name: string): FolderEntry | undefined {
  const entry = entries?.find(candidate => candidate.name.toLowerCase() === name.toLowerCase());
  // Windows also answers to a short name such as OPENCO~1, which a listing does not show.
  if (!entry && entries && /~\d/.test(name)) {
    throw new CaptureRefusal(label + " uses a short 8.3 name; write the full name");
  }
  return entry;
}

/**
 * Refuse to run when a real state folder is reached through a link or lies on another drive. It would then also
 * exist under a path that looks unrelated, and only opening it could tell which.
 */
function assertRealStateHasNoAlias(context: IsolationContext): void {
  const isState = (path: string): boolean => {
    try {
      assertNotInRealState("", path, context);
      return false;
    } catch {
      return true;
    }
  };
  for (const folder of [...context.homes, ...context.stateRoots]) {
    assertPlainWindowsPath("a real user home or its state", folder, context);
    let current = win32.parse(folder).root;
    let found = true;
    for (const name of namesBelowDrive(folder)) {
      // Everything below a state folder is protected by that folder already.
      const entry = isState(current) ? undefined : findEntry("a real user home or its state", context.list(current), name);
      if (entry?.link) throw new CaptureRefusal("a real user home or its state is reached through a link");
      if (!entry) {
        found = false;
        break;
      }
      current = win32.join(current, entry.name);
    }
    if (!found || isState(current)) continue;
    const linked = context.list(current)?.find(entry => entry.link && HOME_STATE_FOLDERS.includes(entry.name.toLowerCase()));
    if (linked) throw new CaptureRefusal("a real user home keeps " + linked.name + " behind a link");
  }
}

/** Follow links one folder at a time, and stop with a refusal before entering a protected folder. */
function followLinks(label: string, path: string, context: IsolationContext): string {
  const root = win32.parse(win32.resolve(path)).root;
  let current = root;
  let names = namesBelowDrive(path);
  for (let hops = 0; names.length > 0;) {
    const [name = "", ...rest] = names;
    const next = win32.join(current, name);
    assertNotInRealState(label, next, context);
    const entry = findEntry(label, context.list(current), name);
    if (!entry) return win32.join(current, ...names);
    if (!entry.link) {
      current = win32.join(current, entry.name);
      names = rest;
      continue;
    }
    hops += 1;
    if (hops > 32) throw new CaptureRefusal(label + " goes through too many links");
    const target = win32.resolve(current, withoutDevicePrefix(context.readLink(next)));
    assertPlainWindowsPath(label, target, context);
    current = root;
    names = [...namesBelowDrive(target), ...rest];
  }
  return current;
}

/**
 * Judge a path as written, then where its links lead. No step opens a real state folder: naming one is refused
 * before any filesystem call, and a link is read and judged before it is followed.
 */
function resolveOutsideRealState(label: string, path: string, context: IsolationContext, mayContainState = false): string {
  assertPlainWindowsPath(label, path, context);
  assertOutsideRealState(label, path, context, mayContainState);
  assertRealStateHasNoAlias(context);
  const resolved = followLinks(label, path, context);
  assertOutsideRealState(label, resolved, context, mayContainState);
  return resolved;
}

/** A program the capture starts, resolved. One kept among a real home's state is refused. */
export function assertToolOutsideRealState(label: string, path: string, context: IsolationContext): string {
  return resolveOutsideRealState(label, path, context);
}

/** The resolved work folder, or a refusal. It must be a new, direct child of the OS temp folder. */
export function assertIsolatedWorkDir(target: string | undefined, context: IsolationContext): string {
  if (!target?.trim()) {
    throw new CaptureRefusal("--work-dir is required: name a new folder in the OS temp folder");
  }
  const resolved = resolveOutsideRealState("--work-dir", target, context);
  const tempDir = resolveOutsideRealState("the OS temp folder", context.tempDir, context, true);
  if (!samePath(win32.dirname(resolved), tempDir)) {
    throw new CaptureRefusal("--work-dir must be directly inside the OS temp folder");
  }
  if (!win32.basename(resolved).toLowerCase().startsWith(WORK_DIR_PREFIX)) {
    throw new CaptureRefusal("--work-dir must have a name that starts with " + WORK_DIR_PREFIX);
  }
  return resolved;
}

/** The resolved output folder, or a refusal. Only the fixture tree or the OS temp folder can hold it. */
export function assertIsolatedOutDir(target: string, fixturesRoot: string, context: IsolationContext): string {
  const resolved = resolveOutsideRealState("--out", target, context);
  const holds = (root: string): boolean => {
    try {
      const folder = resolveOutsideRealState("an output root", root, context, true);
      return isWithin(folder, resolved) && !samePath(folder, resolved);
    } catch (error) {
      // A checkout that cannot be checked is no place to write, and the temp folder may still be one.
      if (error instanceof CaptureRefusal) return false;
      throw error;
    }
  };
  if (![fixturesRoot, context.tempDir].some(holds)) {
    throw new CaptureRefusal("--out must be inside tests/fixtures/homes or the OS temp folder");
  }
  return resolved;
}

/** Create a folder that must not exist yet. The guard has already resolved every link above it. */
function createOwnedFolder(label: string, path: string): void {
  mkdirSync(path);
  if (lstatSync(path).isSymbolicLink()) throw new CaptureRefusal(label + " changed while it was being created");
}

/** The work folder is deleted at the end, and must not exist before this run creates it. */
export function assertSeparateFolders(workDir: string, outDir: string): void {
  if (isWithin(workDir, outDir) || isWithin(outDir, workDir)) {
    throw new CaptureRefusal("--out and --work-dir must not contain each other");
  }
}

// ── Manifest ─────────────────────────────────────────────────────────────────

/** The name the published package gives a home's registry entry: a digest of the home's path. */
function registryEntryPath(home: string): string {
  return REGISTRY_FOLDER + createHash("sha256").update(win32.resolve(home)).digest("hex").slice(0, 24) + ".json";
}

/**
 * What the published server leaves in a home during this capture. It writes some of these in the background, so
 * the capture waits for all of them. It writes codex-runtime.json only on a machine with the Codex app installed.
 */
const SERVER_FILES = [
  "admin-api-token", "codex-affinity.sqlite", "codex-runtime.json", "config-mutation.sqlite", "config.json",
  "config.json.pre-openai-tiers-v2.bak", "local-credential-publication.sqlite", "local-credentials.json", "ocx.pid",
  "quota-pool-identity.json", "responses-state.json", "runtime-port.json", "serving-runtimes-seen.json",
  "serving-runtimes.json", "spend-ledger-owner.sqlite", "spend-ledger-owner.sqlite-journal", "spend-ledger.jsonl",
  "spend-ledger.salt", "telemetry-state.json", "thought-signature-replay.salt", "usage.jsonl",
];
/** What the published store writers add after the server has ended. */
const WRITER_FILES = [
  "auth.json", "codex-accounts.json", "opencodex-service-launcher.vbs", "opencodex-service-task.xml",
  "opencodex-service.cmd", "service-state.json",
];

/** How a captured home differs from the files this capture must leave. A short capture would otherwise pass as whole. */
export function scenarioProblems(paths: readonly string[]): string[] {
  const expected = [...SERVER_FILES, ...WRITER_FILES, registryEntryPath(PLACEHOLDER_HOME)];
  return [
    ...expected.filter(path => !paths.includes(path)).map(path => "the capture lacks " + path),
    ...paths.filter(path => !expected.includes(path)).map(path => "the capture has an unexpected " + path),
  ];
}

export interface FixtureFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly lineEndings: "crlf" | "lf" | "mixed" | "none" | "binary";
  readonly encoding: "utf-8" | "utf-16le" | "binary";
}

export interface FixtureManifest {
  readonly schema: "ocx.fixture-home/1";
  readonly package: { readonly name: string; readonly version: string; readonly integrity: string };
  readonly platform: string;
  readonly capture: {
    readonly capturedAt: string;
    readonly script: string;
    readonly osRelease: string;
    readonly arch: string;
    readonly node: string;
    readonly bun: string;
    /** Every package npm installed, as name@version. */
    readonly dependencies: readonly string[];
    /** What each step ran, in order. */
    readonly steps: readonly string[];
    /** What was changed after the package wrote the files. */
    readonly edits: readonly string[];
    /** What the package wrote that the fixture leaves out, and why. */
    readonly omitted: readonly string[];
  };
  readonly files: readonly FixtureFile[];
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isUtf16(bytes: Uint8Array): boolean {
  return bytes[0] === 0xff && bytes[1] === 0xfe;
}

/** The text of a fixture file, or null for a database, a salt or any other bytes that are not text. */
export function decodeFixtureText(bytes: Uint8Array): string | null {
  if (isUtf16(bytes)) return new TextDecoder("utf-16le", { ignoreBOM: true }).decode(bytes);
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function describeFile(path: string, bytes: Uint8Array): FixtureFile {
  const text = decodeFixtureText(bytes);
  const base = { path, bytes: bytes.length, sha256: sha256(bytes) };
  if (text === null) return { ...base, lineEndings: "binary", encoding: "binary" };
  const all = text.split("\n").length - 1;
  const crlf = text.split("\r\n").length - 1;
  const lineEndings = all === 0 ? "none" : crlf === all ? "crlf" : crlf === 0 ? "lf" : "mixed";
  return { ...base, lineEndings, encoding: isUtf16(bytes) ? "utf-16le" : "utf-8" };
}

/** Relative paths of every file below a folder, with forward slashes. A link is an error. */
export function listFixtureFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (entry.isDirectory()) visit(join(folder, entry.name), path + "/");
      else if (entry.isFile()) files.push(path);
      else throw new Error("fixture entry is neither a file nor a folder: " + path);
    }
  };
  visit(root, "");
  return files.sort();
}

function captureMetadataProblems(capture: Partial<FixtureManifest["capture"]> | undefined): string[] {
  const problems: string[] = [];
  if (Number.isNaN(Date.parse(String(capture?.capturedAt)))) problems.push("capture metadata: no valid capturedAt");
  for (const field of ["script", "osRelease", "arch", "node", "bun"] as const) {
    if (typeof capture?.[field] !== "string" || capture[field] === "") problems.push("capture metadata: no " + field);
  }
  for (const field of ["dependencies", "steps", "edits", "omitted"] as const) {
    if (!Array.isArray(capture?.[field]) || capture[field].length === 0) problems.push("capture metadata: no " + field);
  }
  return problems;
}

/** Every way the fixture on disk differs from its manifest. An empty list means it is intact. */
export function verifyFixtureHome(root: string): string[] {
  const manifest = JSON.parse(readFileSync(join(root, MANIFEST_FILE), "utf8")) as FixtureManifest;
  const problems: string[] = [];
  const expect = (label: string, actual: unknown, expected: string): void => {
    if (actual !== expected) problems.push(label + ": expected " + expected + ", found " + String(actual));
  };
  expect("schema", manifest.schema, "ocx.fixture-home/1");
  expect("package name", manifest.package?.name, FIXTURE_PACKAGE);
  expect("package version", manifest.package?.version, FIXTURE_VERSION);
  expect("package integrity", manifest.package?.integrity, FIXTURE_INTEGRITY);
  expect("platform", manifest.platform, FIXTURE_PLATFORM);
  problems.push(...captureMetadataProblems(manifest.capture));
  // The manifest cannot hold its own hash, and the attributes file has one fixed text. Nothing else belongs beside them.
  const beside = listFixtureFiles(root).filter(path => !path.startsWith(HOME_FOLDER + "/"));
  for (const path of beside) if (path !== MANIFEST_FILE && path !== ATTRIBUTES_FILE) problems.push("not part of a fixture: " + path);
  if (!beside.includes(ATTRIBUTES_FILE)) problems.push("missing: " + ATTRIBUTES_FILE);
  else if (readFileSync(join(root, ATTRIBUTES_FILE), "utf8") !== ATTRIBUTES_TEXT) problems.push("content changed: " + ATTRIBUTES_FILE);

  const recorded = new Map((manifest.files ?? []).map(file => [file.path, file]));
  if (recorded.size === 0) problems.push("the manifest lists no files");
  else problems.push(...scenarioProblems([...recorded.keys()]));
  const present = listFixtureFiles(join(root, HOME_FOLDER));
  for (const path of present) {
    const file = recorded.get(path);
    if (!file) {
      problems.push("not in the manifest: " + path);
      continue;
    }
    const actual = describeFile(path, readFileSync(join(root, HOME_FOLDER, path)));
    if (actual.sha256 !== file.sha256 || actual.bytes !== file.bytes) problems.push("content changed: " + path);
    else if (actual.lineEndings !== file.lineEndings || actual.encoding !== file.encoding) {
      problems.push("text format recorded wrongly: " + path);
    }
  }
  for (const path of recorded.keys()) if (!present.includes(path)) problems.push("missing: " + path);
  return problems;
}

// ── Secrets and identity ─────────────────────────────────────────────────────

function isMarkedFake(value: string): boolean {
  return value === FAKE_ADMIN_TOKEN || value.startsWith(FAKE_SECRET_PREFIX)
    || value.startsWith(Buffer.from(FAKE_SECRET_PREFIX).toString("hex"));
}

const CREDENTIAL_KEY = /(?:token|secret|password|api[_-]?key|authorization|cookie|bearer|^key|^access|^refresh)$/i;
/** NAME=value or NAME: value in a script. A value read from a file or another variable is not a credential. */
const CREDENTIAL_ASSIGNMENT = /[\w-]*(?:token|secret|password|api[_-]?key|authorization|cookie)["']?\s*[=:]\s*["']?([^\s"'<>%&|]+)/gi;

function credentialProblems(value: unknown, trail: string): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => credentialProblems(item, trail + "[" + index + "]"));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const here = trail === "" ? key : trail + "." + key;
    if (typeof child === "string" && CREDENTIAL_KEY.test(key) && !isMarkedFake(child)) {
      return ["credential without the fixture marker at " + here];
    }
    return credentialProblems(child, here);
  });
}

/** Unmarked credentials in a database: a column named like one, or a name and value row such as ("secret", key). */
function databaseProblems(bytes: Uint8Array): string[] {
  const database = Database.deserialize(bytes, true);
  try {
    const tables = database.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as Array<{ name: string }>;
    return tables.flatMap(({ name: table }) => {
      const rows = database.query('SELECT * FROM "' + table.replaceAll('"', '""') + '"').all() as Array<Record<string, unknown>>;
      return rows.flatMap(row => {
        const named = Object.values(row).some(value => typeof value === "string" && CREDENTIAL_KEY.test(value));
        return Object.entries(row).filter(([column, value]) => {
          const text = value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value;
          if (typeof text !== "string" || CREDENTIAL_KEY.test(text)) return false;
          return (named || CREDENTIAL_KEY.test(column)) && !isMarkedFake(text);
        }).map(([column]) => "credential without the fixture marker at " + table + "." + column);
      });
    });
  } finally {
    database.close();
  }
}

function parsedJsonDocuments(path: string, text: string): unknown[] {
  if (path.endsWith(".jsonl")) return text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as unknown);
  // By content, so a backup such as config.json.<reason>.bak is read too.
  return /^\uFEFF?\s*[{[]/.test(text) ? [JSON.parse(text.replace(/^\uFEFF/, ""))] : [];
}

/**
 * Reasons a fixture file may not be published.
 *
 * The repository scan reads only known text extensions and matches home folders written with forward slashes,
 * so it passes over a ledger, a database, a .cmd file and every C:\ path. This reads all of them.
 */
export function auditFixtureFile(path: string, bytes: Uint8Array): string[] {
  const text = decodeFixtureText(bytes);
  // A database is searched as single-byte text and as UTF-16, the two ways SQLite stores a string.
  const views = text === null ? [Buffer.from(bytes).toString("latin1"), Buffer.from(bytes).toString("utf16le")] : [text];
  const problems = views.flatMap(view => [
    ...scanText("tests/fixtures/homes/" + path, view).map(finding => finding.kind),
    ...[...view.matchAll(/[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/)([^\\/"'\r\n<>|]+)/gi)]
      .filter(match => match[1]?.toLowerCase() !== "example").map(() => "Windows home path"),
    ...[...view.matchAll(/S-1-5-21-\d+-\d+-\d+-\d+/g)]
      .filter(match => match[0] !== PLACEHOLDER_SID).map(() => "Windows account SID"),
  ]);
  if (/token$|\.salt$/i.test(path) && !isMarkedFake(Buffer.from(bytes).toString("latin1").trim())) {
    problems.push("secret file without the fixture marker");
  }
  if (path.endsWith(".sqlite") && bytes.length > 0) problems.push(...databaseProblems(bytes));
  if (text !== null) {
    const documents = parsedJsonDocuments(path, text);
    problems.push(...documents.flatMap(value => credentialProblems(value, "")));
    if (documents.length === 0 && [...text.matchAll(CREDENTIAL_ASSIGNMENT)].some(match => !isMarkedFake(match[1] ?? ""))) {
      problems.push("assigned credential without the fixture marker");
    }
  }
  if (path.startsWith(REGISTRY_FOLDER) && path !== registryEntryPath(PLACEHOLDER_HOME)) {
    problems.push("file name derived from another home path");
  }
  return [...new Set(problems)].map(problem => path + ": " + problem);
}

interface Replacement {
  readonly from: string;
  readonly to: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace a value in each form it takes: as written, inside JSON, inside JSON in JSON, and with slashes. */
export function replaceEverywhere(text: string, replacements: readonly Replacement[]): string {
  let result = text;
  for (const { from, to } of replacements) {
    const forms: Array<(value: string) => string> = [
      value => value.replaceAll("\\", "\\\\\\\\"), value => value.replaceAll("\\", "\\\\"),
      value => value, value => value.replaceAll("\\", "/"),
    ];
    for (const form of forms) result = result.replace(new RegExp(escapeRegExp(form(from)), "gi"), () => form(to));
  }
  return result;
}

function sanitizeBytes(path: string, bytes: Uint8Array, replacements: readonly Replacement[]): Uint8Array {
  const text = decodeFixtureText(bytes);
  if (text === null) return bytes;
  const replaced = replaceEverywhere(text, replacements);
  if (replaced === text) return bytes;
  return Buffer.from(replaced, isUtf16(bytes) ? "utf16le" : "utf8");
}

// ── Capture ──────────────────────────────────────────────────────────────────

interface CapturePaths {
  readonly root: string;
  readonly profile: string;
  readonly opencodexHome: string;
  readonly npmPrefix: string;
  readonly packageDir: string;
  readonly temp: string;
}

function capturePaths(root: string): CapturePaths {
  const profile = join(root, "profile");
  const npmPrefix = join(profile, "AppData", "Roaming", "npm");
  return {
    root, profile, npmPrefix,
    opencodexHome: join(profile, ".opencodex"),
    packageDir: join(npmPrefix, "node_modules", "@bitkyc08", "opencodex"),
    temp: join(profile, "AppData", "Local", "Temp"),
  };
}

const SYSTEM_VARIABLES = [
  "SystemRoot", "windir", "SystemDrive", "ComSpec", "PATHEXT", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
];

/** The whole environment a captured process gets. Nothing else is inherited, so no real home or key leaks in. */
export function captureEnvironment(root: string, nodeDir: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const paths = capturePaths(root);
  const systemRoot = source.SystemRoot ?? source.SYSTEMROOT ?? "C:\\Windows";
  const env: Record<string, string> = {};
  for (const name of SYSTEM_VARIABLES) {
    const value = source[name];
    if (value) env[name] = value;
  }
  return {
    ...env,
    PATH: [join(systemRoot, "System32"), systemRoot, join(systemRoot, "System32", "WindowsPowerShell", "v1.0"), nodeDir, paths.npmPrefix].join(";"),
    HOMEDRIVE: win32.parse(paths.profile).root.replace("\\", ""),
    HOMEPATH: paths.profile.slice(2),
    USERPROFILE: paths.profile,
    HOME: paths.profile,
    APPDATA: join(paths.profile, "AppData", "Roaming"),
    LOCALAPPDATA: join(paths.profile, "AppData", "Local"),
    TEMP: paths.temp,
    TMP: paths.temp,
    OPENCODEX_HOME: paths.opencodexHome,
    CODEX_HOME: join(paths.profile, ".codex"),
    CLAUDE_CONFIG_DIR: join(paths.profile, ".claude"),
    GROK_HOME: join(paths.profile, ".grok"),
    OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR: join(paths.profile, "claude-desktop"),
    OCX_OWNER_REGISTRY_DIR: join(paths.opencodexHome, "ocx-homes"),
    // No captured process is told where the real home is. The package's own test guard would open that folder to
    // resolve it, and it stays off so the package behaves as it does for a user.
    OCX_TEST_HOME_GUARD: "0",
    OCX_NO_DESKTOP_HANDOFF: "1",
    OCX_DISABLE_UPDATE_CHECK: "1",
    OCX_TELEMETRY: "0",
  };
}

/** Only the package download may reach the network. Every later request to another machine meets a closed port. */
const OFFLINE = {
  HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
};

/**
 * Refuse to go on when a work folder no longer is where it was created.
 *
 * This stops a folder that was replaced by a link while the capture ran. It is not a barrier against a hostile
 * program under the same account, which could write the real home without any help from this script.
 */
export function assertWorkFoldersInPlace(root: string): void {
  const { opencodexHome, temp, npmPrefix } = capturePaths(root);
  for (const folder of [opencodexHome, temp, npmPrefix]) {
    // From the work folder down, so a link is seen before anything behind it is looked up.
    for (let current = root, rest = relative(root, folder).split(sep); ; current = join(current, rest.shift() ?? "")) {
      if (lstatSync(current).isSymbolicLink()) {
        throw new CaptureRefusal("a work folder was replaced by a link while the capture ran");
      }
      if (rest.length === 0) break;
    }
  }
}

async function run(label: string, command: readonly string[], options: { cwd: string; env: Record<string, string> }): Promise<string> {
  // Every command runs in the work folder, so this covers each one before it can write.
  assertWorkFoldersInPlace(options.cwd);
  const child = Bun.spawn([...command], {
    ...options, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: 300_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (code !== 0) throw new Error(label + " exited with " + code + "\n" + stdout + stderr);
  return stdout;
}

async function waitFor<T>(label: string, read: () => T | null | Promise<T | null>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + label);
    await Bun.sleep(200);
  }
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

/** Every package below a node_modules folder, as name@version. */
function installedPackages(modules: string): string[] {
  if (!existsSync(modules)) return [];
  return readdirSync(modules, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith(".")).flatMap(entry => {
    const folder = join(modules, entry.name);
    if (entry.name.startsWith("@")) return installedPackages(folder);
    const { name, version } = readJson(join(folder, "package.json"));
    return [String(name) + "@" + String(version), ...installedPackages(join(folder, "node_modules"))];
  });
}

async function installPublishedPackage(paths: CapturePaths, env: Record<string, string>, node: string): Promise<string[]> {
  const npmCli = join(resolve(node, ".."), "node_modules", "npm", "bin", "npm-cli.js");
  if (!existsSync(npmCli)) throw new Error("npm was not found beside node.exe");
  const npmEnv = {
    ...env, npm_config_cache: join(paths.root, "npm-cache"), npm_config_userconfig: join(paths.root, "npmrc"),
    npm_config_globalconfig: join(paths.root, "npmrc-global"), npm_config_registry: "https://registry.npmjs.org/",
  };
  const spec = FIXTURE_PACKAGE + "@" + FIXTURE_VERSION;
  // The tarball is checked before anything in it runs, and no package's install script ever runs.
  const packed = JSON.parse(await run("npm pack", [
    node, npmCli, "pack", spec, "--json", "--ignore-scripts", "--pack-destination", paths.root,
  ], { cwd: paths.root, env: npmEnv })) as Array<{ filename: string }>;
  const tarball = join(paths.root, packed[0]?.filename ?? "");
  const integrity = "sha512-" + createHash("sha512").update(readFileSync(tarball)).digest("base64");
  if (integrity !== FIXTURE_INTEGRITY) throw new Error(spec + " does not match its pinned integrity value");
  await run("npm install", [
    node, npmCli, "install", "--global", "--prefix", paths.npmPrefix, "--ignore-scripts", "--no-audit", "--no-fund", tarball,
  ], { cwd: paths.root, env: { ...npmEnv, npm_config_before: DEPENDENCIES_BEFORE } });
  const installed = readJson(join(paths.packageDir, "package.json"));
  if (installed.name !== FIXTURE_PACKAGE || installed.version !== FIXTURE_VERSION) {
    throw new Error("the installed package is not " + spec);
  }
  return [...new Set(installedPackages(join(paths.packageDir, "node_modules")))].sort();
}

/** The runtime npm installed for the package. Its install script would only have copied this file. */
function publishedBun(paths: CapturePaths): string {
  for (const modules of [join(paths.packageDir, "node_modules"), join(paths.npmPrefix, "node_modules")]) {
    for (const name of ["bun-windows-x64", "bun-windows-x64-baseline", "bun-windows-aarch64"]) {
      const path = join(modules, "@oven", name, "bin", "bun.exe");
      if (existsSync(path)) return path;
    }
  }
  throw new Error("the published package brought no Windows Bun runtime");
}

/** A provider on loopback that answers with fixed text and fixed token counts. */
function startFakeProvider(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async request => {
      if (!request.url.endsWith("/chat/completions")) {
        return Response.json({ object: "list", data: [{ id: "fixture-model", object: "model", owned_by: "fixture" }] });
      }
      const body = await request.json() as { stream?: boolean };
      const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 20 } };
      const base = { id: "chatcmpl-fixture", created: 1_700_000_000, model: "fixture-model" };
      if (!body.stream) {
        return Response.json({
          ...base, object: "chat.completion", usage,
          choices: [{ index: 0, message: { role: "assistant", content: "fixture reply" }, finish_reason: "stop" }],
        });
      }
      const chunk = { ...base, object: "chat.completion.chunk" };
      const events = [
        { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "fixture reply" }, finish_reason: null }] },
        { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { ...chunk, choices: [], usage },
      ];
      return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
}

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  if (port === undefined) throw new Error("no free loopback port");
  return port;
}

/**
 * Runs inside the published package's own Bun and calls the published store writers.
 *
 * Logins need a browser and a service install registers a scheduled task on this machine, so neither command
 * can run here. These are the functions both commands use to write their files.
 */
function publishedWriterScript(paths: CapturePaths): string {
  const from = (file: string): string => JSON.stringify(Bun.pathToFileURL(join(paths.packageDir, "src", file)).href);
  const fake = (name: string): string => JSON.stringify(FAKE_SECRET_PREFIX + name);
  return [
    "import { loadConfig, saveConfig } from " + from("config.ts") + ";",
    "import { saveCredential } from " + from("oauth/store.ts") + ";",
    "import { markCodexAccountValidated, saveCodexAccountCredential } from " + from("codex/account-store.ts") + ";",
    "import { preferredWindowsLauncherPath, writeServiceInstallState } from " + from("service/state.ts") + ";",
    "import { writeWindowsSchedulerAssets } from " + from("service/windows-ops.ts") + ";",
    "const expires = Date.UTC(2099, 0, 1);",
    "for (const provider of ['anthropic', 'xai']) for (const n of [1, 2]) await saveCredential(provider, {",
    "  access: " + fake("") + " + provider + '_access_' + n, refresh: " + fake("") + " + provider + '_refresh_' + n,",
    "  expires, email: provider + n + '@example.test', accountId: 'fixture-' + provider + '-' + n, source: 'oauth',",
    "});",
    "const codexAccounts = [1, 2].map(n => ({",
    "  id: 'fixture-codex-' + n, email: 'codex' + n + '@example.test', alias: 'Fixture ' + n, plan: 'plus',",
    "  chatgptAccountId: 'fixture-chatgpt-' + n, isMain: false,",
    "}));",
    "for (const account of codexAccounts) {",
    "  const n = account.id.slice(-1);",
    "  saveCodexAccountCredential(account.id, {",
    "    accessToken: " + fake("codex_access_") + " + n, refreshToken: " + fake("codex_refresh_") + " + n,",
    "    expiresAt: expires, chatgptAccountId: account.chatgptAccountId,",
    "  });",
    "  markCodexAccountValidated(account.id);",
    "}",
    "saveConfig({ ...loadConfig(), codexAccounts, activeCodexAccountId: codexAccounts[0].id });",
    "writeWindowsSchedulerAssets();",
    "writeServiceInstallState('scheduler', preferredWindowsLauncherPath());",
  ].join("\n");
}

/** The conversation the captured pins belong to. A test derives the same keys from these names. */
export const FIXTURE_CONVERSATION = { family: "fixture-family", thread: "fixture-thread" } as const;

/** Pins survive an upgrade only after a clean close, which a server ended by force never makes. */
function publishedPinScript(paths: CapturePaths): string {
  const from = (file: string): string => JSON.stringify(Bun.pathToFileURL(join(paths.packageDir, "src", file)).href);
  return [
    "import { readCodexAccountRecord } from " + from("codex/account-store.ts") + ";",
    "import { codexConversationKeyFor } from " + from("codex/lineage.ts") + ";",
    "import { bindThreadAffinity, rememberConversationStateIssuer } from " + from("codex/routing/thread-affinity.ts") + ";",
    "import { acquireSpendLedgerOwner } from " + from("lib/spend-ledger-owner.ts") + ";",
    "const lease = acquireSpendLedgerOwner();",
    "const now = Date.now();",
    "const key = codexConversationKeyFor(" + JSON.stringify(FIXTURE_CONVERSATION.family) + ", " + JSON.stringify(FIXTURE_CONVERSATION.thread) + ");",
    "bindThreadAffinity(key, 'fixture-codex-1', now);",
    "const issuer = readCodexAccountRecord('fixture-codex-2');",
    "rememberConversationStateIssuer(key, 'fixture-codex-2', now, {",
    "  generation: issuer.generation, chatgptAccountId: issuer.credential.chatgptAccountId,",
    "});",
    "lease.release();",
  ].join("\n");
}

/**
 * Leave the ledger lock as a killed server does: a published process takes it and is ended from outside.
 * The process loads no affinity code, so the pins stay cleanly closed.
 */
async function leaveHeldLedgerLock(paths: CapturePaths, env: Record<string, string>, bun: string): Promise<void> {
  assertWorkFoldersInPlace(paths.root);
  const owner = JSON.stringify(Bun.pathToFileURL(join(paths.packageDir, "src", "lib/spend-ledger-owner.ts")).href);
  const script = join(paths.root, "published-owner.ts");
  const held = join(paths.root, "owner-held");
  writeFileSync(script, [
    "import { writeFileSync } from 'node:fs';",
    "import { acquireSpendLedgerOwner } from " + owner + ";",
    "acquireSpendLedgerOwner();",
    "writeFileSync(" + JSON.stringify(held) + ", '');",
    "setInterval(() => {}, 1000);",
  ].join("\n"));
  const child = Bun.spawn([bun, "--no-env-file", script], {
    cwd: paths.root, env, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true,
  });
  try {
    await waitFor("the ledger lock", () => {
      if (child.exitCode !== null) throw new Error("the published ledger owner exited early");
      return existsSync(held) ? true : null;
    });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  if (!existsSync(join(paths.opencodexHome, "spend-ledger-owner.sqlite-journal"))) {
    throw new Error("the ended ledger owner left no lock journal");
  }
}

async function sendFixtureTraffic(port: number): Promise<number> {
  const model = "fixture-chat/fixture-model";
  const requests: Array<[string, unknown]> = [
    ["/v1/responses", { model, input: "fixture request one", stream: false }],
    ["/v1/responses", { model, input: "fixture request two", stream: true }],
    ["/v1/chat/completions", { model, messages: [{ role: "user", content: "fixture request three" }] }],
  ];
  for (const [path, body] of requests) {
    const response = await fetch("http://127.0.0.1:" + port + path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + FAKE_SECRET_PREFIX + "client_key" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(path + " answered " + response.status + ": " + text.slice(0, 500));
  }
  return requests.length;
}

/** Rewrite a text file with Windows line endings, as Notepad saves it. */
function saveAsWindowsText(path: string): void {
  writeFileSync(path, readFileSync(path, "utf8").replace(/\r?\n/g, "\r\n"));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Run the published server, send requests through it, and end it the way Task Manager does. */
async function runPublishedServer(paths: CapturePaths, env: Record<string, string>, node: string, port: number): Promise<void> {
  assertWorkFoldersInPlace(paths.root);
  const log = join(paths.root, "server.log");
  const child = Bun.spawn([node, join(paths.packageDir, "bin", "ocx.mjs"), "start", "--port", String(port)], {
    cwd: paths.root, env, stdin: "ignore", stdout: Bun.file(log), stderr: Bun.file(log), windowsHide: true,
  });
  let serverPid: number | null = null;
  try {
    const runtime = await waitFor("the published server", async () => {
      if (child.exitCode !== null) throw new Error("the published server exited early\n" + readFileSync(log, "utf8"));
      const path = join(paths.opencodexHome, "runtime-port.json");
      if (!existsSync(path)) return null;
      const ready = await fetch("http://127.0.0.1:" + port + "/readyz").then(response => response.ok, () => false);
      return ready ? readJson(path) : null;
    });
    serverPid = Number(runtime.pid);
    const sent = await sendFixtureTraffic(port);
    const ledger = join(paths.opencodexHome, "usage.jsonl");
    await waitFor("the usage ledger", () =>
      existsSync(ledger) && readFileSync(ledger, "utf8").split("\n").filter(Boolean).length >= sent ? true : null);
    const expected = [...SERVER_FILES, registryEntryPath(paths.opencodexHome)];
    const missing = (): string[] => expected.filter(path => !existsSync(join(paths.opencodexHome, path)));
    await waitFor("every file the published server writes", () => missing().length === 0 ? true : null).catch(error => {
      throw new Error(String(error) + "; missing: " + missing().join(", "));
    });
    // A store that exists may still get its last write, on a short timer after a request ends.
    await Bun.sleep(5_000);
  } finally {
    // 'ocx stop' also acts on this machine's scheduled task, so only this process tree is ended.
    const taskkill = join(env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    Bun.spawnSync([taskkill, "/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdout: "ignore", stderr: "ignore" });
    await child.exited;
  }
  const pid = serverPid;
  await waitFor("the published server to exit", () => pid !== null && !isAlive(pid) ? true : null);
}

function machineReplacements(paths: CapturePaths, nodeDir: string): Replacement[] {
  const adminToken = join(paths.opencodexHome, "admin-api-token");
  const runtime = join(paths.opencodexHome, "runtime-port.json");
  const quotaIdentity = join(paths.opencodexHome, "quota-pool-identity.json");
  const taskXml = join(paths.opencodexHome, "opencodex-service-task.xml");
  const replacements: Replacement[] = [
    { from: paths.profile, to: PLACEHOLDER_PROFILE }, { from: nodeDir, to: PLACEHOLDER_NODE_DIR },
  ];
  const replaceSecret = (label: string, from: string | undefined, to: string): void => {
    // Its reader checks the shape, so a value of another length would make the package's own file unreadable.
    if (from?.length !== to.length) throw new Error("the published package wrote no " + label + " in the expected shape");
    replacements.push({ from, to });
  };
  replaceSecret("admin token", readFileSync(adminToken, "utf8").trim(), FAKE_ADMIN_TOKEN);
  const record = readJson(runtime) as { attestationSecret?: string; ownerScope?: { host?: string } };
  replaceSecret("attestation secret", record.attestationSecret, FAKE_ATTESTATION_SECRET);
  replaceSecret("host digest", record.ownerScope?.host, FAKE_HOST_DIGEST);
  replaceSecret("quota identity secret", (readJson(quotaIdentity) as { secret?: string }).secret, FAKE_HEX_SECRET);
  const sids = new Set((decodeFixtureText(readFileSync(taskXml)) ?? "").match(/S-1-5-21-\d+-\d+-\d+-\d+/g));
  for (const sid of sids) replacements.push({ from: sid, to: PLACEHOLDER_SID });
  return replacements;
}

/** The affinity store keeps its key in a table, where the text replacements do not reach. */
function replaceAffinityKey(path: string): void {
  const database = new Database(path, { readonly: true });
  let key: Uint8Array | undefined;
  try {
    key = (database.query("SELECT value FROM meta WHERE name = 'secret'").get() as { value?: Uint8Array } | null)?.value;
  } finally {
    database.close();
  }
  const bytes = readFileSync(path);
  const offset = key ? bytes.indexOf(key) : -1;
  if (!key || key.length !== FAKE_AFFINITY_KEY.length || offset < 0 || bytes.indexOf(key, offset + 1) >= 0) {
    throw new Error("the affinity key is not stored once in the expected shape");
  }
  bytes.write(FAKE_AFFINITY_KEY, offset, "latin1");
  writeFileSync(path, bytes);
}

/** What identifies this machine and account, and must not survive in the fixture. */
export interface MachineIdentity {
  readonly profiles: readonly string[];
  readonly names: readonly string[];
}

export function machineIdentity(profiles: readonly string[], names: readonly string[]): MachineIdentity {
  const all = [...new Set([...names, ...profiles.map(profile => win32.basename(profile))])];
  // One or two letters also occur by chance in hashes and binary data, so a leak could not be told apart.
  if (all.some(name => name.length < 3)) {
    throw new CaptureRefusal("the account or machine name is too short to be recognised in the captured files");
  }
  return { profiles, names: all };
}

export function assertNoMachineIdentity(path: string, bytes: Uint8Array, identity: MachineIdentity): void {
  const buffer = Buffer.from(bytes);
  const single = buffer.toString("latin1");
  // Without its zero bytes, UTF-16 text reads as plain text wherever it starts in a database.
  const views = [single, buffer.toString("utf8"), buffer.toString("utf16le"), single.replaceAll("\0", "")];
  const patterns = [
    ...identity.names.map(escapeRegExp),
    // Any run of separators, so a path escaped for JSON or written with slashes is the same path.
    ...identity.profiles.map(profile => profile.split(/[\\/]+/).filter(Boolean).map(escapeRegExp).join("[\\\\/]+")),
  ].map(pattern => new RegExp("(?<![A-Za-z0-9_])" + pattern + "(?![A-Za-z0-9_])", "i"));
  if (patterns.some(pattern => views.some(view => pattern.test(view)))) {
    throw new Error(path + " still names this machine or account");
  }
}

/** The server creates a certificate authority here. A working private key must not be published. */
const OMITTED_FOLDER = "claude-intercept/";

async function capture(workDir: string, outDir: string, node: string, identity: MachineIdentity): Promise<FixtureManifest> {
  const paths = capturePaths(workDir);
  for (const folder of [paths.opencodexHome, paths.temp, paths.npmPrefix]) mkdirSync(folder, { recursive: true });
  const env = captureEnvironment(workDir, resolve(node, ".."));
  const steps: string[] = [];

  const dependencies = await installPublishedPackage(paths, env, node);
  steps.push("npm install --ignore-scripts --before " + DEPENDENCIES_BEFORE + " " + FIXTURE_PACKAGE + "@" + FIXTURE_VERSION);
  const bun = publishedBun(paths);
  const offlineEnv = { ...env, ...OFFLINE, OPENCODEX_BUN_PATH: bun };
  const ocx = (...args: string[]): Promise<string> => {
    steps.push("ocx " + args.join(" ").replaceAll(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>"));
    return run("ocx " + args[0], [node, join(paths.packageDir, "bin", "ocx.mjs"), ...args], { cwd: workDir, env: offlineEnv });
  };

  const provider = startFakeProvider();
  const port = freePort();
  const config = join(paths.opencodexHome, "config.json");
  try {
    assertWorkFoldersInPlace(workDir);
    // Client integrations stay off, so the server has no Codex, Grok or Claude file to write.
    writeFileSync(config, JSON.stringify({
      port, hostname: "127.0.0.1", defaultProvider: "fixture-local",
      providers: { "fixture-local": { adapter: "openai-chat", baseUrl: "http://127.0.0.1:" + provider.port + "/v1", allowPrivateNetwork: true } },
      clientIntegrations: { codex: false, grok: false, "claude-desktop": false },
      apiKeys: [{ id: "fixture-client", name: "Fixture client", key: FAKE_SECRET_PREFIX + "client_key", createdAt: "2026-01-01T00:00:00.000Z" }],
    }, null, 2));
    saveAsWindowsText(config);
    // The package keeps a salt that is already there, so what it derives from one matches the marked value.
    writeFileSync(join(paths.opencodexHome, "spend-ledger.salt"), FAKE_LEDGER_SALT + "\n");
    writeFileSync(join(paths.opencodexHome, "thought-signature-replay.salt"), FAKE_REPLAY_SALT);
    steps.push("written before the first command: config.json with one provider, one API key and integrations off; both .salt files");
    await ocx("provider", "add", "fixture-chat", "--adapter", "openai-chat", "--base-url", "http://127.0.0.1:" + provider.port + "/v1",
      "--api-key", FAKE_SECRET_PREFIX + "provider_key", "--default-model", "fixture-model", "--allow-private-network", "--set-default");
    await ocx("provider", "add", "deepseek", "--api-key", FAKE_SECRET_PREFIX + "deepseek_key");
    steps.push("ocx start --port <port>, three requests, process tree ended");
    await runPublishedServer(paths, offlineEnv, node, port);
  } finally {
    provider.stop(true);
  }

  assertWorkFoldersInPlace(workDir);
  // The store derives each pin's row key from this key, so it is replaced before a pin is written.
  replaceAffinityKey(join(paths.opencodexHome, "codex-affinity.sqlite"));
  const published = async (name: string, script: string): Promise<void> => {
    const file = join(workDir, name + ".ts");
    writeFileSync(file, script);
    await run(name, [bun, "--no-env-file", file], { cwd: workDir, env: offlineEnv });
  };
  await published("published-writers", publishedWriterScript(paths));
  steps.push("published store writers: OAuth logins, Codex accounts, scheduler files, service state");
  await published("published-pins", publishedPinScript(paths));
  steps.push("published affinity store: one thread pin and one state issuer, then a clean close");
  await leaveHeldLedgerLock(paths, offlineEnv, bun);
  steps.push("published ledger owner: lock taken, then the process ended by force");
  assertWorkFoldersInPlace(workDir);
  saveAsWindowsText(config);

  const replacements = machineReplacements(paths, resolve(node, ".."));
  const files = listFixtureFiles(paths.opencodexHome).filter(path => !path.startsWith(OMITTED_FOLDER)).map(path => {
    const bytes = sanitizeBytes(path, readFileSync(join(paths.opencodexHome, path)), replacements);
    assertNoMachineIdentity(path, bytes, identity);
    return { path: path === registryEntryPath(paths.opencodexHome) ? registryEntryPath(PLACEHOLDER_HOME) : path, bytes };
  });
  const problems = files.flatMap(file => auditFixtureFile(file.path, file.bytes));
  problems.push(...scenarioProblems(files.map(file => file.path)));
  if (problems.length > 0) throw new Error("the captured home cannot be published:\n" + problems.join("\n"));

  const manifest: FixtureManifest = {
    schema: "ocx.fixture-home/1",
    package: { name: FIXTURE_PACKAGE, version: FIXTURE_VERSION, integrity: FIXTURE_INTEGRITY },
    platform: process.platform,
    capture: {
      capturedAt: new Date().toISOString(),
      script: "scripts/capture-fixture-home-win.ts",
      osRelease: release(),
      arch: process.arch,
      node: (await run("node --version", [node, "--version"], { cwd: workDir, env })).trim(),
      bun: (await run("bun --version", [bun, "--version"], { cwd: workDir, env })).trim(),
      dependencies,
      steps,
      edits: [
        "config.json saved with CRLF line endings, as Notepad writes it",
        "the captured profile folder replaced with " + PLACEHOLDER_PROFILE,
        "the folder of node.exe replaced with " + PLACEHOLDER_NODE_DIR,
        "the file in " + REGISTRY_FOLDER + " renamed to the digest of the replaced path, as the package names it",
        "the generated admin token, attestation secret, quota identity secret, host digest and account SID replaced with fixture values",
        "the generated key in codex-affinity.sqlite replaced with a fixture value of the same length, before the package wrote the pins",
      ],
      omitted: [OMITTED_FOLDER + " holds a generated certificate authority with its private key"],
    },
    files: files.map(file => describeFile(file.path, file.bytes)),
  };
  createOwnedFolder("--out", outDir);
  for (const file of files) {
    const target = join(outDir, HOME_FOLDER, file.path);
    mkdirSync(resolve(target, ".."), { recursive: true });
    writeFileSync(target, file.bytes, { flag: "wx" });
  }
  writeFileSync(join(outDir, ATTRIBUTES_FILE), ATTRIBUTES_TEXT, { flag: "wx" });
  writeFileSync(join(outDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  return manifest;
}

// ── Command line ─────────────────────────────────────────────────────────────

const USAGE = "Usage: bun scripts/capture-fixture-home-win.ts --work-dir <new folder in the OS temp folder> [--out <folder>]";

function parseCaptureArgs(args: readonly string[]): { workDir?: string; out?: string } {
  const parsed: { workDir?: string; out?: string } = {};
  for (let index = 0; index < args.length; index += 2) {
    const arg = args[index];
    const value = args[index + 1];
    if ((arg !== "--work-dir" && arg !== "--out") || value === undefined || value.startsWith("--")) {
      throw new CaptureRefusal(USAGE);
    }
    if (arg === "--work-dir") parsed.workDir = value;
    else parsed.out = value;
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = parseCaptureArgs(process.argv.slice(2));
  const context = machineIsolationContext();
  // Both folders are judged before the platform check, so a refusal is the same on every machine.
  const workDir = assertIsolatedWorkDir(args.workDir, context);
  const out = assertIsolatedOutDir(args.out ?? join(FIXTURES_ROOT, "v" + FIXTURE_VERSION + "-win"), FIXTURES_ROOT, context);
  if (process.platform !== FIXTURE_PLATFORM) throw new CaptureRefusal("this capture runs only on Windows");
  assertSeparateFolders(workDir, out);
  for (const [label, path] of [["--work-dir", workDir], ["--out", out]] as const) {
    if (existsSync(path)) throw new CaptureRefusal(label + " already exists; name a folder that does not");
  }
  const found = Bun.which("node");
  if (!found) throw new Error("node.exe is not on PATH");
  const node = assertToolOutsideRealState("node.exe", found, context);
  assertToolOutsideRealState("SystemRoot", process.env.SystemRoot ?? "C:\\Windows", context);
  const identity = machineIdentity(context.homes, [hostname(), userInfo().username]);
  mkdirSync(resolve(out, ".."), { recursive: true });
  // Outside the cleanup below, which must only remove a folder this run created.
  createOwnedFolder("--work-dir", workDir);
  try {
    const manifest = await capture(workDir, out, node, identity);
    const problems = verifyFixtureHome(out);
    if (problems.length > 0) throw new Error("the written fixture does not match its manifest:\n" + problems.join("\n"));
    console.log("Captured " + manifest.files.length + " files from " + FIXTURE_PACKAGE + "@" + FIXTURE_VERSION);
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof CaptureRefusal ? "Refused: " + error.message : error);
    process.exit(error instanceof CaptureRefusal ? 2 : 1);
  }
}
