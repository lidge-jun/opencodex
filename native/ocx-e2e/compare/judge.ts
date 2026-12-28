import { isLedgerEntryExpired, ledgerSideMatches, type JsonValue, type LedgerClock, type LedgerEntry } from "../schema";
import { findDifferences, type Difference, type Observation } from "./diff";
import { digest, fingerprint } from "./fingerprint";
import { neverExcusable } from "./ledger-policy";

/** The clock decides expiry. It is passed in, so that a comparison is repeatable. */
export interface LedgerInput extends LedgerClock {
  entries: readonly LedgerEntry[];
  /** The case that the entries name, when the recording knows it under another id, such as R07C. */
  caseId?: string;
}

export interface JudgedDifference {
  pointer: string;
  ts: Observation;
  rust: Observation;
  /** stage|piece|firstDiffByte|lenDelta|diffClass, see fingerprint.ts. */
  fingerprint: string;
  /** Hashes of both sides. They still tell values apart after a secret in them was masked. */
  digests: { ts: string; rust: string };
  /** The ledger entry that excuses this difference. null means the comparison fails. */
  excusedBy: string | null;
  /** Why no entry may ever excuse this difference. null when one may. */
  neverExcusable: string | null;
}

export interface Judgement {
  differences: JudgedDifference[];
  /** Entries for this case that have to be removed, corrected or renewed. Each of them fails the comparison. */
  ledgerProblems: string[];
}

export interface JudgeInput {
  caseId: string;
  a: { engine: string; output: JsonValue };
  b: { engine: string; output: JsonValue };
  ledger?: LedgerInput | undefined;
}

/** A dated entry has to be looked at again after this time. An entry that expires with a phase has its own end. */
export const MAX_LEDGER_LIFETIME_DAYS = 90;
const DAY_MS = 86_400_000;

/** Why an entry with this expiry cannot be used now. The list of known differences follows the same rule. */
export function clockProblem(entry: Pick<LedgerEntry, "expires">, ledger: LedgerClock): string | null {
  if (isLedgerEntryExpired(entry, ledger)) return "it has expired";
  // Date.parse would also read a phase such as phase-33 as a date.
  const isTooLate = /^\d{4}-/.test(entry.expires) && Date.parse(entry.expires) > ledger.now.getTime() + MAX_LEDGER_LIFETIME_DAYS * DAY_MS;
  return isTooLate ? "it must expire within " + MAX_LEDGER_LIFETIME_DAYS + " days" : null;
}

/** -1 and the number of the last item name the same place. */
function isAt(where: string, { pointer, lastItems }: Difference): boolean {
  const [wanted, found] = [where.split("/"), pointer.split("/")];
  return wanted.length === found.length
    && wanted.every((part, index) => part === found[index] || (part === "-1" && lastItems.includes(index)));
}

/** Compares two normalized outputs and applies the ledger. */
export function judge({ caseId, a, b, ledger }: JudgeInput): Judgement {
  const swapped = a.engine === "rust" && b.engine === "ts";
  const outputs = swapped ? { ts: b.output, rust: a.output } : { ts: a.output, rust: b.output };
  // The ledger describes TypeScript against Rust, so it has nothing to say about two runs of one engine.
  const own = ledger && a.engine !== b.engine ? ledger.entries.filter((entry) => entry.cases.includes(ledger.caseId ?? caseId)) : [];
  const problems = new Map(own.map((entry) => [entry, clockProblem(entry, ledger!)]));
  const used = new Set<LedgerEntry>();

  const differences = findDifferences(outputs.ts, outputs.rust).map((difference): JudgedDifference => {
    const { pointer, a: ts, b: rust } = difference;
    // The patterns only find the entry. What may be excused depends on the values that the engines really sent.
    const ban = neverExcusable(difference);
    const found = own.filter((entry) => isAt(entry.where, difference));
    const matching = found.filter((entry) => ledgerSideMatches(entry.ts, valueOf(ts)) && ledgerSideMatches(entry.rust, valueOf(rust)));
    if (ban !== null) for (const entry of found) problems.set(entry, problems.get(entry) ?? ban);
    if (found.length > 1) for (const entry of found) problems.set(entry, problems.get(entry) ?? "another entry covers the same place");
    const excuse = matching.find((entry) => problems.get(entry) === null);
    if (excuse) used.add(excuse);
    return { pointer, ts, rust, fingerprint: fingerprint(difference), digests: { ts: digest(ts), rust: digest(rust) }, excusedBy: excuse?.id ?? null, neverExcusable: ban };
  });
  const ledgerProblems = own.flatMap((entry) => {
    const problem = problems.get(entry) ?? (used.has(entry) ? null : "it is unused, because its difference did not occur");
    return problem === null ? [] : ["ledger entry " + JSON.stringify(entry.id) + " does not apply: " + problem];
  });
  return { differences, ledgerProblems };
}

function valueOf(side: Observation): JsonValue | undefined {
  return side.type === "absent" ? undefined : side.value;
}

const EXCERPT = 160;

/** Both sides from shortly before the first character that differs. */
function excerpts(ts: Observation, rust: Observation): [string, string] {
  const texts = [ts, rust].map((side) => (side.type === "absent" ? "absent" : JSON.stringify(side.value))) as [string, string];
  let start = 0;
  while (start < texts[0].length && texts[0][start] === texts[1][start]) start++;
  start = Math.max(0, start - 40);
  return texts.map((text) => (start > 0 ? "…" : "") + text.slice(start, start + EXCERPT) + (text.length > start + EXCERPT ? "…" : "")) as [string, string];
}

export function describeDifference(difference: JudgedDifference, labels: { ts: string; rust: string } = { ts: "ts", rust: "rust" }): string {
  const [ts, rust] = excerpts(difference.ts, difference.rust);
  const ban = difference.neverExcusable === null ? "" : " (no ledger entry can excuse this: " + difference.neverExcusable + ")";
  return difference.fingerprint + ": " + labels.ts + "=" + ts + " " + labels.rust + "=" + rust + ban;
}
