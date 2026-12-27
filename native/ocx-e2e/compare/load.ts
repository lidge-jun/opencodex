import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { z } from "zod";
import { ENGINE_KINDS } from "../verifier/types";
import {
  caseSchema,
  formatFieldPath,
  isLedgerEntryExpired,
  ledgerEntrySchema,
  parseStrictJson,
  parseStrictJsonLines,
  phaseSchema,
  recordSchema,
  runStart,
  vectorSchema,
  type FieldIssue,
  type FieldPath,
  type LedgerClock,
  type LedgerEntry,
  type ParityCase,
  type ParityRecord,
  type ParityVector,
  type StrictJson,
} from "../schema";

export interface LoadIssue {
  /** Relative to the load root when the file is inside it, otherwise absolute. */
  file: string;
  /** For example steps[0].request.path, or (root) for the whole file. A record starts with its line, such as [3].kind. */
  field: string;
  message: string;
}

/** Carries every problem found, not just the first. A run that meets one is BLOCKED, never a pass. */
export class ParityLoadError extends Error {
  constructor(readonly issues: readonly LoadIssue[]) {
    super(issues.map((issue) => issue.file + ": " + issue.field + ": " + issue.message).join("\n"));
    this.name = "ParityLoadError";
  }
}

export interface LoadOptions {
  /** Artifact paths and the files they reference resolve against this directory. */
  root: string;
}

/** The clock is passed in, so that a load is repeatable. An expired entry fails the load. */
export interface LedgerLoadOptions extends LoadOptions, LedgerClock {}

export interface FileReference {
  /** As written in the artifact. */
  path: string;
  absolutePath: string;
}

export interface Loaded<T> {
  file: string;
  value: T;
  /** Every file the artifact names, in document order, for example to fingerprint them. */
  references: FileReference[];
}

interface NamedReference {
  field: FieldPath;
  path: string;
}

interface DefinedId {
  kind: string;
  id: string;
  file: string;
  field: FieldPath;
}

interface ArtifactKind<T> {
  schema: z.ZodType<T>;
  parse: (bytes: Uint8Array) => StrictJson;
  references: (value: T) => NamedReference[];
  id: (value: T) => Omit<DefinedId, "file">;
  /** Further checks that need the referenced files. */
  check?: (value: T, resolved: ReadonlyMap<string, string>) => FieldIssue[];
}

/** The file that a content object such as { "file": ... } names. */
function fileReference(content: object | undefined, field: FieldPath): NamedReference[] {
  return content && "file" in content ? [{ field: [...field, "file"], path: content.file as string }] : [];
}

const CASE_KIND: ArtifactKind<ParityCase> = {
  schema: caseSchema,
  parse: parseStrictJson,
  id: (value) => ({ kind: "case", id: value.id, field: ["id"] }),
  references: (value) => [
    ...fileReference(value.home.config, ["home", "config"]),
    ...Object.entries(value.home.files).flatMap(([name, content]) => fileReference(content, ["home", "files", name])),
    ...Object.entries(value.upstreams).flatMap(([name, upstream]) =>
      upstream.script.flatMap((entry, index) =>
        entry.reply.body.flatMap((part, at) => fileReference(part, ["upstreams", name, "script", index, "reply", "body", at])))),
    ...value.steps.flatMap((step, index) => {
      if (step.do === "http" || step.do === "admin") return fileReference(step.request.body, ["steps", index, "request", "body"]);
      return step.do === "ws.send" ? fileReference(step.message, ["steps", index, "message"]) : [];
    }),
  ],
};

const VECTOR_KIND: ArtifactKind<ParityVector> = {
  schema: vectorSchema,
  parse: parseStrictJson,
  id: (value) => ({ kind: "vector", id: value.id, field: ["id"] }),
  references: () => [],
};

