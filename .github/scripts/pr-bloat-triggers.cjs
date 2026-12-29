"use strict";

const { isGeneratedPath, isTestPath, lineCounts } = require("./pr-hygiene.cjs");
const { isChangedFileListTruncated } = require("./pr-quality.cjs");

const TEST = /^(.*)\.test\.[^/]+$/;
const CASE = /^[ \t]*(?:it|test)(?:\s*\.\s*\w+)*\s*\(/gm;
const CODE = /\.(?:[cm]?[jt]sx?|css|rs|swift|go|py|sh|ya?ml|kt|java|cpp|h|c|vue|svelte)$/i;
const COMMENT_RULES = [
  ["history-comment", /\b(?:(?:wave|phase|wp|audit)[\s#:_-]*\d+\w*|audit\s*(?:[:#]|finding|follow-up)|(?:wave|phase|wp)[\s-]+[A-Z]\b)/i],
  ["permission-slip", /\b(?:permission slip|(?:ok(?:ay)?|safe|fine|allowed) to|intentionally (?:left|empty)|no need to)\b|\b(?:intentional|by design|this is fine)[.!]?$/i],
  ["section-divider", /^(?:={3,}|-{3,})/],
  ["test-scaffolding", /^(?:arrange|act|assert)(?:\s*[:.-]|$)/i],
  ["bare-issue", /^(?:(?:see|fix(?:es)?|refs?)\s+)?\(?#\d+\)?[.!]?$/i],
];

function newTest(file) {
  return TEST.test(file.filename) && (file.status === "added" || file.status === "copied" ||
    (file.status === "renamed" && !TEST.test(file.previous_filename)));
}

function hasSibling(path, stems) {
  const stem = TEST.exec(path)[1];
  const start = stem.lastIndexOf("/") + 1;
  for (let i = stem.length - 1; i > start; i--) {
    if ("-._".includes(stem[i]) && stems.has(stem.slice(0, i))) return true;
  }
  return false;
}

// Count only top-level rows in visible literal tables. Never evaluate PR expressions.
function tableSize(source, start) {
  let depth = 0, rows = 0, item = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (/\s/.test(ch)) continue;
    if (ch === "/" && source[i + 1] === "/") {
      i = source.indexOf("\n", i);
      if (i === -1) break;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i = source.indexOf("*/", i + 2);
      if (i === -1) break;
      i++;
      continue;
    }
    if (!depth && ch === "]") break;
    if (!depth && ch === ",") { item = false; continue; }
    if (!item) { rows++; item = true; }
    if (ch === '"' || ch === "'" || ch.charCodeAt(0) === 96) {
      while (++i < source.length && source[i] !== ch) if (source[i] === "\\") i++;
    } else if ("[({".includes(ch)) depth++;
    else if ("])}".includes(ch)) depth--;
  }
  return rows;
}

function caseCount(lines) {
  let count = 0;
  const source = lines.join("\n");
  for (const match of source.matchAll(CASE)) {
    const start = match.index + match[0].length;
    const literal = /\.each\s*\($/.test(match[0]) && /^\s*\[/.exec(source.slice(start));
    count += literal ? tableSize(source, start + literal[0].length) : 1;
  }
  return count;
}

function inspectPatch(file, test, warnings) {
  const hash = /\.(?:sh|py|ya?ml)$/.test(file.filename);
  const before = [], after = [];
  let cases = 0;
  let run = 0;
  let block = false;
  for (const line of (file.patch ?? "").split("\n")) {
    const sign = line[0];
    const text = line.slice(1).trim();
    if (test && (sign === "-" || sign === " ")) before.push(text);
    if (sign === "-") continue;
    if (test && (sign === "+" || sign === " ")) after.push(text);
    if (sign !== "+" && sign !== " ") {
      if (test) cases += caseCount(after) - caseCount(before);
      before.length = after.length = run = 0;
      block = false;
      continue;
    }
    const comment = block || text.startsWith("//") || text.startsWith("/*") || (hash && text.startsWith("#"));
    if (block || text.startsWith("/*")) block = !text.includes("*/");
    if (sign !== "+" || !comment) {
      run = 0;
      continue;
    }
    if (++run > 4) warnings.add("long-comment");
    const body = text.replace(/^(?:\/\/+|\/\*+|\*|#)\s*/, "").replace(/\s*\*\/$/, "");
    for (const [code, pattern] of COMMENT_RULES) if (pattern.test(body)) warnings.add(code);
  }
  return test ? cases + caseCount(after) - caseCount(before) : 0;
}

function assessBloat(files, basePaths = []) {
  const stems = new Set(basePaths.map(path => TEST.exec(path)?.[1]).filter(Boolean));
  const warnings = new Set();
  let testAdded = 0, testDeleted = 0, prodAdded = 0, prodDeleted = 0, cases = 0;
  for (const file of files) {
    const path = file.filename;
    if (newTest(file)) {
      warnings.add("new-test-file");
      if (hasSibling(path, stems)) warnings.add("test-no-duplicate-sibling-file");
    }
    if (isGeneratedPath(path) || /-baseline\.json$/.test(path) || /(?:^|\/)(?:generated|gen|vendor)\/|\.(?:gen|generated|min)\./.test(path)) continue;
    const test = isTestPath(path);
    if (!test && (!CODE.test(path) || path.startsWith("devlog/"))) continue;
    const { additions, deletions } = lineCounts(file);
    if (test) { testAdded += additions; testDeleted += deletions; }
    else { prodAdded += additions; prodDeleted += deletions; }
    if (!file.patch && additions + deletions > 0) warnings.add("incomplete-patch");
    cases += inspectPatch(file, test, warnings);
  }
  const testLines = testAdded - testDeleted;
  const netLines = testLines + prodAdded - prodDeleted;
  if (cases >= 8) warnings.add("test-case-growth");
  if (testLines >= 150) warnings.add("test-line-growth");
  if (testAdded > 100 && testAdded > testDeleted && testAdded > prodAdded) warnings.add("test-prod-ratio");
  if (netLines > 500) warnings.add("combined-growth");
  return { warnings: [...warnings], cases, testAdded, testDeleted, prodAdded, prodDeleted };
}

async function reviewDiff({ github, context, core }) {
  const pr = context.payload.pull_request;
  const request = { ...context.repo, pull_number: pr.number };
  const files = await github.paginate(github.rest.pulls.listFiles, { ...request, per_page: 100 });
  const { data: current } = await github.rest.pulls.get(request);
  const same = current.head.sha === pr.head.sha && current.base.sha === pr.base.sha;
  if (isChangedFileListTruncated(current.changed_files, files.length, same)) {
    core.warning("Diff review incomplete. The pull request changed or the file list was truncated.");
    return;
  }
  let paths = [];
  if (files.some(newTest)) {
    const { data: commit } = await github.rest.git.getCommit({ ...context.repo, commit_sha: pr.base.sha });
    const { data } = await github.rest.git.getTree({ ...context.repo, tree_sha: commit.tree.sha, recursive: "1" });
    if (data.truncated) core.warning("The base tree is truncated. Sibling checks are incomplete.");
    paths = data.tree.filter(item => item.type === "blob").map(item => item.path);
  }
  const { warnings, cases, testAdded, testDeleted, prodAdded, prodDeleted } = assessBloat(files, paths);
  core.info("Test lines +" + testAdded + " -" + testDeleted + ", production +" + prodAdded + " -" + prodDeleted + ", net cases " + cases);
  for (const warning of warnings) core.warning("Review change size and test coverage: " + warning);
}

module.exports = { assessBloat, reviewDiff };
