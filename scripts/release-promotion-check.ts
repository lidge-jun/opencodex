#!/usr/bin/env bun
/**
 * bun scripts/release-promotion-check.ts --channel stable|preview --commit <full sha> --version <version> [options]
 *
 * Decides whether a commit may be promoted from a preview release to a stable one:
 *
 * 1. .github/release-hold.json must be readable and valid, and must not name the candidate or its preview.
 *    A hold file that is missing, unreadable or malformed refuses the promotion. It never counts as "no holds".
 * 2. The evidence of the published preview must name exactly this commit, and exactly the lockfiles, with the
 *    same SHA-256 digests, that the commit has.
 *
 * For a preview it writes that evidence (--manifest-out). Only a hold that names the exact preview version or tag
 * refuses a preview. Anything else that is wrong with the hold file is a warning there.
 *
 * release.yml runs it before packaging (scripts/ci/release-preflight.sh), when it packs a preview, and again before
 * npm publish. scripts/release.ts asks the same question before it dispatches a stable release. Nothing on a user's
 * machine reads the hold file: ocx update, rollback and repair do not depend on it.
 *
 * Lockfiles are read from the commit, never from the work tree, because release builds stamp the version into
 * desktop/src-tauri/Cargo.lock. Exit status: 0 allowed, 1 refused, 2 wrong arguments.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { commandInvocation } from "../src/lib/win-exec";
import { Git } from "./family/git";
import { compareVersions } from "./version-line";

export const HOLD_PATH = ".github/release-hold.json";
export const EVIDENCE_ASSET = "opencodex-preview-evidence.json";
export const RELEASE_REPOSITORY = "lidge-jun/opencodex";
const DEV_REF = "refs/remotes/origin/dev";
const EVIDENCE_KIND = "opencodex-preview-evidence";
const MAX_JSON_BYTES = 1024 * 1024;
const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-preview\.\d{8}(?:\.\d+)?)?$/;
/**
 * The names package managers give their lockfiles: *.lock, *.lockb, *-lock.json, *.lock.json, *.lockfile, *.resolved and a few
 * of their own. A pattern, so that a new package or another package manager is covered without a change here. A
 * file that matches and is no lockfile does no harm: the candidate has the commit of the preview anyway.
 */
const LOCKFILE_NAME = /(?:\.lockb?|[-.]lock\.(?:json|ya?ml|hcl)|\.lockfile|\.resolved)$|^(?:npm-shrinkwrap\.json|go\.sum|gems\.locked)$/;
/** A release cannot be built without these. A commit that lacks one was not read correctly. */
const REQUIRED_LOCKFILES = ["bun.lock", "gui/bun.lock", "desktop/src-tauri/Cargo.lock"] as const;

export type Channel = "stable" | "preview";
export interface Problem { code: string; message: string }
export interface Hold { reason: string; createdAt: string; ownerNote?: string; commits: string[]; versions: string[]; tags: string[] }
export type Lockfiles = Record<string, string>;
export interface PreviewEvidence { schemaVersion: 1; kind: typeof EVIDENCE_KIND; version: string; tag: string; commit: string; lockfiles: Lockfiles }
/** A value that was read, or the reason why it could not be. */
export type Read<T> = { ok: true; value: T } | { ok: false; problem: Problem };
export interface PromotionReport {
  ok: boolean;
  channel: Channel;
  candidate: { commit: string; version: string | null; tag: string | null };
  preview: { version: string; tag: string; commit: string } | null;
  lockfiles: Lockfiles | null;
  problems: Problem[];
  warnings: Problem[];
}

export class PromotionError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
class UsageError extends Error {}

function read<T>(code: string, use: () => T): Read<T> {
  try { return { ok: true, value: use() }; }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, problem: { code: error instanceof PromotionError ? error.code : code, message } };
  }
}

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(bytes: Uint8Array, label: string, code: string): JsonObject {
  if (bytes.length > MAX_JSON_BYTES) throw new PromotionError(code, label + " is larger than 1 MiB");
  let text: string, value: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    value = JSON.parse(text);
  } catch { throw new PromotionError(code, label + " is not valid JSON"); }
  if (!isObject(value)) throw new PromotionError(code, label + " is not a JSON object");
  // JSON.parse keeps the last of two equal keys, so a second "holds" could hide the first one. The text with every string
  // and number in its normal notation has to be the text of the parsed value. A repeated key makes it longer.
  const normal = text.replace(/"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*|\s+/g, token => token.trim() ? JSON.stringify(JSON.parse(token)) : "");
  if (normal !== JSON.stringify(value)) throw new PromotionError(code, label + " repeats a key");
  return value;
}

