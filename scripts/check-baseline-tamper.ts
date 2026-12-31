import { lstatSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { baseFiles, git, resolveCommit, workingPaths } from "./lib/repo-snapshot";

export const RATCHETS_FILE = "scripts/ratchets.json";
export const RATCHET_POLICY = {
  "test-files-total": "advisory",
  "test-lines-total": "advisory",
  "test-files-over-800": "hard",
  "test-files-over-1000": "hard",
  "prod-files-over-500-sloc": "hard",
  "prod-comment-lines-total": "advisory",
  "repo-comment-lines-total": "advisory",
  "prod-comment-blocks-over-4-lines": "hard",
  "bare-issue-ref-comments": "hard",
  "wave-archaeology-and-permission-slip-comments": "hard",
  "ascii-divider-comments": "hard",
  "prod-as-any": "hard",
  "suppression-without-reason": "hard",
  "arch-exceptions-total": "hard",
} as const satisfies Record<string, "advisory" | "hard">;
type RatchetName = keyof typeof RATCHET_POLICY;
export const RATCHET_NAMES = Object.keys(RATCHET_POLICY) as readonly RatchetName[];

const FILE_SIZE_BASELINE = "tests/fixtures/file-size-baseline.json";
const SURFACES = ["prod", "scripts", "tests", "rust", "css", "other"] as const;
type Surface = (typeof SURFACES)[number];
const ENFORCED_SURFACE_CAPS: Record<Surface, number> = {
  prod: 500,
  scripts: 600,
  tests: 800,
  rust: 1000,
  css: 800,
  other: 2000,
};
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".cjs", ".mjs", ".mts", ".cts"]);

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

function surfaceFor(rawPath: string): Surface {
  const path = normalizePath(rawPath);
  const ext = extname(path);
  if (ext === ".rs") return "rust";
  if ((path.startsWith("src/") || path.startsWith("gui/src/")) && CODE_EXTENSIONS.has(ext)) return "prod";
  if (path.startsWith("gui/src/") && ext === ".css") return "css";
  if ((path.startsWith("scripts/") || path.startsWith(".github/scripts/")) && CODE_EXTENSIONS.has(ext)) return "scripts";
  if ((path.startsWith("tests/") || path.startsWith("gui/tests/")) && CODE_EXTENSIONS.has(ext)) return "tests";
  return "other";
}

function isBaseline(path: string): boolean {
  return path === "scripts/arch/exceptions.json" || path === "scripts/arch/source-oracle-allowlist.json" ||
    (!path.startsWith("devlog/") && /(?:^|[/_.-])(?:baselines?|ratchets?)(?:[/._-].*)?\.json$/i.test(path));
}

type Value = string | number | boolean | null | Value[] | { [key: string]: Value };

function parse(text: string, path: string): Value {
  let value: Value;
  try {
    value = JSON.parse(text, (_, item) => {
      if (typeof item === "number" && (!Number.isFinite(item) || Math.abs(item) > Number.MAX_SAFE_INTEGER)) {
        throw new Error("Invalid numeric limit");
      }
      return item;
    });
  } catch {
    throw new Error("Invalid baseline JSON in " + path);
  }
  if (value === null || typeof value !== "object") throw new Error("Expected an object or array in " + path);
  return value;
}

