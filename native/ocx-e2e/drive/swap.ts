import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertSafePort, assertTemporaryHome, createIsolatedHomes, removeTemporaryFolder, type IsolatedHomes } from "./guards";
import { assertCleanTeardown, launchIsolated, stopAfter, within } from "./launch";
import type { ProcessExit, TeardownReport } from "./protocol";

const REPOSITORY_ROOT = resolve(dirname(import.meta.path), "..", "..", "..");
const SYNTHETIC_FIXTURES = [
  resolve(REPOSITORY_ROOT, "tests/fixtures/homes"),
];

export interface HomeFileSnapshot {
  path: string;
  bytes: number;
  sha256: string;
  content: Uint8Array;
  mode: string;
}

export interface HomeDirectorySnapshot { path: string; mode: string; }

export interface HomeSnapshot {
  files: readonly HomeFileSnapshot[];
  directories: readonly HomeDirectorySnapshot[];
}

export interface SwapEngine {
  name: string;
  argv: string[];
  env?: Record<string, string>;
  port?: number;
  graceMs?: number;
  timeoutMs?: number;
  stopAfterMs?: number;
  readyUrl?: string;
  expectedExit?: { code: number; messageIncludes?: string };
  allowOpenEgress?: boolean;
}

export interface NewerFormatState {
  manifestFile: string;
  storeId: string;
  currentFormat: number;
  futureFormat: number;
}

export interface SwapOptions {
  sourceHome: string;
  current: SwapEngine;
  previous: SwapEngine;
  byteExactFiles?: readonly string[];
  preserveJsonFields?: readonly { file: string; pointer: string }[];
  newerFormat?: NewerFormatState;
  homesParent?: string;
}

export interface TransitionReport {
  exit: ProcessExit;
  teardown: TeardownReport;
  changedOutsideHome: readonly string[];
}

export interface SwapResult {
  homesRoot: string;
  initial: HomeSnapshot;
  afterCurrent: HomeSnapshot | null;
  afterPrevious: HomeSnapshot | null;
  transitions: readonly TransitionReport[];
  refusal: { reason: string; before: HomeSnapshot; after: HomeSnapshot } | null;
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== "" && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

function failHome(path: string, reason: string): never {
  throw new Error("Refusing synthetic home " + JSON.stringify(path) + ": " + reason);
}

interface FixtureFile {
  path: string;
  size: number;
  sha256: string;
  mode?: string;
}

interface FixtureVariant {
  files: FixtureFile[];
  emptyDirectories: string[];
}

interface FixtureManifest {
  schema: string;
  version: string;
  platform: string;
  arch: string;
  syntheticOnly: boolean;
  variants: Record<string, FixtureVariant>;
}

const ALLOWED_FIXTURE_VERSION = "v2.100.38";
const ALLOWED_FIXTURE_PLATFORM = "linux-x64";
const ALLOWED_FIXTURE_VARIANT = "clean";

function fixtureManifest(path: string): { manifest: FixtureManifest; variant: FixtureVariant } {
  const parts = path.split(sep);
  const variantName = parts.pop()!;
  const platform = parts.pop()!;
  const release = parts.pop()!;
  const root = parts.join(sep);
  const manifestPath = join(root, release, platform, "manifest.json");
  let manifest: FixtureManifest;
  try { manifest = JSON.parse(readFileSync(realpathSync(manifestPath), "utf8")) as FixtureManifest; }
  catch { failHome(path, "its published fixture manifest cannot be read"); }
  const variant = manifest.variants?.[variantName];
  if (release !== ALLOWED_FIXTURE_VERSION || platform !== ALLOWED_FIXTURE_PLATFORM || variantName !== ALLOWED_FIXTURE_VARIANT
    || manifest.version !== release.slice(1) || platform !== manifest.platform + "-" + manifest.arch || manifest.arch !== "x64"
    || manifest.schema !== "ocx-fixture-home/1" || manifest.syntheticOnly !== true || variant === undefined) {
    failHome(path, "its manifest is not a synthetic published-home manifest");
  }
  return { manifest, variant };
}

function verifyFixtureFiles(source: string, variant: FixtureVariant): void {
  const expected = new Map(variant.files.map((file) => [file.path, file]));
  const actual = walkFiles(source);
  if (actual.length !== expected.size || actual.some((path) => !expected.has(path))) failHome(source, "its files do not match the manifest");
  for (const path of actual) {
    const file = expected.get(path)!;
    const bytes = readFileSync(join(source, ...path.split("/")));
    if (bytes.byteLength !== file.size || createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
      failHome(source, "the manifest hash does not match " + path);
    }
  }
}

/** Accept only checked-in fixture trees, resolving links before the allow-list comparison. */
export function assertSyntheticFixture(path: string): string {
  if (!isAbsolute(path)) failHome(path, "the path is not absolute");
  const resolved = realpathSync(path);
  if (!lstatSync(resolved).isDirectory()) failHome(path, "it is not a directory");
  if (!SYNTHETIC_FIXTURES.some((root) => isInside(root, resolved))) {
    failHome(path, "it is outside the checked-in synthetic fixture roots");
  }
  const layout = resolved.match(new RegExp("[\\\\/]tests[\\\\/]fixtures[\\\\/]homes[\\\\/]([^\\\\/]+)[\\\\/]([^\\\\/]+)[\\\\/]([^\\\\/]+)$"));
  if (layout === null) failHome(path, "it is not an exact published release/platform/variant home");
  const { variant } = fixtureManifest(resolved);
  verifyFixtureFiles(resolved, variant);
  return resolved;
}

function copyTree(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isSymbolicLink()) failHome(from, "symbolic links are not synthetic fixture content");
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) cpSync(from, to);
    else failHome(from, "it is not a regular file or directory");
  }
}