function requireKeys(value: JsonObject, required: readonly string[], optional: readonly string[], fail: (message: string) => never): void {
  for (const key of required) if (!Object.hasOwn(value, key)) fail("has no " + key);
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) fail("has the unknown key " + JSON.stringify(key));
}

/** Accepts one leading v. Returns null for anything that is not a version this repository releases. */
export function normalizeVersion(raw: string): string | null {
  const version = raw.startsWith("v") ? raw.slice(1) : raw;
  return VERSION.test(version) ? version : null;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
  const time = Date.parse(value);
  // A date such as February 30 would otherwise become another day.
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function parseHolds(bytes: Uint8Array): Hold[] {
  const file = parseJson(bytes, HOLD_PATH, "hold_malformed");
  if (file.schemaVersion !== 1) throw new PromotionError("hold_schema_unknown", HOLD_PATH + " has an unknown schemaVersion. This check reads version 1");
  const invalid = (message: string): never => { throw new PromotionError("hold_invalid", HOLD_PATH + " " + message); };
  requireKeys(file, ["schemaVersion", "holds"], [], invalid);
  if (!Array.isArray(file.holds)) return invalid("needs a list in holds");
  return file.holds.map((entry: unknown, index): Hold => {
    const wrong = (message: string): never => invalid("holds[" + index + "] " + message);
    if (!isObject(entry)) return wrong("is not an object");
    requireKeys(entry, ["reason", "createdAt"], ["ownerNote", "commits", "versions", "tags"], wrong);
    // One line without control characters: the text is printed into workflow logs, which act on "::" lines.
    const line = (key: string): string => {
      const text = entry[key];
      if (typeof text !== "string" || !text.trim() || text.length > 500 || /[\p{Cc}\u2028\u2029]/u.test(text)) return wrong("needs one line of at most 500 characters in " + key);
      return text;
    };
    const list = (key: string, normalize: (text: string) => string | null, what: string): string[] => {
      if (!Object.hasOwn(entry, key)) return [];
      const items = entry[key];
      if (!Array.isArray(items) || !items.length) return wrong("needs a non-empty list in " + key + " or no such key");
      return items.map((item: unknown) => (typeof item === "string" ? normalize(item) : null) ?? wrong(key + " may only hold " + what));
    };
    const hold: Hold = {
      reason: line("reason"),
      createdAt: isTimestamp(entry.createdAt) ? entry.createdAt : wrong("needs a UTC time such as 2026-01-31T12:00:00Z in createdAt"),
      ...(Object.hasOwn(entry, "ownerNote") ? { ownerNote: line("ownerNote") } : {}),
      commits: list("commits", text => SHA.test(text.toLowerCase()) ? text.toLowerCase() : null, "full 40-character commit SHAs"),
      versions: list("versions", normalizeVersion, "release versions such as 2.1.0 or 2.1.0-preview.20260131.1"),
      tags: list("tags", text => text.startsWith("v") && normalizeVersion(text) ? text : null, "release tags such as v2.1.0"),
    };
    if (!hold.commits.length && !hold.versions.length && !hold.tags.length) return wrong("names no commit, version or tag");
    return hold;
  });
}

function regularFile(path: string, label: string, missing: string, unreadable: string): Buffer {
  try {
    if (!lstatSync(path).isFile()) throw new PromotionError(unreadable, label + " is not a regular file");
    return readFileSync(path);
  } catch (error) {
    if (error instanceof PromotionError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw code === "ENOENT" ? new PromotionError(missing, label + " does not exist")
      : new PromotionError(unreadable, label + " cannot be read (" + (code ?? "unknown error") + ")");
  }
}
export function readHoldFile(path: string): Read<Hold[]> {
  return read("hold_unreadable", () => parseHolds(regularFile(path, HOLD_PATH, "hold_missing", "hold_unreadable")));
}
/** The hold file of a branch, so that a hold counts although the running checkout is older. */
export function readHoldRef(git: Git, ref: string): Read<Hold[]> {
  return read("hold_unreadable", () => {
    // For a folder git lists the files in it.
    const entries = git.entries(git.commit(ref), [HOLD_PATH]), entry = entries.find(item => item.path === HOLD_PATH);
    if (!entries.length) throw new PromotionError("hold_missing", HOLD_PATH + " does not exist in " + ref);
    if (entry?.type !== "blob" || entry.mode !== "100644") throw new PromotionError("hold_unreadable", HOLD_PATH + " in " + ref + " is not a regular file");
    return parseHolds(git.blob(entry.sha));
  });
}
/** The hold file of dev as it is now. After a failed fetch it counts as unreadable: an older copy must not decide. */
export function readHoldDev(git: Git): Read<Hold[]> {
  const fetched = git.run(["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/dev:" + DEV_REF], { allowFailure: true });
  return fetched.ok ? readHoldRef(git, DEV_REF)
    : { ok: false, problem: { code: "hold_unreadable", message: HOLD_PATH + " cannot be read, because dev cannot be fetched" } };
}

/** SHA-256 of every tracked dependency lockfile of a commit, sorted by path. */
export function lockfileDigests(git: Git, commit: string): Lockfiles {
  if (!SHA.test(commit) || git.commit(commit) !== commit) throw new PromotionError("candidate_unreadable", commit + " is not a commit");
  const found = git.entries(commit).filter(entry => LOCKFILE_NAME.test(entry.path.slice(entry.path.lastIndexOf("/") + 1)));
  for (const path of REQUIRED_LOCKFILES) {
    if (!found.some(entry => entry.path === path)) throw new PromotionError("lockfile_missing", commit + " has no " + path);
  }
  const out: Lockfiles = {};
  for (const { path, type, mode, sha } of found.sort((a, b) => a.path < b.path ? -1 : 1)) {
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) throw new PromotionError("lockfile_unreadable", path + " in " + commit + " is not a regular file");
    out[path] = createHash("sha256").update(git.blob(sha)).digest("hex");
  }
  return out;
}

export function previewEvidence(version: string, commit: string, lockfiles: Lockfiles): PreviewEvidence {
  return { schemaVersion: 1, kind: EVIDENCE_KIND, version, tag: "v" + version, commit, lockfiles };
}
/** The same input gives the same bytes: a repeated run must match the digest of an asset that is already attached. */
export const evidenceText = (evidence: PreviewEvidence): string => JSON.stringify(evidence, null, 2) + "\n";

export function parseEvidence(bytes: Uint8Array): PreviewEvidence {
  const value = parseJson(bytes, "The preview evidence", "evidence_malformed");
  const invalid = (message: string): never => { throw new PromotionError("evidence_invalid", "The preview evidence " + message); };
  if (value.schemaVersion !== 1 || value.kind !== EVIDENCE_KIND) return invalid("has an unknown kind or schemaVersion");
  requireKeys(value, ["schemaVersion", "kind", "version", "tag", "commit", "lockfiles"], [], invalid);
  const { version, tag, commit, lockfiles } = value;
  if (typeof version !== "string" || !VERSION.test(version) || !version.includes("-preview.")) return invalid("does not name a preview version");
  if (tag !== "v" + version) return invalid("has a tag that does not belong to its version");
  if (typeof commit !== "string" || !SHA.test(commit)) return invalid("does not name a full commit SHA");
  if (!isObject(lockfiles) || !Object.keys(lockfiles).length) return invalid("lists no lockfiles");
  for (const [path, digest] of Object.entries(lockfiles)) {
    if (typeof digest !== "string" || !DIGEST.test(digest)) return invalid("has no SHA-256 digest for " + JSON.stringify(path));
  }
  return previewEvidence(version, commit, lockfiles as Lockfiles);
}
export function readEvidenceFile(path: string): Read<PreviewEvidence> {
  return read("evidence_unreadable", () => parseEvidence(regularFile(path, "The preview evidence", "evidence_missing", "evidence_unreadable")));
}

export type Gh = (args: string[]) => Promise<Buffer>;
/** gh takes its login from the environment. Its stderr can contain credentials and is never printed. */
export const runGh: Gh = async args => {
  const invocation = commandInvocation("gh", args);
  const child = Bun.spawn([invocation.file, ...invocation.args], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 60_000,
    ...(invocation.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).arrayBuffer()]);
  if (exitCode !== 0) throw new Error("gh exited with " + exitCode);
  return Buffer.from(stdout);
};

