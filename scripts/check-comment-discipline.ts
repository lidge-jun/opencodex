import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { git, isSource, sources } from "./lib/quality-sources";

type Row = { line: number; text: string; jsdoc: boolean };
type Block = { rows: Row[]; header: boolean };
type Issue = { path: string; line: number; rule: string };
type Hunk = { old: number; removed: number; start: number; added: number };

function blocks(path: string, source: string, warnings?: string[]): Block[] {
  const parsed = parseSync(path, source, { sourceType: "module" });
  if (parsed.errors.length) {
    const message = path + ": " + parsed.errors[0].message;
    if (!warnings) throw new Error(message);
    warnings.push(message);
  }
  const result: Block[] = [];
  let cursor = 0, line = 1;
  for (const token of parsed.comments) {
    const gap = source.slice(cursor, token.start);
    line += gap.split("\n").length - 1;
    const single = token.type === "Line";
    let block = result.at(-1);
    if (!block || !/^[ \t]*\r?\n[ \t]*$/.test(gap)) {
      block = { rows: [], header: result.length === 0 && !gap.trim() };
      result.push(block);
    }
    const jsdoc = !single && token.value.startsWith("*");
    const lines = token.value.split("\n");
    for (const [i, raw] of lines.entries()) {
      const text = (single ? raw : raw.replace(/^\s*\*+/, "")).trim();
      if (!single && !text && (i === 0 || i === lines.length - 1)) continue;
      block.rows.push({ line: line + i, text, jsdoc });
    }
    cursor = token.end;
    line += lines.length - 1;
  }
  return result;
}

function lengthExempt(block: Block): boolean {
  return block.rows.some(({ text }) => /^(?:SAFETY|INVARIANT|SECURITY):\s*\S/.test(text)
    || (block.header && /^(?:SPDX-License-Identifier:|Copyright\b|@license\b|Licensed under\b|MIT License\b)/i.test(text)));
}

