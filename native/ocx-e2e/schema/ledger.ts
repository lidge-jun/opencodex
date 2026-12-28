import { z } from "zod";
import { dateSchema, dottedIdSchema, idSchema, jsonPointerSchema, textSchema, uniqueList } from "./common";

const DAY_MS = 86_400_000;
const PHASE = /^phase-(\d+)([a-z]?)$/;
const EXPIRY_MESSAGE = "must be a real calendar date written as YYYY-MM-DD, or a phase such as phase-18";

export const phaseSchema = z.string().regex(PHASE, "must be a phase such as phase-18");

/**
 * Results that no entry may excuse: requests sent, the chosen account, terminal events, usage and
 * leftovers. A part of the pointer is compared without letter case and punctuation, so usageMetadata,
 * file:usage.jsonl and terminal_count are covered too.
 */
const PROTECTED_WORDS = ["dispatch", "attempt", "credential", "authorization", "account", "terminalcount", "usage", "token", "newrows", "process", "children", "socket", "listening", "activeturns"];
/** Sections whose next part is a name that the author chose, such as a step id. It is not checked. */
const NAMED_SECTIONS = ["client", "upstream", "upstreams", "connections"];
/** Names of a whole output. Inside parsed content, the same words name single fields. */
const WHOLE = ["after", "body", "rawbody", "bytes", "text", "events", "data", "response", "headers"];

const plain = (part: string): string => part.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Text that no real message contains. A pattern that accepts it accepts anything. */
const NONSENSE = ["~ ocx 0 ~", "\u0001 ocx 0 \u0001\n".repeat(20)];

function coversProtected(where: string): boolean {
  const parts = where.split("/").slice(1);
  return parts.some((part, index) =>
    !(index === 1 && NAMED_SECTIONS.includes(parts[0]!)) && PROTECTED_WORDS.some((word) => plain(part).includes(word)));
}

/** The comparator knows its own layout and refuses any other place that holds a whole body. */
function endsAtWhole(where: string): boolean {
  const [section, , ...rest] = where.split("/").slice(1).map(plain);
  const last = rest.pop()!;
  // A string in "data" is the raw text of an event, wherever it is.
  if (last === "data") return true;
  if (!WHOLE.includes(last)) return false;
  // "body/text" is still the whole body, "body/error/text" is a field in it.
  const isParsed = rest.includes("data") || rest.slice(0, -1).some((part) => part === "body" || part === "content");
  return rest.length === 0 || (NAMED_SECTIONS.includes(section!) && !isParsed);
}

/** Whether a side of an entry describes this value. Use it instead of the bare pattern, which could match a part. */
export function ledgerSideMatches(side: { matches: string }, value: unknown): boolean {
  return typeof value === "string" && new RegExp("^(?:" + side.matches + ")$", "u").test(value);
}

function compiles(value: string): boolean {
  try {
    return new RegExp(value, "u") !== null;
  } catch {
    return false;
  }
}

/**
 * What one engine produced there: a string that the whole pattern matches. A value that is missing, or is
 * no string, never matches. So an entry cannot excuse a lost field, a number or a whole object.
 */
const observedSchema = z.strictObject({
  matches: z
    .string()
    .refine((value) => /^\^[^]*\$$/.test(value), { error: "must be a pattern for the whole text, from ^ to $", abort: true })
    .refine(compiles, { error: "must be a valid regular expression", abort: true })
    .refine((matches) => !NONSENSE.some((text) => ledgerSideMatches({ matches }, text)), "must not match any text"),
});

/**
 * One known difference between the engines, stored as ledger/<id>.json. The comparator enforces what only
 * it can see: an entry that excused nothing fails the run, and so does a secret in either output, whatever
 * the ledger says.
 */
export const ledgerEntrySchema = z
  .strictObject({
    v: z.literal(1),
    id: idSchema,
    class: z.enum(["runtime-text", "platform", "ts-bug-fixed-in-rust", "intentional-change", "rust-pending"]),
    cases: uniqueList(dottedIdSchema),
    /** One place in the comparator's output. -1 names the last item of a list. */
    where: jsonPointerSchema
      .refine((value) => !value.includes("*"), "must name one place, wildcards are not allowed")
      .refine((value) => value.split("/").length > 3, "must name one place inside a result, not a whole section")
      .refine(
        (value) => !coversProtected(value),
        "must not cover requests, accounts, terminal event counts, usage or leftover processes",
      )
      .refine((value) => !endsAtWhole(value), "must not end at a whole section or body"),
    ts: observedSchema,
    rust: observedSchema,
    reason: textSchema,
    openedAt: dateSchema,
    owner: textSchema,
    /** The pull request that a maintainer approved. */
    approvedIn: textSchema,
    /** The decision record behind an intentional change. */
    decision: z.string().regex(/^[A-Z]+-?\d+[a-z]?$/, "must be the id of a decision record, such as D12").optional(),
    /** The last UTC day, or the last phase, in which the entry applies. */
    expires: z
      .string({ error: (issue) => (issue.input === undefined ? "is required: a ledger entry needs an expiry" : EXPIRY_MESSAGE) })
      .refine((value) => PHASE.test(value) || dateSchema.safeParse(value).success, EXPIRY_MESSAGE),
  })
  .superRefine((value, ctx) => {
    const report = (key: string, message: string) => ctx.addIssue({ code: "custom", path: [key], message });
    const isPhase = PHASE.test(value.expires);
    if (value.class === "rust-pending" && isPhase) report("expires", "must be a date (YYYY-MM-DD) for class \"rust-pending\"");
    if (dateSchema.safeParse(value.expires).success && value.expires < value.openedAt) report("expires", "must not be earlier than openedAt");
    if ((value.class === "intentional-change") !== (value.decision !== undefined)) {
      report("decision", "is required for class \"intentional-change\" and not allowed for any other");
    }
  });
export type LedgerEntry = z.infer<typeof ledgerEntrySchema>;

export interface LedgerClock {
  now: Date;
  /** The phase in progress, such as "phase-17". */
  currentPhase: string;
}

/** Phase numbers first, then the letter: phase-15 comes before phase-15b, and that before phase-16. */
function comparePhases(a: string, b: string): number {
  const [, numberA, letterA] = PHASE.exec(a) ?? [];
  const [, numberB, letterB] = PHASE.exec(b) ?? [];
  if (numberA === undefined || numberB === undefined) return Number.NaN;
  return Number(numberA) - Number(numberB) || (letterA! < letterB! ? -1 : letterA! > letterB! ? 1 : 0);
}

/** An unreadable expiry, date or phase counts as expired, so the entry cannot excuse anything. */
export function isLedgerEntryExpired(entry: Pick<LedgerEntry, "expires">, clock: LedgerClock): boolean {
  if (PHASE.test(entry.expires)) return !(comparePhases(clock.currentPhase, entry.expires) <= 0);
  if (!dateSchema.safeParse(entry.expires).success) return true;
  return !(clock.now.getTime() < Date.parse(entry.expires + "T00:00:00.000Z") + DAY_MS);
}