async function fromGitHub(gh: Gh, repository: string, path: string, options: string[], code: string, what: string): Promise<Buffer> {
  try { return await gh(["api", "repos/" + repository + "/" + path, "--hostname", "github.com", ...options]); }
  catch (error) { throw new PromotionError(code, "Cannot read " + what + " from GitHub: " + (error instanceof Error ? error.message : String(error))); }
}

/** The hold file as GitHub's dev has it now. */
export async function readHoldGitHub(gh: Gh, repository: string): Promise<Read<Hold[]>> {
  try {
    const bytes = await fromGitHub(gh, repository, "contents/" + HOLD_PATH + "?ref=dev", ["-H", "Accept:application/vnd.github.raw+json"], "hold_unreadable", HOLD_PATH);
    return read("hold_unreadable", () => parseHolds(bytes));
  } catch (error) { return read("hold_unreadable", () => { throw error; }); }
}

/**
 * The evidence attached to the published preview release of exactly this commit. release.yml attaches it only after
 * the whole bundle was verified, and publishes the release only after that. From then on GitHub keeps it immutable.
 */
export async function readEvidenceGitHub(gh: Gh, repository: string, commit: string): Promise<Read<PreviewEvidence>> {
  try {
    const refs = (await fromGitHub(gh, repository, "git/matching-refs/tags/v?per_page=100", ["--paginate", "--jq", ".[]"], "evidence_unreadable", "the release tags"))
      .toString().split("\n").filter(Boolean).map(line => JSON.parse(line) as { ref?: unknown; object?: { type?: unknown; sha?: unknown } });
    const previews = refs.filter(ref => ref.object?.type === "commit" && ref.object.sha === commit && typeof ref.ref === "string")
      .map(ref => (ref.ref as string).slice("refs/tags/v".length)).filter(version => VERSION.test(version) && version.includes("-preview."));
    const version = previews.sort(compareVersions).at(-1);
    if (!version) throw new PromotionError("evidence_missing", "No preview release was made from commit " + commit + ". Release it as a preview first");
    const tag = "v" + version;
    const release = JSON.parse((await fromGitHub(gh, repository, "releases/tags/" + tag, [], "evidence_unreadable", "the release " + tag)).toString()) as JsonObject;
    if (release.tag_name !== tag || release.draft !== false || release.prerelease !== true || !Array.isArray(release.assets)) {
      throw new PromotionError("evidence_invalid", tag + " is not a published preview release");
    }
    const assets = (release.assets as JsonObject[]).filter(asset => asset?.name === EVIDENCE_ASSET);
    if (!assets.length) throw new PromotionError("evidence_missing", "The release " + tag + " has no " + EVIDENCE_ASSET + ". Release a newer commit as a preview first");
    const { id, state, size, digest } = assets[0]!;
    if (assets.length !== 1 || state !== "uploaded" || !Number.isSafeInteger(id) || !(Number(size) <= MAX_JSON_BYTES)) {
      throw new PromotionError("evidence_invalid", EVIDENCE_ASSET + " of " + tag + " is not a complete upload");
    }
    const bytes = await fromGitHub(gh, repository, "releases/assets/" + String(id), ["-H", "Accept:application/octet-stream"], "evidence_unreadable", EVIDENCE_ASSET + " of " + tag);
    if (digest !== "sha256:" + createHash("sha256").update(bytes).digest("hex")) {
      throw new PromotionError("evidence_invalid", EVIDENCE_ASSET + " of " + tag + " does not have the digest that GitHub recorded");
    }
    const evidence = parseEvidence(bytes);
    if (evidence.tag !== tag) throw new PromotionError("evidence_invalid", EVIDENCE_ASSET + " of " + tag + " belongs to " + evidence.tag);
    return { ok: true, value: evidence };
  } catch (error) { return read("evidence_unreadable", () => { throw error; }); }
}