function restoreFixture(source: string, destination: string, variant: FixtureVariant): void {
  copyTree(source, destination);
  for (const directory of variant.emptyDirectories) mkdirSync(join(destination, ...directory.split("/")), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    for (const file of variant.files) if (file.mode !== undefined) chmodSync(join(destination, ...file.path.split("/")), Number.parseInt(file.mode, 8));
  }
  shiftFixtureTimes(destination);
}

/** Keeps published caches inside their normal age windows after relocating the fixture. */
function shiftFixtureTimes(home: string): void {
  const responsesPath = join(home, "responses-state.json");
  const spendPath = join(home, "spend-ledger.jsonl");
  const response = existsSync(responsesPath) ? JSON.parse(readFileSync(responsesPath, "utf8")) as { states?: Array<[string, { createdAt?: unknown }]> } : null;
  const spend = existsSync(spendPath) ? readFileSync(spendPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { at?: unknown }) : [];
  const textTimes = [
    ...(response?.states ?? []).map(([, state]) => typeof state.createdAt === "number" ? state.createdAt : null),
    ...spend.map((record) => typeof record.at === "number" ? record.at : null),
  ].filter((value): value is number => value !== null);
  const databasePath = join(home, "codex-affinity.sqlite");
  const sqliteScript = join(home, ".ph12-sqlite.ts");
  let databaseMax: number | null = null;
  if (existsSync(databasePath)) {
    writeFileSync(sqliteScript, [
      'const { Database } = await import("bun:sqlite");',
      'const db = new Database(process.argv[2]);',
      'const max = db.query("SELECT max(last_used_at) AS value FROM (SELECT last_used_at FROM threads UNION ALL SELECT last_used_at FROM issuers)").get() as { value: number | null };',
      'if (process.argv[3] === "max") console.log(max.value ?? "");',
      'if (process.argv[3] === "shift") { const amount = Number(process.argv[4]); db.query("UPDATE threads SET created_at = created_at + ?1, last_used_at = last_used_at + ?1").run(amount); db.query("UPDATE issuers SET last_used_at = last_used_at + ?1").run(amount); }',
      'db.close(true);',
    ].join("\n"));
    const result = Bun.spawnSync([process.execPath, sqliteScript, databasePath, "max"], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error("Could not inspect the synthetic affinity fixture");
    const value = Number(result.stdout.toString().trim());
    if (Number.isFinite(value) && value > 0) databaseMax = value;
  }
  const latest = Math.max(...textTimes, ...(databaseMax === null ? [] : [databaseMax]));
  if (Number.isFinite(latest)) {
    const shift = Date.now() - 1_000 - latest;
    if (response) {
      for (const [, state] of response.states ?? []) if (typeof state.createdAt === "number") state.createdAt += shift;
      writeFileSync(responsesPath, JSON.stringify(response));
    }
    for (const record of spend) if (typeof record.at === "number") record.at += shift;
    if (spend.length > 0) writeFileSync(spendPath, spend.map((record) => JSON.stringify(record) + "\n").join(""));
    if (databaseMax !== null) {
      const result = Bun.spawnSync([process.execPath, sqliteScript, databasePath, "shift", String(shift)], { stdout: "pipe", stderr: "pipe" });
      if (result.exitCode !== 0) throw new Error("Could not shift the synthetic affinity fixture");
    }
  }
  rmSync(sqliteScript, { force: true });
}

function walkFiles(root: string, current = root): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isSymbolicLink()) {
      if (relative(root, path).split(sep).join("/") === "bin/bun") continue;
      throw new Error("Refusing to snapshot symbolic link " + path);
    }
    if (entry.isDirectory()) files.push(...walkFiles(root, path));
    else if (entry.isFile()) files.push(relative(root, path).split(sep).join("/"));
    else throw new Error("Refusing to snapshot non-file " + path);
  }
  return files.sort();
}

