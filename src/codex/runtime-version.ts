/**
 * Codex CLI version text: parse a probe line, compare releases, and recognize
 * the persistent-turn-budget cutoff. Runtime resolution re-exports these.
 */

export function parseCodexVersionOutput(raw: string): string | null {
  const text = String(raw || "").trim();
  if (!text) return null;
  const match = text.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  return match?.[1] ?? null;
}

/** Compare dotted Codex versions. Returns negative if a < b. */
export function compareCodexVersions(a: string | null, b: string | null): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const parse = (value: string) => {
    const dash = value.indexOf("-");
    const core = dash < 0 ? value : value.slice(0, dash);
    const pre = dash < 0 ? "" : value.slice(dash + 1);
    const parts = core.split(".").map(part => Number.parseInt(part, 10) || 0);
    // SemVer prerelease identifiers are '.'-separated; keep hyphenated ids intact.
    const preParts = pre
      ? pre.split(".").map(part => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part))
      : [];
    return { parts, preParts };
  };
  const left = parse(a);
  const right = parse(b);
  const len = Math.max(left.parts.length, right.parts.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (left.preParts.length === 0 && right.preParts.length > 0) return 1;
  if (left.preParts.length > 0 && right.preParts.length === 0) return -1;
  const preLen = Math.max(left.preParts.length, right.preParts.length);
  for (let i = 0; i < preLen; i += 1) {
    const lp = left.preParts[i];
    const rp = right.preParts[i];
    if (lp === undefined) return -1;
    if (rp === undefined) return 1;
    if (typeof lp === "number" && typeof rp === "number") {
      if (lp !== rp) return lp - rp;
      continue;
    }
    if (typeof lp === "number") return -1; // numeric < non-numeric (SemVer)
    if (typeof rp === "number") return 1;
    if (lp < rp) return -1;
    if (lp > rp) return 1;
  }
  return 0;
}

/** Codex understands persistent_turn_budget from 0.177, even with an older bundled catalog. */
export function codexVersionSupportsPersistent(version: string | null): boolean {
  return compareCodexVersions(version, "0.177.0") >= 0;
}

