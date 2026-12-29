import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { baseFiles, git, resolveCommit, workingPaths } from "./lib/repo-snapshot";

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

function fileCaps(value: Value): Record<string, Value> {
  const files = value && typeof value === "object" && !Array.isArray(value) && value.files;
  if (!files || typeof files !== "object" || Array.isArray(files) ||
      Object.values(files).some(cap => typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0)) {
    throw new Error("Expected numeric file-size caps");
  }
  return files;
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
    for (const name of ["version", "schemaVersion", "exceptions", "files", "exempt", "cyclic"]) {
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
    if (path === "tests/fixtures/file-size-baseline.json") {
      const files = fileCaps(after);
      for (const name of Object.keys(prior === undefined ? {} : fileCaps(prior))) {
        if (!Object.hasOwn(files, name) && inventory.has(name)) throw new Error("Removed live file-size cap: " + name);
      }
    }
    if (prior === undefined) {
      if (!allowNew) throw new Error("Initial creation requires --allow-new-baseline: " + path);
      created++;
      continue;
    }
    const error = violation(prior, after, path);
    if (error) throw new Error(error);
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