function walkDirectories(root: string, current = root): HomeDirectorySnapshot[] {
  const directories: HomeDirectorySnapshot[] = current === root
    ? [{ path: ".", mode: (statSync(root).mode & 0o7777).toString(8).padStart(4, "0") }]
    : [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (!entry.isDirectory()) continue;
    directories.push({ path: relative(root, path).split(sep).join("/"), mode: (statSync(path).mode & 0o7777).toString(8).padStart(4, "0") });
    directories.push(...walkDirectories(root, path));
  }
  return directories.sort((a, b) => a.path.localeCompare(b.path));
}

/** Captures both the bytes and the digest, so a refusal proves content and metadata agree. */
export function snapshotHome(home: string): HomeSnapshot {
  const root = assertTemporaryHome(home);
  return {
    files: walkFiles(root).map((path) => {
      const content = readFileSync(join(root, ...path.split("/")));
      return { path, bytes: content.byteLength, sha256: createHash("sha256").update(content).digest("hex"), content, mode: (statSync(join(root, ...path.split("/"))).mode & 0o7777).toString(8).padStart(4, "0") };
    }),
    directories: walkDirectories(root),
  };
}

function fileMap(snapshot: HomeSnapshot): Map<string, HomeFileSnapshot> {
  return new Map(snapshot.files.map((file) => [file.path, file]));
}

/** Exact comparison includes file names, lengths, digests and every byte. */
export function snapshotDifferences(before: HomeSnapshot, after: HomeSnapshot): string[] {
  const left = fileMap(before);
  const right = fileMap(after);
  const paths = [...new Set([...left.keys(), ...right.keys()])].sort();
  const files = paths.filter((path) => {
    const a = left.get(path);
    const b = right.get(path);
    return a === undefined || b === undefined || a.bytes !== b.bytes || a.sha256 !== b.sha256 || a.mode !== b.mode || !Buffer.from(a.content).equals(b.content);
  });
  const dirs = new Map(before.directories.map((entry) => [entry.path, entry]));
  const afterDirs = new Map(after.directories.map((entry) => [entry.path, entry]));
  const dirPaths = [...new Set([...dirs.keys(), ...afterDirs.keys()])].sort();
  return [...files, ...dirPaths.filter((path) => dirs.get(path)?.mode !== afterDirs.get(path)?.mode).map((path) => "directory:" + path)];
}

function assertExactFiles(before: HomeSnapshot, after: HomeSnapshot, paths: readonly string[]): void {
  const beforePaths = new Set(before.files.map((file) => file.path));
  const afterPaths = new Set(after.files.map((file) => file.path));
  const missing = paths.filter((path) => !beforePaths.has(path) || !afterPaths.has(path));
  if (missing.length > 0) throw new Error("Home swap is missing byte-exact files: " + missing.join(", "));
  const differences = snapshotDifferences(before, after).filter((path) => paths.includes(path));
  if (differences.length > 0) throw new Error("Home swap changed byte-exact files: " + differences.join(", "));
}