function holdProblems(holds: readonly Hold[], commit: string | null, versions: readonly string[]): Problem[] {
  return holds.flatMap(hold => {
    const named = [
      ...(commit !== null && hold.commits.includes(commit) ? ["commit " + commit] : []),
      ...versions.flatMap(version => [
        ...(hold.versions.includes(version) ? ["version " + version] : []),
        ...(hold.tags.includes("v" + version) ? ["tag v" + version] : []),
      ]),
    ];
    if (!named.length) return [];
    const note = hold.ownerNote === undefined ? "" : " (" + hold.ownerNote + ")";
    return [{ code: "held", message: named.join(", ") + " is on hold since " + hold.createdAt + ": " + hold.reason + note }];
  });
}

function lockfileProblems(candidate: Lockfiles, preview: Lockfiles): Problem[] {
  return [...new Set([...Object.keys(candidate), ...Object.keys(preview)])].sort().flatMap(path => {
    const now = Object.hasOwn(candidate, path) ? candidate[path] : undefined, tested = Object.hasOwn(preview, path) ? preview[path] : undefined;
    if (now === tested) return [];
    const message = tested === undefined ? path + " is not in the evidence of the preview"
      : now === undefined ? path + " was in the preview and is not in the candidate"
      : path + " differs from the preview (sha256 " + now + ", tested " + tested + ")";
    return [{ code: "lockfile_mismatch", message }];
  });
}