const code = [
  /^(?:(?:export|declare)\s+)?(?:const|let|var)\s+[\w$[{][^;]*[=:]/,
  /^(?:if|for|while|switch|catch)\s*\(.*\)\s*(?:\{|.*;|$)/,
  /^(?:async\s+)?function\s*[\w$]*\s*\(|^(?:class|interface|enum)\s+\w+.*\{/,
  /^(?:return|throw|import|export)\b.*;$/,
  /^(?:import|export)\s+.*\bfrom\s+["']/,
  /^(?:return|throw)\s+(?:new\s+)?[\w$.]+\(.*\)$/,
  /^(?:await\s+|new\s+)?[\w$]+(?:\??\.[\w$]+)*\s*\(.*\)\s*;?$/,
  /^[\w$]+(?:\.[\w$]+)*\s*(?:=(?!=)|\+=|-=|\?\?=).+;$/,
];

function classify(text: string, typedDoc: boolean): string | undefined {
  if (/^(?:-{3,}|={3,}|_{3,}|\*{3,})/.test(text)) return "divider";
  if (/^(?:arrange|act|assert)(?:\s*[:./-].*)?$/i.test(text)) return "test-scaffolding";
  if (/\b(?:TODO|FIXME)\b/i.test(text)) {
    return /#\d+\b|https?:\/\/\S+/i.test(text) ? undefined : "unlinked-task";
  }
  if (/^\[?(?:#\d+\b|(?:wave|phase)\s+\d+|WP-\d+|audit\b)/i.test(text)) return "work-reference";
  if (/\b(?:kept for (?:backwards? )?compatibility|left (?:intact|unchanged)|intentionally (?:unchanged|preserved)|kept as[ -]is)\b/i.test(text)) {
    return "permission-slip";
  }
  if (typedDoc && /@(?:param|returns?)\s*\{[^}]+\}/.test(text)) return "redundant-jsdoc";
  if (code.some(pattern => pattern.test(text))) return "commented-code";
}

function findings(path: string, comments: Block[], added?: Set<Row>): Issue[] {
  const issues: Issue[] = [];
  for (const block of comments) {
    const rows = added ? block.rows.filter(row => added.has(row)) : block.rows;
    if (!rows.length) continue;
    if (block.rows.length > 4 && !lengthExempt(block)) {
      issues.push({ path, line: rows[0].line, rule: "long-block" });
    }
    for (const { line, text, jsdoc } of rows) {
      const rule = classify(text, jsdoc && /\.[cm]?tsx?$/i.test(path));
      if (rule) issues.push({ path, line, rule });
    }
  }
  return issues;
}

export function commentIssues(path: string, source: string): Issue[] {
  return findings(path, blocks(path, source));
}

function addedRows(current: Block[], old: Block[], hunks: Hunk[]): Set<Row> {
  const selected = new Set<Row>();
  const before = old.flatMap(block => block.rows);
  const after = current.flatMap(block => block.rows);
  for (const hunk of hunks) {
    const unchanged = new Map<string, number>();
    for (const row of before) {
      if (row.line < hunk.old || row.line >= hunk.old + hunk.removed) continue;
      const key = row.jsdoc + ":" + row.text;
      unchanged.set(key, (unchanged.get(key) ?? 0) + 1);
    }
    for (const row of after) {
      if (row.line < hunk.start || row.line >= hunk.start + hunk.added) continue;
      const key = row.jsdoc + ":" + row.text;
      const count = unchanged.get(key) ?? 0;
      if (count) unchanged.set(key, count - 1);
      else selected.add(row);
    }
  }
  return selected;
}

function* changes(root: string, base: string): Generator<{ path: string; oldBlob: string; hunks: Hunk[] }> {
  const ref = git(root, "rev-parse", "--verify", "--end-of-options", base + "^{commit}").trim();
  const diff = git(root, "diff", "--raw", "-z", "--no-abbrev", "--patch", "--unified=0", "--inter-hunk-context=0",
    "--no-color", "--no-ext-diff", "--no-textconv", "--find-renames", "--diff-filter=AMRT", ref, "--");
  if (!diff) return;
  // Git emits NUL-delimited raw records before patches, in the same order, even for quoted paths.
  const boundary = diff.indexOf("\0\0");
  const raw = diff.slice(0, boundary).split("\0");
  const patches = diff.slice(boundary + 2).split(/^diff --git /m).slice(1);
  let index = 0;
  for (const patch of patches) {
    const [, , oldBlob, , status] = raw[index++].split(" ");
    if (status.startsWith("R")) index++;
    const path = raw[index++];
    if (!isSource(path)) continue;
    const hunks: Hunk[] = [];
    for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const [, old, removed = "1", start, added = "1"] = match;
      if (+added) hunks.push({ old: +old, removed: +removed, start: +start, added: +added });
    }
    if (hunks.length) yield { path, oldBlob, hunks };
  }
  if (boundary < 0 || index !== raw.length) throw new Error("Cannot match git diff records to patches");
}

export function inspectComments(root: string, args: string[]) {
  const report = args[0] === "--report" && args.length === 1;
  if (args.length && !report && (args.length !== 2 || args[0] !== "--base" || !args[1])) {
    throw new Error("Usage: check:comments [--base <ref> | --report]");
  }
  const issues: Issue[] = [];
  const warnings: string[] = [];
  let files = 0;
  if (!report) {
    for (const { path, oldBlob, hunks } of changes(root, args[1] ?? "HEAD^1")) {
      const file = join(root, path);
      if (!lstatSync(file).isFile()) continue;
      const current = blocks(path, readFileSync(file, "utf8"));
      files++;
      if (!findings(path, current).length) continue;
      const old = hunks.some(h => h.removed) ? blocks(path, git(root, "cat-file", "blob", oldBlob), warnings) : [];
      issues.push(...findings(path, current, addedRows(current, old, hunks)));
    }
  }
  for (const [path, source] of sources(root, [], !report)) {
    issues.push(...findings(path, blocks(path, source, report ? warnings : undefined)));
    files++;
  }
  return { issues, files, report, warnings };
}

if (import.meta.main) {
  const { issues, files, report, warnings } = inspectComments(resolve(import.meta.dir, ".."), process.argv.slice(2));
  for (const warning of warnings) console.warn("Parser diagnostic:", warning);
  if (report) {
    const counts = new Map<string, number>();
    for (const { rule } of issues) counts.set(rule, (counts.get(rule) ?? 0) + 1);
    for (const [rule, count] of [...counts].sort()) console.log(rule, count);
  } else {
    for (const issue of issues) console.error(issue.path + ":" + issue.line + " " + issue.rule);
    if (issues.length) process.exitCode = 1;
  }
  console.log("Comment discipline:", issues.length, "findings in", files, "files checked");
}