const RECORD_KIND: ArtifactKind<ParityRecord> = {
  schema: recordSchema,
  parse: parseStrictJsonLines,
  id: (value) => {
    const { runId, caseId, engine } = runStart(value);
    return { kind: "record", id: [runId, caseId, engine].join("/"), field: [0, "runId"] };
  },
  references: (value) => value.flatMap((event, index) => {
    if (event.kind === "upstream.request") return fileReference(event.body, [index, "body"]);
    return event.kind === "client.read" ? fileReference(event.bytes, [index, "bytes"]) : [];
  }),
  check: (value, resolved) => {
    // One body often repeats, so each file is read and hashed once.
    const files = new Map<string, { size: number; sha256: string } | string>();
    const inspect = (absolutePath: string) => {
      let found = files.get(absolutePath);
      if (found === undefined) {
        try {
          const bytes = readFileSync(absolutePath);
          found = { size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
        } catch (error) {
          found = "cannot be read (" + errorCode(error) + ")";
        }
        files.set(absolutePath, found);
      }
      return found;
    };
    return value.flatMap((event, index): FieldIssue[] => {
      const field = event.kind === "upstream.request" ? "body" : "bytes";
      const raw = event.kind === "upstream.request" ? event.body : event.kind === "client.read" ? event.bytes : undefined;
      if (raw === undefined || !("file" in raw)) return [];
      const absolutePath = resolved.get(raw.file);
      if (absolutePath === undefined) return []; // already reported as a missing file
      const found = inspect(absolutePath);
      if (typeof found === "string") return [{ path: [index, field, "file"], message: found }];
      const issues: FieldIssue[] = [];
      if (found.sha256 !== basename(absolutePath)) {
        issues.push({ path: [index, field, "file"], message: "must be named after the SHA-256 of its content" });
      }
      if (found.size !== raw.size) {
        issues.push({ path: [index, field, "size"], message: "is " + raw.size + ", but the file holds " + found.size + " bytes" });
      }
      return issues;
    });
  },
};

const LEDGER_KIND: ArtifactKind<LedgerEntry> = {
  schema: ledgerEntrySchema,
  parse: parseStrictJson,
  id: (value) => ({ kind: "ledger entry", id: value.id, field: ["id"] }),
  references: () => [],
};

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? String(error);
}

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function displayPath(root: string, absolutePath: string): string {
  const path = relative(root, absolutePath);
  const inside = path !== "" && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
  return (inside ? path : absolutePath).split(sep).join("/");
}

function valueAt(value: unknown, path: FieldPath): unknown {
  let current = value;
  for (const part of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string | number, unknown>)[part];
  }
  return current;
}

function schemaIssues(value: unknown, error: z.ZodError): FieldIssue[] {
  return error.issues.flatMap((issue): FieldIssue[] => {
    const path = issue.path.map((part) => (typeof part === "symbol" ? String(part) : part));
    if (issue.code === "unrecognized_keys") return issue.keys.map((key) => ({ path: [...path, key], message: "unknown field" }));
    if (issue.code === "invalid_key") return issue.issues.map((nested) => ({ path, message: nested.message }));
    const missing = valueAt(value, path) === undefined && !issue.message.startsWith("is required");
    return [{ path, message: missing ? "is required (" + issue.message + ")" : issue.message }];
  });
}

/** The absolute path of a referenced file, or why it cannot be used. Directory listings are kept for one load. */
function resolveReference(root: string, path: string, listings: Map<string, Set<string>>): { absolutePath: string } | { problem: string } {
  const absolutePath = resolve(root, path);
  let realPath: string;
  let isFile: boolean;
  let exactSpelling = true;
  try {
    realPath = realpathSync(absolutePath);
    isFile = statSync(realPath).isFile();
    // macOS and Windows also open a file under another letter case. Linux would not find it.
    let directory = root;
    for (const part of path.split("/")) {
      let names = listings.get(directory);
      if (names === undefined) {
        names = new Set(readdirSync(directory));
        listings.set(directory, names);
      }
      if (!names.has(part)) {
        exactSpelling = false;
        break;
      }
      directory = resolve(directory, part);
    }
  } catch (error) {
    const code = errorCode(error);
    return { problem: code === "ENOENT" || code === "ENOTDIR" ? "file not found: " + path : "file cannot be read (" + code + "): " + path };
  }
  const fromRoot = relative(realpathSync(root), realPath);
  if (fromRoot === ".." || fromRoot.startsWith(".." + sep) || isAbsolute(fromRoot)) {
    return { problem: "file is outside the load root: " + path };
  }
  if (!isFile) return { problem: "is not a regular file: " + path };
  return exactSpelling ? { absolutePath } : { problem: "file not found under this exact spelling: " + path };
}