/**
 * The decision itself. version may be null only where the release version is not derived yet (scripts/release.ts).
 * lockfiles may be null only for a preview that writes no evidence: nothing is compared then. For a stable release
 * null is a refusal.
 */
export function evaluatePromotion(input: {
  channel: Channel; commit: string; version: string | null; holds: Read<Hold[]>; lockfiles: Read<Lockfiles> | null; evidence: Read<PreviewEvidence>;
}): PromotionReport {
  const { channel, commit, version, holds, lockfiles, evidence } = input;
  const problems: Problem[] = [], warnings: Problem[] = [];
  const own = version === null ? [] : [version];
  if (lockfiles && !lockfiles.ok) problems.push(lockfiles.problem);
  if (channel === "preview") {
    if (!holds.ok) warnings.push({ code: holds.problem.code, message: holds.problem.message + ". A stable release is refused until this is repaired" });
    else {
      problems.push(...holdProblems(holds.value, null, own));
      // Such a hold is about the stable release that would follow, which can use the core version of this preview.
      const later = holdProblems(holds.value, commit, own.map(value => value.slice(0, value.indexOf("-"))));
      warnings.push(...later.map(({ message }) => ({ code: "held_for_stable", message: message + ". The hold does not stop this preview" })));
    }
  } else {
    if (!lockfiles) problems.push({ code: "lockfile_unreadable", message: "The lockfiles of the candidate were not read" });
    if (!evidence.ok) problems.push(evidence.problem);
    if (!holds.ok) problems.push(holds.problem);
    else problems.push(...holdProblems(holds.value, commit, evidence.ok ? [...own, evidence.value.version] : own));
    if (evidence.ok && evidence.value.commit !== commit) {
      problems.push({ code: "commit_mismatch", message: "The preview " + evidence.value.tag + " tested commit " + evidence.value.commit + " and the candidate is " + commit });
    }
    if (evidence.ok && lockfiles?.ok) problems.push(...lockfileProblems(lockfiles.value, evidence.value.lockfiles));
  }
  return {
    ok: problems.length === 0, channel,
    candidate: { commit, version, tag: version === null ? null : "v" + version },
    preview: channel === "stable" && evidence.ok ? { version: evidence.value.version, tag: evidence.value.tag, commit: evidence.value.commit } : null,
    lockfiles: lockfiles?.ok ? lockfiles.value : null, problems, warnings,
  };
}

export const readLockfiles = (git: Git, commit: string): Read<Lockfiles> => read("lockfile_unreadable", () => lockfileDigests(git, commit));

/** What scripts/release.ts asks before it dispatches a stable release. The workflow derives the version and asks again. */
export async function checkStableOnGitHub(git: Git, commit: string, gh: Gh = runGh, repository = RELEASE_REPOSITORY): Promise<PromotionReport> {
  const evidence = await readEvidenceGitHub(gh, repository, commit);
  const lockfiles = readLockfiles(git, commit);
  // Last, so that a hold merged during the other requests counts.
  const holds = await readHoldGitHub(gh, repository);
  return evaluatePromotion({ channel: "stable", commit, version: null, holds, lockfiles, evidence });
}

const usage = "bun scripts/release-promotion-check.ts --channel stable|preview --commit <full sha> --version <version> [--tag v<version>]"
  + " [--repo-root <dir>] [--hold-file <path> | --hold-ref <git ref> | --hold-from-dev] [--preview-evidence <path> | --preview-release]"
  + " [--repository <owner/name>] [--manifest-out <path>] [--json]";

