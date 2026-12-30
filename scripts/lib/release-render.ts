import { compareCategories } from "./release-categories";
import { SCAFFOLD_HEADINGS, extractCommitBulletSections, mergeCommitBulletSections } from "./release-commits";

export type ReleaseNotePr = {
  number: number;
  title: string;
  author: string;
};

export type ReleaseNoteCategory = {
  title: string;
  prs: ReleaseNotePr[];
};

// Rendered previews include bullet references and a changelog. The latter supplies authoritative titles and authors.
const GENERATED_PR_LINE =
  /^\*\s*(?<title>.+?)\s+by\s+@(?<author>[A-Za-z0-9-]+(?:\[bot\])?)(?:\s+\(takeover\s+by\s+@[A-Za-z0-9-]+(?:\[bot\])?\))?\s+in\s+https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(?<pr>\d+)\s*$/;
const GENERATED_BULLET_LINE =
  /^-\s+(?<text>.+?)\s+\((?<refs>#\d+(?:\s*,\s*#\d+)*)\)\s*$/;
const CHANGELOG_PR_LINE =
  /^-\s+#(?<pr>\d+)\s+(?<title>.+?)\s+@(?<author>[A-Za-z0-9-]+(?:\[bot\])?)\s*$/;

export function parseGeneratedNotes(body: string): ReleaseNoteCategory[] {
  const sections: ReleaseNoteCategory[] = [];
  const globalPrs = new Map<number, ReleaseNotePr>();
  let current: ReleaseNoteCategory | null = null;
  for (const rawLine of body.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("<!--")) continue;
    if (line.startsWith("### ")) {
      const title = line.slice(4).trim();
      current = { title, prs: [] };
      sections.push(current);
      continue;
    }
    if (line.startsWith("## ")) {
      const title = line.slice(3).trim();
      if (SCAFFOLD_HEADINGS.has(title)) {
        current = null;
      } else {
        current = { title, prs: [] };
        sections.push(current);
      }
      continue;
    }
    const changelogLine = CHANGELOG_PR_LINE.exec(line);
    if (changelogLine?.groups) {
      globalPrs.set(Number(changelogLine.groups.pr), {
        number: Number(changelogLine.groups.pr),
        title: changelogLine.groups.title!,
        author: changelogLine.groups.author!,
      });
      continue;
    }
    if (!current) continue;
    const match = GENERATED_PR_LINE.exec(line);
    if (match?.groups) {
      current.prs.push({
        number: Number(match.groups.pr),
        title: match.groups.title!,
        author: match.groups.author!,
      });
      continue;
    }
    const bullet = GENERATED_BULLET_LINE.exec(line);
    if (bullet?.groups) {
      const text = bullet.groups.text!;
      for (const ref of bullet.groups.refs!.matchAll(/#(\d+)/g)) {
        current.prs.push({ number: Number(ref[1]), title: text, author: "" });
      }
    }
  }
  for (const section of sections) {
    section.prs = section.prs.map(pr => globalPrs.get(pr.number) ?? pr);
  }
  return sections;
}

/**
 * Strip a conventional-commit prefix (`feat(scope): …`, `fix: …`, …) and a
 * trailing `(#N)` that repeats the PR's own number, then sentence-case the
 * remaining title for the curated section bullets.
 */
const CONVENTIONAL_COMMIT_PREFIX =
  /^(?:feat|fix|docs|chore|refactor|perf|test|build|ci|style|revert|merge|release)(?:\(([^)]+)\))?:\s*(.+)$/i;

export function stripPrEnforcementPrefix(title: string): string {
  const text = title.trim();
  const prefix = "[WRONG BRANCH] ";
  return text.startsWith(prefix) ? text.slice(prefix.length).trim() : text;
}

export function cleanPrTitle(title: string, prNumber: number | null = null): { scope: string | null; text: string } {
  let text = stripPrEnforcementPrefix(title);
  let scope: string | null = null;
  const prefix = CONVENTIONAL_COMMIT_PREFIX.exec(text);
  if (prefix) {
    scope = prefix[1] ?? null;
    text = prefix[2]!.trim();
  }
  if (prNumber !== null) {
    const selfRef = `(#${prNumber})`;
    const trimmed = text.trimEnd();
    if (trimmed.endsWith(selfRef)) {
      text = trimmed.slice(0, -selfRef.length);
    }
  }
  text = text.trim();
  if (text.length > 0) {
    text = text[0]!.toUpperCase() + text.slice(1);
  }
  return { scope, text };
}

/** "release-notes" → "Release-Notes" for group-bullet scope labels. */
export function scopeLabel(scope: string): string {
  return scope
    .split("-")
    .map(part => (part.length > 0 ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join("-");
}

/** Group PRs by conventional-commit scope, preserving first-appearance order. */
export function groupPrsByScope(prs: ReleaseNotePr[]): Array<{ scope: string | null; prs: ReleaseNotePr[] }> {
  const groups: Array<{ scope: string | null; prs: ReleaseNotePr[] }> = [];
  for (const pr of prs) {
    const { scope } = cleanPrTitle(pr.title, pr.number);
    const group = groups.find(candidate => candidate.scope === scope);
    if (group) {
      group.prs.push(pr);
    } else {
      groups.push({ scope, prs: [pr] });
    }
  }
  return groups;
}

// Keep the first occurrence when carried preview notes overlap the delta.
export function renderReleaseNotes(input: {
  npmMetadata: string;
  carriedPreviewNotes?: string;
  deltaPrNotes?: string;
  /**
   * Pre-rendered category sections for commit-based entries (no PR numbers).
   * Used only when the PR pipeline yields nothing, so a release body can never
   * collapse to the npm line plus a compare link.
   */
  commitFallbackNotes?: string;
  compareFrom?: string | null;
  compareTo?: string;
  repository?: string;
}): string {
  const categories = new Map<string, ReleaseNotePr[]>();
  const order: string[] = [];
  const claimed = new Set<number>();
  const add = (body: string): void => {
    for (const section of parseGeneratedNotes(body)) {
      const existing = categories.get(section.title);
      if (!existing) {
        categories.set(section.title, []);
        order.push(section.title);
      }
      for (const pr of section.prs) {
        if (claimed.has(pr.number)) continue;
        claimed.add(pr.number);
        categories.get(section.title)!.push(pr);
      }
    }
  };
  add(input.carriedPreviewNotes ?? "");
  add(input.deltaPrNotes ?? "");

  const parts: string[] = [];
  const npmMetadata = input.npmMetadata.trim();
  if (npmMetadata) parts.push(npmMetadata);

  const sortedOrder = [...order].sort(compareCategories);

  for (const title of sortedOrder) {
    const prs = categories.get(title)!;
    if (prs.length === 0) continue;
    const lines: string[] = [`## ${title}`, ""];
    for (const group of groupPrsByScope(prs)) {
      if (group.prs.length === 1) {
        const pr = group.prs[0]!;
        lines.push(`- ${cleanPrTitle(pr.title, pr.number).text} (#${pr.number})`);
      } else {
        const label = group.scope ? scopeLabel(group.scope) : null;
        const texts = group.prs.map(pr => cleanPrTitle(pr.title, pr.number).text);
        const refs = group.prs.map(pr => `#${pr.number}`).join(", ");
        lines.push(`- ${label ? `${label}: ` : ""}${texts.join("; ")} (${refs})`);
      }
    }
    parts.push(lines.join("\n"));
  }

  // Commit fallback: only when the PR pipeline produced no category content at
  // all. Its sections are already rendered, so they are appended verbatim.
  const renderedAnyPrSection = parts.length > (npmMetadata ? 1 : 0);
  if (!renderedAnyPrSection) {
    // Carried commit bullets first (older preview work), then this range's own.
    // They are merged BY CATEGORY: concatenating two rendered bodies would emit
    // `## Bug Fixes` twice when both halves touched the same category.
    const merged = mergeCommitBulletSections([
      extractCommitBulletSections(input.carriedPreviewNotes ?? ""),
      input.commitFallbackNotes ?? "",
    ]);
    if (merged) parts.push(merged);
  }

  const allPrs = [...categories.values()].flat().sort((a, b) => a.number - b.number);
  const from = input.compareFrom?.trim();
  const to = input.compareTo?.trim();
  const repo = input.repository?.trim();
  const hasCompare = Boolean(from && to && repo);
  if (allPrs.length > 0 || hasCompare) {
    const changelog: string[] = ["## Changelog", ""];
    if (hasCompare) {
      changelog.push(`Full Changelog: https://github.com/${repo}/compare/${from}...${to}`, "");
    }
    for (const pr of allPrs) {
      changelog.push(`- #${pr.number} ${stripPrEnforcementPrefix(pr.title)} @${pr.author}`);
    }
    parts.push(changelog.join("\n"));
  }

  if (parts.length === 0) return "";
  return parts.join("\n\n").replace(/\n+$/, "") + "\n";
}

/** Every `#N` reference in a text, deduplicated and ascending. */
export function extractPrNumbers(text: string): number[] {
  const numbers = new Set<number>();
  for (const match of text.matchAll(/#(\d+)/g)) {
    numbers.add(Number(match[1]));
  }
  return [...numbers].sort((a, b) => a - b);
}

/**
 * The leading `#N` identifier of every `- #N <title> @author` changelog entry.
 * Used as the polish validation baseline so incidental PR references inside
 * titles (e.g. a takeover line mentioning `#424`) never become mandatory.
 */
export function extractChangelogPrNumbers(changelog: string): number[] {
  const numbers = new Set<number>();
  for (const rawLine of changelog.replace(/\r\n/g, "\n").split("\n")) {
    const match = /^-\s+#(\d+)\s+/.exec(rawLine.trim());
    if (match) numbers.add(Number(match[1]));
  }
  return [...numbers].sort((a, b) => a - b);
}

/** Occurrence counts of every `#N` reference in a text. */
function countPrNumbers(text: string): Map<number, number> {
  const counts = new Map<number, number>();
  for (const match of text.matchAll(/#(\d+)/g)) {
    const number = Number(match[1]);
    counts.set(number, (counts.get(number) ?? 0) + 1);
  }
  return counts;
}

/** H2 headings in a section, excluding the machine-rendered Changelog. */
export function parseSectionHeadings(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(line => /^##\s+(.+)$/.exec(line.trim())?.[1])
    .filter((title): title is string => typeof title === "string" && title !== "Changelog");
}

// Polishing must preserve headings and the complete PR multiset.
export function validatePolishedSections(
  head: string,
  expectedPrs: number[],
  expectedHeadings: string[],
  allowedExtraPrs: number[] = [],
): string[] {
  const errors: string[] = [];
  const actualPrs = extractPrNumbers(head);
  const missing = expectedPrs.filter(number => !actualPrs.includes(number));
  const unexpected = actualPrs.filter(
    number => !expectedPrs.includes(number) && !allowedExtraPrs.includes(number),
  );
  if (missing.length > 0) errors.push(`missing PR references: #${missing.join(", #")}`);
  if (unexpected.length > 0) errors.push(`unexpected PR references: #${unexpected.join(", #")}`);

  const counts = countPrNumbers(head);
  const repeated = expectedPrs.filter(number => (counts.get(number) ?? 0) > 1);
  if (repeated.length > 0) errors.push(`repeated PR references: #${repeated.join(", #")}`);

  const headings = parseSectionHeadings(head);
  const missingHeadings = expectedHeadings.filter(title => !headings.includes(title));
  const extraHeadings = headings.filter(title => !expectedHeadings.includes(title));
  if (missingHeadings.length > 0) errors.push(`missing headings: ${missingHeadings.join(", ")}`);
  if (extraHeadings.length > 0) errors.push(`unexpected headings: ${extraHeadings.join(", ")}`);
  return errors;
}