/** Loads files of one kind in path order, whatever order the caller found them in. */
function readArtifacts<T>(
  kind: ArtifactKind<T>,
  files: readonly string[],
  options: LoadOptions,
  issues: LoadIssue[],
  ids: DefinedId[],
  /** File names in errors are relative to this directory. */
  displayRoot = options.root,
): Loaded<T>[] {
  const root = resolve(options.root);
  const inputs = files
    .map((path) => ({ absolutePath: resolve(root, path), file: displayPath(resolve(displayRoot), resolve(root, path)) }))
    .sort((a, b) => byCodeUnit(a.file, b.file));
  const loaded: Loaded<T>[] = [];
  const listings = new Map<string, Set<string>>();
  for (const { absolutePath, file } of inputs) {
    const report = (found: readonly FieldIssue[]) => {
      for (const issue of found) issues.push({ file, field: formatFieldPath(issue.path), message: issue.message });
    };
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(absolutePath);
    } catch (error) {
      report([{ path: [], message: "cannot be read (" + errorCode(error) + ")" }]);
      continue;
    }
    const json = kind.parse(bytes);
    report(json.issues);
    if (json.issues.length > 0) continue;
    const parsed = kind.schema.safeParse(json.value);
    if (!parsed.success) {
      report(schemaIssues(json.value, parsed.error));
      continue;
    }
    const value = parsed.data;
    ids.push({ ...kind.id(value), file });
    const references: FileReference[] = [];
    const resolved = new Map<string, string>();
    for (const { field, path } of kind.references(value)) {
      const result = resolveReference(root, path, listings);
      if ("problem" in result) {
        report([{ path: field, message: result.problem }]);
        continue;
      }
      references.push({ path, absolutePath: result.absolutePath });
      resolved.set(path, result.absolutePath);
    }
    report(kind.check?.(value, resolved) ?? []);
    loaded.push({ file, value, references });
  }
  return loaded;
}

function reportDuplicateIds(ids: readonly DefinedId[], issues: LoadIssue[]): void {
  const first = new Map<string, DefinedId>();
  for (const defined of ids) {
    // Ids become file names, and c1 and C1 are one file on macOS and Windows.
    const key = defined.id.toLowerCase();
    const earlier = first.get(key);
    if (earlier === undefined) {
      first.set(key, defined);
      continue;
    }
    issues.push({
      file: defined.file,
      field: formatFieldPath(defined.field),
      message: "duplicate id " + JSON.stringify(defined.id) + ", already used by the " + earlier.kind + " at " +
        earlier.file + ": " + formatFieldPath(earlier.field),
    });
  }
}

function throwIfAny(issues: readonly LoadIssue[]): void {
  if (issues.length > 0) throw new ParityLoadError(issues);
}

function reporter(issues: LoadIssue[], file: string) {
  return (path: FieldPath, message: string) => { issues.push({ file, field: formatFieldPath(path), message }); };
}

