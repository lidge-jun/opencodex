import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { scanText } from "../privacy-scan";
import { FIXTURE_PACKAGE, FIXTURE_VERSION, FIXTURE_INTEGRITY } from "./fixture-home-release";

export const FIXTURE_PLATFORM = "win32";
/** Every credential in the fixture starts with this, so a real one cannot pass for a fixture value. */
export const FAKE_SECRET_PREFIX = "ocx_test_fixture_";
/** The runtime reads its generated secrets only as 43 base64url characters. An admin token adds a prefix. */
const ADMIN_TOKEN_PREFIX = "ocx_admin_";
export const FAKE_ADMIN_TOKEN = ADMIN_TOKEN_PREFIX + (FAKE_SECRET_PREFIX + "admin_token_").padEnd(43, "0");
export const MANIFEST_FILE = "manifest.json";
export const HOME_FOLDER = "home";
/** Git would otherwise turn CRLF into LF at commit, and the hashes would no longer match. */
export const ATTRIBUTES_FILE = ".gitattributes";
export const ATTRIBUTES_TEXT = HOME_FOLDER + "/** -text\n";
/** Where the captured profile appears to live once the machine's own paths are replaced. */
export const PLACEHOLDER_PROFILE = win32.join("C:\\", "Users", "example");
export const PLACEHOLDER_SID = "S-1-5-21-1000000000-2000000000-3000000000-1001";
export const PLACEHOLDER_HOME = win32.join(PLACEHOLDER_PROFILE, ".opencodex");
export const REGISTRY_FOLDER = "ocx-homes/";
/** The name the published package gives a home's registry entry: a digest of the home's path. */
export function registryEntryPath(home: string): string {
  return REGISTRY_FOLDER + createHash("sha256").update(win32.resolve(home)).digest("hex").slice(0, 24) + ".json";
}

/**
 * What the published server leaves in a home during this capture. It writes some of these in the background, so
 * the capture waits for all of them. It writes codex-runtime.json only on a machine with the Codex app installed.
 */
export const SERVER_FILES = [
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

export function describeFile(path: string, bytes: Uint8Array): FixtureFile {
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

export interface Replacement {
  readonly from: string;
  readonly to: string;
}

export function escapeRegExp(text: string): string {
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

export function sanitizeBytes(path: string, bytes: Uint8Array, replacements: readonly Replacement[]): Uint8Array {
  const text = decodeFixtureText(bytes);
  if (text === null) return bytes;
  const replaced = replaceEverywhere(text, replacements);
  if (replaced === text) return bytes;
  return Buffer.from(replaced, isUtf16(bytes) ? "utf16le" : "utf8");
}
