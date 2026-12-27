/**
 * Parts of goat2 that still live as copies in the native/ocx-* crates.
 *
 * Whole crates belong in native/goat2. A partial copy is allowed only while its crate cannot be imported:
 * its first line says where it comes from, nothing outside its own crate can reach it, and
 * partial-copies.json lists it.
 */
import type { Git } from "./git";
import { FamilyError, isWithin, type FamilyLock } from "./lock";
import { moduleVisibility, pathAttributes, publicReexports } from "./rust-source";

export const COPIES_FILE = "scripts/family/partial-copies.json";
/** The first line of a copy. "Copy" stands for a whole file, "Trimmed copy" for a part of one. */
export const COPY_HEADER = /^\/\/ (Trimmed copy|Copy) of goat-si\/goat@([0-9a-f]{40}) ([A-Za-z0-9_./-]+\.rs)(?: \(MIT\))?\.?$/;

interface Copy { path: string; commit: string; source: string }
interface CopyList {
  /** Rust files with the header. */
  copies: Copy[];
  /** Data files, which cannot carry a header. sha is the blob ID, the same here and upstream. */
  data: (Copy & { sha: string })[];
  /** Rust files that name goat2 and are not copies. */
  mentions: { path: string; reason: string }[];
}

export function parseCopies(text: string): CopyList {
  const raw = JSON.parse(text) as Partial<CopyList> & { format?: unknown };
  const strings = (items: unknown, keys: string[]): boolean => Array.isArray(items) && items.every(item => keys.every(key => typeof item?.[key] === "string" && item[key] !== ""));
  if (raw.format !== 1 || !strings(raw.copies, ["path", "commit", "source"]) || !strings(raw.data, ["path", "commit", "source", "sha"]) || !strings(raw.mentions, ["path", "reason"])) {
    throw new FamilyError(COPIES_FILE + " is not a valid list");
  }
  return raw as CopyList;
}

/** Consecutive lines that count as copied text, after comments, imports and short lines are left out. */
const RUN = 8;
const codeLines = (text: string): string[] => text.split("\n").map(line => line.trim())
  .filter(line => line.length > 3 && !line.startsWith("//") && !line.startsWith("use ") && !line.startsWith("#["));
function runs(text: string): string[] {
  const lines = codeLines(text);
  return lines.slice(0, Math.max(0, lines.length - RUN + 1)).map((_, at) => lines.slice(at, at + RUN).join("\n"));
}

export function copyProblems(files: ReadonlyMap<string, string>, blobIds: ReadonlyMap<string, string>, list: CopyList, family: ReadonlyMap<string, string>, lock: FamilyLock): string[] {
  const problems: string[] = [];
  const copies = new Map(list.copies.map(item => [item.path, item]));
  const mentions = new Set(list.mentions.map(item => item.path));
  // Using an imported crate is what a wrapper is for, so its name alone says nothing about copied code.
  const imported = lock.trees.map(tree => tree.path.split("/").at(-1)!).flatMap(name => [name, name.replaceAll("-", "_")]);
  const namesProject = (text: string): boolean => /goat/i.test(imported.reduce((rest, name) => rest.replaceAll(name, ""), text));
  const familyRuns = new Map<string, string>();
  for (const [path, text] of family) for (const run of runs(text)) if (!familyRuns.has(run)) familyRuns.set(run, path);
  for (const [path, text] of files) {
    if (!path.endsWith(".rs")) continue;
    const header = COPY_HEADER.exec(text.split(/\r?\n/, 1)[0]!);
    if (header) {
      const [, , commit, source] = header;
      const listed = copies.get(path);
      if (!listed) problems.push(path + " is a copy of " + source + " that " + COPIES_FILE + " does not list");
      else if (listed.commit !== commit || listed.source !== source) problems.push(path + " names another commit or source than " + COPIES_FILE);
      if (lock.trees.some(tree => isWithin(source!, tree.path))) problems.push(path + " copies " + source + ", which native/goat2 has. Use the crate");
      const open = reachable(path, files);
      if (open) problems.push(path + " " + open + ". A copy must stay inside its crate (pub(crate) or a private module)");
      continue;
    }
    if (namesProject(text) && !mentions.has(path)) {
      problems.push(path + " names goat2 without a copy header on line 1. Mark it (// Trimmed copy of goat-si/goat@<commit> <file>.), or list it under mentions in " + COPIES_FILE + " when it holds no goat2 code");
    }
    const shared = runs(text).find(run => familyRuns.has(run));
    if (shared !== undefined) problems.push(path + " repeats code of native/goat2/" + familyRuns.get(shared) + " without a copy header on line 1");
  }
  for (const { path } of list.copies) if (!COPY_HEADER.test((files.get(path) ?? "").split(/\r?\n/, 1)[0]!)) problems.push(COPIES_FILE + " lists " + path + ", which has no copy header on line 1");
  for (const { path, sha } of list.data) if (blobIds.get(path) !== sha) problems.push(COPIES_FILE + " lists " + path + " with another content");
  for (const { path } of list.mentions) if (!namesProject(files.get(path) ?? "")) problems.push(COPIES_FILE + " lists " + path + " under mentions, but it does not name goat2");
  return problems;
}

/** Why code outside the crate can reach a module file, or null when no declaration or re-export does. */
function reachable(path: string, files: ReadonlyMap<string, string>): string | null {
  const match = /^(native\/[^/]+)\/src\/(?!bin\/)([^/]+?)(?:\.rs)?(?:\/|$)/.exec(path);
  const root = match ? files.get(match[1] + "/src/lib.rs") : undefined;
  if (!match || root === undefined) return "is not a module of a library crate";
  const name = match[2]!;
  const visibility = moduleVisibility(root, name);
  if (visibility === null) return "is not declared in " + match[1] + "/src/lib.rs";
  if (visibility === "pub") return "is in the public module " + name;
  const modules = [...files].filter(([file]) => file.endsWith(".rs") && file.startsWith(match[1] + "/src/")).map(([file, text]) => ({
    file, top: file.slice(match[1]!.length + 5).split("/")[0]!.replace(/\.rs$/, ""), text, names: publicReexports(text),
  })).filter(module => module.top !== "bin");
  // A private module that repeats the names passes them on. Follow that until the crate root or a public one.
  const passing = new Set([name]);
  for (let size = 0; size !== passing.size;) {
    size = passing.size;
    for (const { file, top, text, names } of modules) {
      if (top !== name && pathAttributes(file, text).includes(path)) return "is declared a second time by a #[path] in " + file;
      if (passing.has(top) || ![...passing].some(item => names.has(item))) continue;
      if (top === "lib" || moduleVisibility(root, top) === "pub") return "is made public again by a pub use or pub type in " + file;
      passing.add(top);
    }
  }
  return null;
}

/** Runs the copy rules on a commit or tree of this repository. */
export function checkCopies(git: Git, treeish: string, family: ReadonlyMap<string, string>, lock: FamilyLock): string[] {
  const text = git.blobOrNull(treeish + ":" + COPIES_FILE);
  if (!text) return [COPIES_FILE + " is missing"];
  const entries = git.entries(treeish, ["native"]).filter(entry => /^native\/ocx-[^/]+\//.test(entry.path) && entry.type === "blob");
  const list = parseCopies(text.toString());
  const sources = entries.filter(entry => entry.path.endsWith(".rs"));
  const blobs = git.blobs(sources.map(entry => entry.sha));
  return copyProblems(new Map(sources.map(entry => [entry.path, blobs.get(entry.sha)!.toString()])), new Map(entries.map(entry => [entry.path, entry.sha])), list, family, lock);
}