/** Entries that expired or are dated in the future, and two entries for one place, where it would be open which one applies. */
function checkLedger(entries: readonly Loaded<LedgerEntry>[], clock: LedgerClock, issues: LoadIssue[]): void {
  const covered = new Map<string, string>();
  for (const { file, value } of entries) {
    const report = reporter(issues, file);
    if (isLedgerEntryExpired(value, clock)) report(["expires"], "expired: " + value.expires);
    // The author's calendar can be up to 14 hours ahead of UTC.
    if (Date.parse(value.openedAt) > clock.now.getTime() + 14 * 3_600_000) report(["openedAt"], "is in the future");
    value.cases.forEach((caseId, index) => {
      const key = JSON.stringify([caseId, value.where]);
      const earlier = covered.get(key);
      if (earlier === undefined) covered.set(key, value.id);
      else report(["cases", index], "entry " + JSON.stringify(earlier) + " already covers " + value.where + " in this case");
    });
  }
}

function checkClock(clock: LedgerClock): void {
  if (Number.isNaN(clock.now.getTime())) throw new TypeError("now must be a valid date");
  if (!phaseSchema.safeParse(clock.currentPhase).success) throw new TypeError("currentPhase must be a phase such as phase-18");
}

function loadKind<T>(kind: ArtifactKind<T>, files: readonly string[], options: LoadOptions): Loaded<T>[] {
  const issues: LoadIssue[] = [];
  const ids: DefinedId[] = [];
  const loaded = readArtifacts(kind, files, options, issues, ids);
  reportDuplicateIds(ids, issues);
  throwIfAny(issues);
  return loaded;
}

export function loadCases(files: readonly string[], options: LoadOptions): Loaded<ParityCase>[] {
  return loadKind(CASE_KIND, files, options);
}

export function loadVectors(files: readonly string[], options: LoadOptions): Loaded<ParityVector>[] {
  return loadKind(VECTOR_KIND, files, options);
}

/** Loads events.jsonl files. */
export function loadRecords(files: readonly string[], options: LoadOptions): Loaded<ParityRecord>[] {
  return loadKind(RECORD_KIND, files, options);
}

export function loadLedger(files: readonly string[], options: LedgerLoadOptions): Loaded<LedgerEntry>[] {
  checkClock(options);
  const issues: LoadIssue[] = [];
  const ids: DefinedId[] = [];
  const loaded = readArtifacts(LEDGER_KIND, files, options, issues, ids);
  reportDuplicateIds(ids, issues);
  checkLedger(loaded, options, issues);
  throwIfAny(issues);
  return loaded;
}

export interface ParitySuiteInput extends LedgerLoadOptions {
  /** Where record files live, when a run writes them outside root. Defaults to root. */
  recordRoot?: string;
  cases: readonly string[];
  vectors?: readonly string[];
  records?: readonly string[];
  ledger?: readonly string[];
}

export interface ParitySuite {
  cases: Loaded<ParityCase>[];
  vectors: Loaded<ParityVector>[];
  records: Loaded<ParityRecord>[];
  ledger: Loaded<LedgerEntry>[];
}

/** A record must fit its case: an engine, platform, step, upstream or gate the case does not have is an error. */
function checkRecord(record: ParityRecord, parityCase: ParityCase, report: (path: FieldPath, message: string) => void): void {
  const start = runStart(record);
  const name = "case " + JSON.stringify(parityCase.id);
  if (parityCase.targets[start.engine] === "not-applicable") report([0, "engine"], name + " does not apply to engine " + JSON.stringify(start.engine));
  if (parityCase.platforms && !parityCase.platforms.includes(start.platform)) {
    report([0, "platform"], name + " does not run on " + JSON.stringify(start.platform));
  }
  const steps = new Set(parityCase.steps.flatMap((step) => ("id" in step && step.do !== "snapshotState" ? [step.id] : [])));
  const snapshots = new Set(parityCase.steps.flatMap((step) => (step.do === "snapshotState" ? ["snapshot:" + step.id] : [])));
  const gates = new Set(parityCase.steps.flatMap((step) => (step.do === "release" ? [step.gate] : [])));
  record.forEach((event, index) => {
    if ("step" in event && !steps.has(event.step)) report([index, "step"], name + " has no request step " + JSON.stringify(event.step));
    if ("upstream" in event && !Object.hasOwn(parityCase.upstreams, event.upstream)) {
      report([index, "upstream"], name + " has no upstream " + JSON.stringify(event.upstream));
    }
    if ("moment" in event && event.moment.startsWith("snapshot:") && !snapshots.has(event.moment)) {
      report([index, "moment"], name + " has no snapshotState step for " + JSON.stringify(event.moment));
    }
    if (event.kind === "gate.released" && !gates.has(event.gate)) report([index, "gate"], name + " does not release the gate " + JSON.stringify(event.gate));
  });
}