function valueAtJsonPointer(value: unknown, pointer: string): unknown {
  return pointer.slice(1).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~")).reduce<unknown>((current, part) => {
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, part)) return undefined;
    return (current as Record<string, unknown>)[part];
  }, value);
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => jsonValuesEqual(value, right[index]));
  }
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return keys.length === Object.keys(rightRecord).length && keys.every((key) => Object.hasOwn(rightRecord, key) && jsonValuesEqual(leftRecord[key], rightRecord[key]));
}

function assertPreservedJsonFields(before: HomeSnapshot, after: HomeSnapshot, fields: readonly { file: string; pointer: string }[]): void {
  const left = fileMap(before);
  const right = fileMap(after);
  for (const field of fields) {
    const a = left.get(field.file);
    const b = right.get(field.file);
    if (!a || !b) throw new Error("Home swap lost preserved field file " + field.file);
    const beforeValue = valueAtJsonPointer(JSON.parse(Buffer.from(a.content).toString("utf8")), field.pointer);
    const afterValue = valueAtJsonPointer(JSON.parse(Buffer.from(b.content).toString("utf8")), field.pointer);
    if (afterValue === undefined || !jsonValuesEqual(afterValue, beforeValue)) {
      throw new Error("Home swap lost preserved field " + field.file + field.pointer);
    }
  }
}

function manifestPath(home: string, name: string): string {
  if (isAbsolute(name) || name.split("/").some((part) => part === ".." || part === "" || part === ".")) {
    throw new Error("Refusing state manifest path " + JSON.stringify(name));
  }
  const path = resolve(home, name);
  if (!isInside(home, path)) throw new Error("Refusing state manifest outside the home");
  return path;
}

function newerFormatReason(home: string, state: NewerFormatState): string | null {
  const path = manifestPath(home, state.manifestFile);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("The synthetic future state manifest cannot be read");
  }
  const stores = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { stores?: unknown }).stores : undefined;
  const row = stores && typeof stores === "object" && !Array.isArray(stores) ? (stores as Record<string, unknown>)[state.storeId] : undefined;
  const format = row && typeof row === "object" && !Array.isArray(row) ? (row as { format?: unknown }).format : undefined;
  if (typeof format !== "number" || !Number.isSafeInteger(format)) throw new Error("The synthetic future state manifest has no valid format for " + state.storeId);
  if (format <= state.currentFormat) return null;
  return `${state.storeId} is format ${format}, newer than the current engine's format ${state.currentFormat}`;
}

function changedOutsideHome(before: HomeSnapshot, after: HomeSnapshot): string[] {
  return snapshotDifferences(before, after).filter((path) => {
    const actual = path.startsWith("directory:") ? path.slice("directory:".length) : path;
    return actual !== "." && !["ocx-home", "home", "tmp", "codex-home", "bin"].some((root) => actual === root || actual.startsWith(root + "/"));
  });
}