async function main(argv: string[]): Promise<void> {
  const text = { type: "string" } as const, flag = { type: "boolean" } as const;
  const { values } = parseArgs({ args: argv, options: {
    channel: text, commit: text, version: text, tag: text, "repo-root": text, "hold-file": text, "hold-ref": text, "hold-from-dev": flag,
    "preview-evidence": text, "preview-release": flag, repository: text, "manifest-out": text, json: flag,
  } });
  const { channel, commit } = values;
  if (channel !== "stable" && channel !== "preview") throw new UsageError("--channel must be stable or preview");
  if (!commit || !SHA.test(commit)) throw new UsageError("--commit needs a full 40-character commit SHA");
  const version = normalizeVersion(values.version ?? values.tag ?? "");
  if (!version) throw new UsageError("--version or --tag needs a release version");
  if (values.tag !== undefined && values.tag !== "v" + version) throw new UsageError("--tag must be v" + version);
  if (version.includes("-") !== (channel === "preview")) throw new UsageError(version + " is not a " + channel + " version");
  if ([values["hold-file"], values["hold-ref"], values["hold-from-dev"]].filter(value => value !== undefined).length > 1) {
    throw new UsageError("use one of --hold-file, --hold-ref and --hold-from-dev");
  }
  if (values["preview-evidence"] !== undefined && values["preview-release"]) throw new UsageError("use --preview-evidence or --preview-release");
  if (values["manifest-out"] !== undefined && channel !== "preview") throw new UsageError("--manifest-out is for a preview");
  const repository = values.repository ?? process.env.GITHUB_REPOSITORY ?? RELEASE_REPOSITORY;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new UsageError("--repository must be owner/name");

  const root = resolve(values["repo-root"] ?? ".");
  const git = Git.checkout(root);
  // A preview that npm already has must not depend on the source commit being available here.
  const lockfiles = channel === "stable" || values["manifest-out"] !== undefined ? readLockfiles(git, commit) : null;
  const evidence: Read<PreviewEvidence> = channel === "stable" && values["preview-release"] ? await readEvidenceGitHub(runGh, repository, commit)
    : channel === "stable" && values["preview-evidence"] !== undefined ? readEvidenceFile(resolve(values["preview-evidence"]))
    : { ok: false, problem: { code: "evidence_missing", message: "A stable release needs --preview-evidence or --preview-release" } };
  // Last: the requests for the evidence take time, and a hold merged meanwhile has to count.
  const holds = values["hold-from-dev"] ? readHoldDev(git)
    : values["hold-ref"] !== undefined ? readHoldRef(git, values["hold-ref"]) : readHoldFile(resolve(values["hold-file"] ?? join(root, HOLD_PATH)));
  const report = evaluatePromotion({ channel, commit, version, holds, lockfiles, evidence });

  if (report.ok && values["manifest-out"] !== undefined) {
    const target = resolve(values["manifest-out"]), temporary = target + "." + process.pid + ".tmp";
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temporary, evidenceText(previewEvidence(version, commit, report.lockfiles!)));
    renameSync(temporary, target);
  }
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    const actions = process.env.GITHUB_ACTIONS === "true";
    const line = (message: string): string => message.replace(/\p{Cc}+/gu, " ");
    for (const { message } of report.warnings) console.log((actions ? "::warning::" : "warning: ") + line(message));
    for (const { message } of report.problems) console.log((actions ? "::error::" : "refused: ") + line(message));
    const subject = "v" + version + " at " + commit;
    if (!report.ok) console.log("Release promotion check refused " + subject + " (" + report.problems.length + " problem(s)).");
    else console.log("Release promotion check passed for " + subject + (report.preview ? ", tested as " + report.preview.tag : "")
      + (report.lockfiles ? " with " + Object.keys(report.lockfiles).length + " lockfiles" : "") + ".");
  }
  if (!report.ok) process.exitCode = 1;
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    const wrongArguments = error instanceof UsageError || (error instanceof TypeError && String((error as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS"));
    console.error("Release promotion check: " + (error instanceof Error ? error.message : String(error)));
    if (wrongArguments) console.error("Usage: " + usage);
    process.exitCode = wrongArguments ? 2 : 1;
  });
}