/** Loads all four kinds together. Ids are unique across kinds, and records and ledger entries must fit their case. */
export function loadParitySuite(input: ParitySuiteInput): ParitySuite {
  checkClock(input);
  const issues: LoadIssue[] = [];
  const ids: DefinedId[] = [];
  const options = { root: input.root };
  if (input.cases.length === 0) issues.push({ file: ".", field: "cases", message: "must not be empty: a run over no cases would pass" });
  const cases = readArtifacts(CASE_KIND, input.cases, options, issues, ids);
  const vectors = readArtifacts(VECTOR_KIND, input.vectors ?? [], options, issues, ids);
  const records = readArtifacts(RECORD_KIND, input.records ?? [], { root: input.recordRoot ?? input.root }, issues, ids, input.root);
  const ledger = readArtifacts(LEDGER_KIND, input.ledger ?? [], options, issues, ids);
  reportDuplicateIds(ids, issues);
  checkLedger(ledger, input, issues);
  // A case that failed to load would make every reference to it look wrong.
  throwIfAny(issues);

  const casesById = new Map(cases.map((loaded) => [loaded.value.id, loaded.value]));
  for (const { file, value } of records) {
    const report = reporter(issues, file);
    const { caseId } = runStart(value);
    const parityCase = casesById.get(caseId);
    if (parityCase === undefined) report([0, "caseId"], "unknown case " + JSON.stringify(caseId));
    else checkRecord(value, parityCase, report);
  }
  for (const { file, value } of ledger) {
    const report = reporter(issues, file);
    value.cases.forEach((caseId, index) => {
      const targets = casesById.get(caseId)?.targets;
      if (targets === undefined) report(["cases", index], "unknown case " + JSON.stringify(caseId));
      else if (ENGINE_KINDS.some((engine) => targets[engine] === "not-applicable")) {
        report(["cases", index], "case " + JSON.stringify(caseId) + " does not apply to both engines");
      }
    });
  }
  throwIfAny(issues);
  return { cases, vectors, records, ledger };
}

/**
 * The artifact files below a directory, sorted: those with the given name, such as case.json or
 * events.jsonl, or else every .json file. An empty result is an error, because a run over no cases would
 * pass. Links and names in another letter case are refused: skipping one would drop it without a word.
 */
export function findArtifactFiles(directory: string, options: LoadOptions & { name?: string }): string[] {
  const root = resolve(options.root);
  const start = resolve(root, directory);
  const wanted = (name: string) => (options.name === undefined ? name.endsWith(".json") : name === options.name);
  const issues: LoadIssue[] = [];
  const fail = (path: string, message: string) => { issues.push({ file: displayPath(root, path), field: "(root)", message }); };
  const found: string[] = [];
  const walk = (current: string) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      return fail(current, "directory cannot be read (" + errorCode(error) + ")");
    }
    for (const entry of entries) {
      const path = resolve(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (!entry.isFile()) fail(path, "is neither a regular file nor a directory");
      else if (wanted(entry.name)) found.push(path);
      else if (wanted(entry.name.toLowerCase())) fail(path, "must be spelled in lowercase");
    }
  };
  walk(start);
  if (found.length === 0 && issues.length === 0) fail(start, "contains no " + (options.name ?? ".json") + " files");
  throwIfAny(issues.sort((a, b) => byCodeUnit(a.file, b.file)));
  return found.map((path) => displayPath(root, path)).sort(byCodeUnit);
}