function assertNoLivePortArgument(argv: readonly string[]): void {
  if (argv.some((argument) => {
    const normalized = /^\d+$/.test(argument) ? argument.replace(/^0+/, "") || "0" : argument;
    return normalized === "10100" || /(?:^|[-=:\/])0*10100(?:$|[\/?#&])/.test(argument);
  })) {
    throw new Error("Refusing port 10100: it belongs to the user's own OpenCodex");
  }
}

function assertNoLivePortEnvironment(env: Record<string, string> | undefined): void {
  if (env && Object.entries(env).some(([name, value]) => (name === "PORT" || name.endsWith("_PORT"))
    ? (/^\d+$/.test(value) && (value.replace(/^0+/, "") || "0") === "10100")
    : /(?:^|[-=:\/])0*10100(?:$|[\/?#&])/.test(value))) {
    throw new Error("Refusing port 10100: it belongs to the user's own OpenCodex");
  }
}

function assertReadyUrl(engine: SwapEngine): string | undefined {
  if (engine.readyUrl === undefined) return undefined;
  if (engine.port === undefined) throw new Error("A readiness URL requires an explicit engine port");
  let url: URL;
  try { url = new URL(engine.readyUrl); }
  catch { throw new Error("Refusing invalid readiness URL"); }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)
    || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || Number(url.port || 80) !== engine.port) {
    throw new Error("Refusing readiness URL outside the engine's checked loopback port");
  }
  return url.href;
}

async function runEngine(engine: SwapEngine, homes: IsolatedHomes): Promise<TransitionReport> {
  const before = snapshotHome(homes.root);
  assertNoLivePortArgument(engine.argv);
  assertNoLivePortEnvironment(engine.env);
  if (engine.port !== undefined) assertSafePort(engine.port);
  const readyUrl = assertReadyUrl(engine);
  const process = await launchIsolated({
    argv: engine.argv,
    homes,
    cwd: homes.root,
    env: engine.env,
    listenPort: engine.port ?? null,
    allowOpenEgress: engine.allowOpenEgress ?? false,
    graceMs: engine.graceMs,
  });
  const output = Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text()]);
  output.catch(() => undefined);
  let startupExit = null as ProcessExit | null;
  void process.exited.then((exit) => { startupExit = exit; }, () => undefined);
  if (readyUrl !== undefined) {
    const deadline = Date.now() + (engine.timeoutMs ?? 30_000);
    let ready = false;
    while (Date.now() < deadline) {
      if (startupExit !== null) {
        const error = new Error(engine.name + " exited before readiness: code=" + startupExit.code + " signal=" + startupExit.signal);
        await stopAfter(process.stop, error);
        throw error;
      }
      try {
        const remaining = Math.max(1, deadline - Date.now());
        const response = await fetch(readyUrl, { redirect: "error", signal: AbortSignal.timeout(Math.min(1_000, remaining)) });
        await response.body?.cancel();
        if (response.status === 200) { ready = true; break; }
      } catch { /* retry while the isolated server starts */ }
      await Bun.sleep(50);
    }
    if (!ready) {
      await stopAfter(process.stop, new Error(engine.name + " did not become ready"));
      throw new Error(engine.name + " did not become ready");
    }
  }
  const earlyExit = engine.stopAfterMs === undefined
    ? { exit: await within(process.exited, engine.timeoutMs ?? 30_000, engine.name).catch(async (error: unknown) => {
      await stopAfter(process.stop, error);
      throw error;
    }), stopped: false }
    : await Promise.race([
      process.exited.then((exit) => ({ exit, stopped: false })),
      Bun.sleep(engine.stopAfterMs).then(() => ({ exit: null, stopped: true })),
    ]);
  let exit: ProcessExit;
  let teardown: TeardownReport;
  const endedBeforeStop = !earlyExit.stopped;
  if (earlyExit.stopped) {
    teardown = await process.stop();
    exit = await process.exited;
  } else {
    if (earlyExit.exit === null) throw new Error(engine.name + " ended without an exit report");
    exit = earlyExit.exit;
    teardown = await process.stop();
  }
  const [stdout, stderr] = await within(output, engine.timeoutMs ?? 30_000, engine.name + " output");
  assertCleanTeardown(engine.name, teardown, true);
  if (engine.stopAfterMs !== undefined && teardown.exitedBeforeStop) throw new Error(engine.name + " exited before the driver sent SIGTERM");
  if (endedBeforeStop && engine.stopAfterMs !== undefined) throw new Error(engine.name + " ended before the driver stopped it");
  if (engine.expectedExit) {
    if (exit.code !== engine.expectedExit.code || exit.signal !== null) throw new Error(engine.name + " did not refuse as expected: code=" + exit.code + " signal=" + exit.signal);
    if (engine.expectedExit.messageIncludes !== undefined && !(stdout + "\n" + stderr).includes(engine.expectedExit.messageIncludes)) {
      throw new Error(engine.name + " refusal did not say " + engine.expectedExit.messageIncludes);
    }
  } else if (exit.code !== 0) {
    throw new Error(engine.name + " ended with code " + exit.code + " and signal " + exit.signal);
  }
  const after = snapshotHome(homes.root);
  const outside = changedOutsideHome(before, after);
  if (outside.length > 0) throw new Error(engine.name + " changed observed state outside the isolated root: " + outside.join(", "));
  return { exit, teardown, changedOutsideHome: outside };
}

function writeFutureManifest(home: string, state: NewerFormatState): void {
  const path = manifestPath(home, state.manifestFile);
  const content = JSON.parse(readFileSync(path, "utf8")) as { stores?: Record<string, { format?: unknown }> };
  if (!content.stores || typeof content.stores[state.storeId]?.format !== "number") throw new Error("The current engine did not write a complete state manifest");
  if (content.stores[state.storeId]!.format !== state.currentFormat) throw new Error("The current engine wrote an unexpected state format for " + state.storeId);
  content.stores[state.storeId] = { ...content.stores[state.storeId], format: state.futureFormat };
  writeFileSync(path, JSON.stringify(content, null, 2) + "\n", { mode: 0o600 });
}

/** Materializes a published fixture and drives current -> previous with no process or state leakage. */
export async function runHomeSwap(options: SwapOptions): Promise<SwapResult> {
  const source = assertSyntheticFixture(options.sourceHome);
  const { variant } = fixtureManifest(source);
  const homes = createIsolatedHomes("ocx-home-swap", options.homesParent);
  try {
    restoreFixture(source, homes.ocxHome, variant);
    const initial = snapshotHome(homes.ocxHome);
    if (options.newerFormat !== undefined) {
      const expected = options.previous.expectedExit;
      if (expected === undefined || expected.code === 0 || expected.messageIncludes === undefined || !expected.messageIncludes.includes(options.newerFormat.storeId)) {
        throw new Error("A newer-format refusal requires a nonzero expected exit and a store-specific diagnostic");
      }
      const prepared = await runEngine(options.current, homes);
      writeFutureManifest(homes.ocxHome, options.newerFormat);
      const before = snapshotHome(homes.ocxHome);
      const reason = newerFormatReason(homes.ocxHome, options.newerFormat);
      if (reason === null) throw new Error("The synthetic future state was not newer than the current format");
      const refusal = await runEngine(options.previous, homes);
      const after = snapshotHome(homes.ocxHome);
      if (snapshotDifferences(before, after).length > 0) throw new Error("Newer-format refusal modified the home");
      return { homesRoot: homes.root, initial, afterCurrent: null, afterPrevious: null, transitions: [prepared, refusal], refusal: { reason, before, after } };
    }
    const firstPrevious = await runEngine(options.previous, homes);
    const afterFirstPrevious = snapshotHome(homes.ocxHome);
    if (options.byteExactFiles) assertExactFiles(initial, afterFirstPrevious, options.byteExactFiles);
    if (options.preserveJsonFields) assertPreservedJsonFields(initial, afterFirstPrevious, options.preserveJsonFields);
    const current = await runEngine(options.current, homes);
    const afterCurrent = snapshotHome(homes.ocxHome);
    if (options.byteExactFiles) assertExactFiles(initial, afterCurrent, options.byteExactFiles);
    if (options.preserveJsonFields) assertPreservedJsonFields(initial, afterCurrent, options.preserveJsonFields);
    const previous = await runEngine(options.previous, homes);
    const afterPrevious = snapshotHome(homes.ocxHome);
    if (options.byteExactFiles) assertExactFiles(initial, afterPrevious, options.byteExactFiles);
    if (options.preserveJsonFields) assertPreservedJsonFields(initial, afterPrevious, options.preserveJsonFields);
    return { homesRoot: homes.root, initial, afterCurrent, afterPrevious, transitions: [firstPrevious, current, previous], refusal: null };
  } finally {
    removeTemporaryFolder(homes.root);
  }
}

/** Constructs the checked-in fixture path without accepting an arbitrary home path. */
export function publishedFixtureHome(version: string, platform: string, variant: "clean" | "interrupted"): string {
  return assertSyntheticFixture(join(REPOSITORY_ROOT, "tests/fixtures/homes", "v" + version, platform, variant));
}
