import { CATEGORY_ORDER, compareCategories } from "./release-categories";

/**
 * A single commit considered for the commit-based changelog fallback.
 * `sha` is the full or short hash; `subject` is the commit subject line.
 */
export type ReleaseNoteCommit = {
  sha: string;
  subject: string;
  author: string;
};

export const SCAFFOLD_HEADINGS = new Set(["What's Changed", "New Contributors", "Commits", "Changelog", "Since preview"]);

/** Conventional-commit type -> release.yml category title. */
const COMMIT_TYPE_CATEGORY: Record<string, string> = {
  feat: "New Features",
  fix: "Bug Fixes",
  perf: "Bug Fixes",
  docs: "Documentation",
  chore: "Chores",
  build: "Chores",
  ci: "Chores",
  refactor: "Chores",
  style: "Chores",
  test: "Chores",
};

/**
 * Commits that are release plumbing rather than shipped work. A merge commit's
 * content is already represented by the commits it brings in, and a `release:`
 * bump is the release itself.
 */
export function isReleasePlumbingCommit(subject: string): boolean {
  const text = subject.trim();
  if (/^Merge\s/i.test(text)) return true;
  // Real two-parent merges in this repo also use a `merge:` conventional prefix.
  if (/^merge(?:\([^)]*\))?!?:\s/i.test(text)) return true;
  if (/^release(?:\([^)]*\))?!?:\s/i.test(text)) return true;
  return false;
}

/**
 * Neutralize Markdown and mention syntax from untrusted commit text before it
 * lands in a release body. Commit subjects and author names are attacker- or
 * accident-controlled: a bare `@name` renders as a real GitHub mention (and
 * notifies that account), and backticks/brackets can restructure the notes.
 */
export function sanitizeCommitText(text: string): string {
  return text
    .replace(/\r?\n/g, " ")
    // Strip the ASCII unit separator so a subject can never forge a log field.
    .replace(/[\u0000\u001f]/g, " ")
    // Escape rather than delete: `Map<K, V> | CLI` must stay readable.
    .replace(/([`<>|[\]\\])/g, "\\$1")
    // `@name` -> `@\u200bname`: reads identically, never notifies.
    .replace(/@(?=[A-Za-z0-9_-])/g, "@\u200b")
    .replace(/\s+/g, " ")
    .trim();
}

export function renderCommitFallbackNotes(commits: ReleaseNoteCommit[]): string {
  const buckets = new Map<string, string[]>();
  for (const commit of commits) {
    const subject = commit.subject.trim();
    if (!subject) continue;
    if (isReleasePlumbingCommit(subject)) continue;
    const match = /^([a-zA-Z]+)(?:\(([^)]*)\))?!?:\s*(.+)$/.exec(subject);
    const type = match?.[1]?.toLowerCase();
    const scope = sanitizeCommitText(match?.[2] ?? "");
    const summary = sanitizeCommitText(match?.[3] ?? subject);
    if (!summary) continue;
    const category = (type && COMMIT_TYPE_CATEGORY[type]) ?? "Other Changes";
    // Hex-only short hash: a crafted `sha` field can never inject markup.
    const shortSha = /^[0-9a-f]{7,40}$/i.test(commit.sha.trim())
      ? commit.sha.trim().slice(0, 9)
      : "";
    const scopePrefix = scope ? `${scope}: ` : "";
    // `%an` is a free-form Git display name, not a GitHub login, so it is
    // rendered as plain text rather than an @mention that would notify a
    // same-named (or non-existent) account.
    const author = sanitizeCommitText(commit.author).replace(/^@\u200b/, "");
    const trailer = [shortSha, author].filter(Boolean).join(", ");
    const line = trailer ? `- ${scopePrefix}${summary} (${trailer})` : `- ${scopePrefix}${summary}`;
    const existing = buckets.get(category);
    if (existing) existing.push(line);
    else buckets.set(category, [line]);
  }
  if (buckets.size === 0) return "";
  const parts: string[] = [];
  for (const title of CATEGORY_ORDER) {
    const lines = buckets.get(title);
    if (!lines || lines.length === 0) continue;
    parts.push([`## ${title}`, "", ...lines].join("\n"));
  }
  return parts.join("\n\n").replace(/\n+$/, "") + "\n";
}

// Keep commit-only categories when merging rendered previews.
export function extractCommitBulletSections(body: string): string {
  const out: string[] = [];
  let current: { title: string; lines: string[] } | null = null;
  const flush = (): void => {
    if (current && current.lines.length > 0) {
      out.push([`## ${current.title}`, "", ...current.lines].join("\n"));
    }
    current = null;
  };
  for (const rawLine of body.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("<!--")) continue;
    if (line.startsWith("## ") || line.startsWith("### ")) {
      flush();
      const title = line.replace(/^#{2,3}\s+/, "").trim();
      if (!SCAFFOLD_HEADINGS.has(title)) current = { title, lines: [] };
      continue;
    }
    if (!current) continue;
    if (!line.startsWith("- ")) continue;
    // Anything carrying a PR reference belongs to the PR pipeline, not here.
    if (/\(#\d+(?:\s*,\s*#\d+)*\)\s*$/.test(line)) continue;
    if (/^-\s+#\d+\s/.test(line)) continue;
    current.lines.push(line);
  }
  flush();
  return out.join("\n\n").replace(/\n+$/, "") + (out.length > 0 ? "\n" : "");
}

/**
 * Merge several already-rendered commit-bullet bodies into one set of category
 * sections, preserving order within a category and de-duplicating identical
 * bullets. Concatenating the bodies directly would repeat a shared heading.
 */
export function mergeCommitBulletSections(bodies: string[]): string {
  const buckets = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const body of bodies) {
    let current: string | null = null;
    for (const rawLine of (body ?? "").replace(/\r\n/g, "\n").split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith("## ") || line.startsWith("### ")) {
        current = line.replace(/^#{2,3}\s+/, "").trim();
        if (!buckets.has(current)) buckets.set(current, []);
        continue;
      }
      if (!current || !line.startsWith("- ")) continue;
      const key = `${current}\u0000${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      buckets.get(current)!.push(line);
    }
  }
  const titles = [...buckets.keys()].sort(compareCategories);
  const merged: string[] = [];
  for (const title of titles) {
    const lines = buckets.get(title)!;
    if (lines.length === 0) continue;
    merged.push([`## ${title}`, "", ...lines].join("\n"));
  }
  return merged.join("\n\n").trim();
}

// Git forbids NUL in these fields, so a subject or author cannot forge a record boundary.
export function parseCommitLog(raw: string): ReleaseNoteCommit[] {
  const commits: ReleaseNoteCommit[] = [];
  const fields = raw.split("\u0000");
  // Trailing separator from `git log -z` leaves an empty final element.
  if (fields.length > 0 && fields[fields.length - 1]!.trim() === "") fields.pop();
  for (let i = 0; i + 2 < fields.length + 1; i += 3) {
    const sha = (fields[i] ?? "").replace(/^\n+/, "").trim();
    const subject = fields[i + 1] ?? "";
    const author = fields[i + 2] ?? "";
    if (!sha || !subject.trim()) continue;
    commits.push({ sha, subject, author });
  }
  return commits;
}