export function validateRatchets(value: Value): { version: 1; ratchets: Record<RatchetName, number> } {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1 ||
      Object.keys(value).length !== 2 || !value.ratchets || typeof value.ratchets !== "object" ||
      Array.isArray(value.ratchets)) {
    throw new Error(`Invalid ${RATCHETS_FILE}: expected { version: 1, ratchets: { ... } }`);
  }
  const counts = value.ratchets;
  for (const name of RATCHET_NAMES) {
    const count = counts[name];
    if (!Object.hasOwn(counts, name) || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Invalid ${RATCHETS_FILE}: missing or invalid ratchet "${name}"`);
    }
  }
  if (Object.keys(counts).length !== RATCHET_NAMES.length) throw new Error(`Unknown ratchet in ${RATCHETS_FILE}`);
  return { version: 1, ratchets: counts as Record<RatchetName, number> };
}

function checkRatchetCaps(prior: Value | undefined, after: Value): void {
  const next = validateRatchets(after).ratchets;
  if (prior === undefined) return;
  const previous = validateRatchets(prior).ratchets;
  for (const name of RATCHET_NAMES) {
    if (RATCHET_POLICY[name] !== "advisory" && next[name] > previous[name]) {
      throw new Error(`${RATCHETS_FILE}.ratchets.${name} increased from ${previous[name]} to ${next[name]}`);
    }
  }
}

function fileCaps(value: Value): Record<string, number> {
  const files = value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "files")
    ? value.files
    : undefined;
  if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("Expected numeric file-size caps");
  const caps = Object.create(null) as Record<string, number>;
  for (const [name, cap] of Object.entries(files)) {
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0) throw new Error("Expected numeric file-size caps");
    caps[name] = cap;
  }
  return caps;
}

function isV2(value: Value): value is { [key: string]: Value } {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.hasOwn(value, "version") && value.version === 2;
}

function v2Caps(value: Value): Record<Surface, number> | undefined {
  if (!isV2(value) || !Object.hasOwn(value, "caps")) return undefined;
  const caps = value.caps;
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) return undefined;
  const result = Object.create(null) as Record<Surface, number>;
  for (const surface of SURFACES) {
    if (!Object.hasOwn(caps, surface)) return undefined;
    const cap = caps[surface];
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0) return undefined;
    result[surface] = cap;
  }
  return result;
}

function exemptPaths(value: Value): Set<string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "exempt")) return undefined;
  const exempt = value.exempt;
  if (!Array.isArray(exempt)) return undefined;
  const paths = new Set<string>();
  for (const entry of exempt) {
    if (typeof entry !== "string") return undefined;
    paths.add(normalizePath(entry));
  }
  return paths;
}

function canRetireFileCap(
  name: string,
  priorCap: number,
  priorCaps: Record<Surface, number> | undefined,
  afterCaps: Record<Surface, number> | undefined,
  afterExempt: Set<string> | undefined,
): boolean {
  if (!priorCaps || !afterCaps || !afterExempt) return false;
  const normalized = normalizePath(name);
  if (afterExempt.has(normalized)) return false;
  const surface = surfaceFor(normalized);
  return priorCap > Math.max(ENFORCED_SURFACE_CAPS[surface], priorCaps[surface], afterCaps[surface]);
}

function checkFileSizeRetirements(prior: Value | undefined, after: Value, inventory: Set<string>): void {
  const files = fileCaps(after);
  if (prior === undefined) return;
  const priorFiles = fileCaps(prior);
  const priorCaps = v2Caps(prior);
  const afterCaps = v2Caps(after);
  const afterExempt = exemptPaths(after);
  for (const [name, priorCap] of Object.entries(priorFiles)) {
    if (Object.hasOwn(files, name)) continue;
    if (!inventory.has(name) && !inventory.has(normalizePath(name))) continue;
    if (!canRetireFileCap(name, priorCap, priorCaps, afterCaps, afterExempt)) {
      throw new Error("Removed live file-size cap: " + name);
    }
  }
}

/** Named entries may disappear or tighten. Numeric arrays hold positional limits. */
function violation(before: Value, after: Value, key: string): string | undefined {
  if (before === after) return;
  if (typeof before === "number" && typeof after === "number" && after < before) return;
  if (Array.isArray(before) && Array.isArray(after)) {
    if (after.length > before.length) return key + " grew from " + before.length + " to " + after.length;
    const remaining = [...before];
    for (const [index, entry] of after.entries()) {
      if (typeof entry === "number") {
        const error = violation(before[index], entry, key + "[" + index + "]");
        if (error) return error;
        continue;
      }
      let match = remaining.indexOf(entry);
      if (match < 0 && typeof entry === "object" && entry !== null) {
        match = remaining.findIndex(prior => !violation(prior, entry, key));
      }
      if (match < 0) return key + "[" + index + "] added or widened an entry";
      remaining.splice(match, 1);
    }
    return;
  }
  if (before && after && typeof before === "object" && typeof after === "object" &&
      !Array.isArray(before) && !Array.isArray(after)) {
    for (const name of ["version", "schemaVersion", "caps", "exceptions", "files", "exempt", "cyclic"]) {
      if (Object.hasOwn(before, name) && !Object.hasOwn(after, name)) return key + "." + name + " is missing";
    }
    for (const [name, value] of Object.entries(after)) {
      const field = key + "." + name;
      if (!Object.hasOwn(before, name)) return field + " is a new entry";
      if ((name === "version" || name === "schemaVersion") && before[name] !== value) return field + " changed";
      const error = violation(before[name], value, field);
      if (error) return error;
    }
    return;
  }
  return key + " increased or changed type or identity";
}

function resolveBase(root: string, ref: string | undefined, remote: string | undefined, allowNew: boolean): string | undefined {
  if (ref !== undefined) {
    const base = resolveCommit(root, ref);
    if (!base) throw new Error("Cannot resolve --base");
    return base;
  }
  const parent = resolveCommit(root, "HEAD^1");
  if (parent) return parent;
  if (remote) {
    git(root, "check-ref-format", "refs/heads/" + remote);
    const base = resolveCommit(root, "refs/remotes/origin/" + remote);
    if (base && base !== resolveCommit(root, "HEAD")) return base;
  }
  // A shallow boundary looks like a root to rev-list. Check the commit object itself.
  if (allowNew && (!resolveCommit(root, "HEAD") ||
      !/^parent /m.test(git(root, "cat-file", "commit", "HEAD").split("\n\n", 1)[0]))) return;
  throw new Error("Baseline comparison requires HEAD^1 or a fetched origin base branch. Fetch the base and retry.");
}

export function checkBaselines(root: string, args: string[], remote = process.env.GITHUB_BASE_REF): void {
  const { values } = parseArgs({ args, options: { base: { type: "string" }, "allow-new-baseline": { type: "boolean" } } });
  const allowNew = values["allow-new-baseline"] === true;
  const ref = resolveBase(root, values.base, remote, allowNew);
  const commit = ref ?? resolveCommit(root, "HEAD");
  const before = commit ? baseFiles(root, commit, isBaseline) : new Map<string, string>();
  const inventory = new Set(workingPaths(root));
  const paths = new Set([...before.keys(), ...[...inventory].filter(isBaseline)]);
  let created = ref ? 0 : before.size;
  for (const path of paths) {
    const file = join(root, path);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("Missing or irregular baseline: " + path);
    const after = parse(readFileSync(file, "utf8"), path);
    const previous = before.get(path);
    const prior = previous === undefined ? undefined : parse(previous, path);
    if (path === RATCHETS_FILE) {
      checkRatchetCaps(prior, after);
      if (prior !== undefined) continue;
    }
    if (path === FILE_SIZE_BASELINE) checkFileSizeRetirements(prior, after, inventory);
    if (prior === undefined) {
      if (path === FILE_SIZE_BASELINE && isV2(after) && !v2Caps(after)) {
        throw new Error("Incomplete or invalid v2 file-size caps");
      }
      if (!allowNew) throw new Error("Initial creation requires --allow-new-baseline: " + path);
      created++;
      continue;
    }
    const error = violation(prior, after, path);
    if (error) throw new Error(error);
    if (path === FILE_SIZE_BASELINE && (v2Caps(prior) || isV2(after)) && !v2Caps(after)) {
      throw new Error("Incomplete or invalid v2 file-size caps");
    }
  }
  if (allowNew && !created) throw new Error("--allow-new-baseline requires an initial baseline creation");
  console.log("check:baseline-tamper passed for " + paths.size + " baselines");
}

if (import.meta.main) {
  try {
    checkBaselines(resolve(import.meta.dir, ".."), process.argv.slice(2));
  } catch (error) {
    console.error("check:baseline-tamper:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
