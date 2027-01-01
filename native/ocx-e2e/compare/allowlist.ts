import { z } from "zod";
import { idSchema, textSchema, type JsonValue } from "../schema";
import rulesFile from "../rules.json";

/**
 * rules.json lists every value that may differ between two runs. A rule names exact places as JSON Pointers into
 * the normalized output, where * stands for one segment, and a check for the value. A value that fails its check
 * stays as it is and is compared. Header names in these pointers are lowercase.
 */

export interface TimeWindow {
  fromMs: number;
  toMs: number;
}

/** What the harness knows about one run. A check that lacks its fact accepts nothing. */
export interface RunFacts {
  enginePort?: number | null;
  upstreamPort?: number | null;
  pid?: number | null;
  /** The version in package.json. The release build stamps it, so it says nothing about behavior. */
  packageVersion?: string | null;
  window?: TimeWindow | null;
  /** How long the run took on its monotonic clock, for a window that is wider than the run. */
  lengthMs?: number | null;
  retryAfter?: { header: string; message: string } | null;
}

/** What is known about the message that holds a value. */
export interface MessageFacts {
  bodyBytes?: number;
  /** Not both framing headers and none twice, see hasOneFraming. */
  hasOneFraming?: boolean;
  /** Replaces the window of the run when the message has a narrower one. */
  window?: TimeWindow | null;
  /** The answer to the valid attestation challenge, as the harness computed it. */
  attestationProof?: string | null;
  usage?: {
    isWindowStart: (value: number) => boolean;
    isDay: (value: string, position: number) => boolean;
    /** The snapshot window has a start and an end, in that order. */
    isWindowOrdered: boolean;
    turnMs: number;
    tokensPerSecond: number;
  };
}

type Facts = RunFacts & MessageFacts & { pointer: string; ruleId: string; alias: (value: string) => string };

/** The replacement, "drop" for a header without a meaning of its own, or null when the value is not accepted. */
type Outcome = { value: JsonValue } | "drop" | null;

const MARKER = "<<run:";
const token = (label: string): string => MARKER + label + ">>";

function replacePort(value: JsonValue, port: number | null | undefined, ruleId: string): Outcome {
  if (port === null || port === undefined) return null;
  if (value === port) return { value: token(ruleId) };
  if (typeof value !== "string") return null;
  const address = new RegExp("(?<![\\w.])(127\\.0\\.0\\.1|localhost|\\[::1\\]):" + port + "(?!\\d)", "g");
  const replaced = value.replace(address, (_match, host: string) => host + ":" + token(ruleId));
  return replaced === value ? null : { value: replaced };
}

const accept = (ok: boolean, { ruleId }: Facts): Outcome => (ok ? { value: token(ruleId) } : null);
const isCount = (value: JsonValue): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const within = (time: number, window: TimeWindow | null | undefined, slackMs = 0): boolean =>
  window !== null && window !== undefined && time >= window.fromMs - slackMs && time <= window.toMs + slackMs;

/** Every id of both engines has a digit, so a text such as undefined or null is not one. */
const GENERATED_ID = /^(?=.*\d)[\w-]{6,128}$/;

/** A version 4 UUID as crypto.randomUUID() writes it. */
const RANDOM_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isRandomUuid = (value: unknown): value is string => typeof value === "string" && RANDOM_UUID.test(value);

/** Bun reuses a Date header for up to a second, and the header has whole seconds. */
const DATE_SLACK_MS = 2_000;

const CHECKS = {
  engine_port: (value, facts) => replacePort(value, facts.enginePort, facts.ruleId),
  upstream_port: (value, facts) => replacePort(value, facts.upstreamPort, facts.ruleId),
  generated_id: (value, facts) => (typeof value === "string" && GENERATED_ID.test(value) ? { value: token(facts.alias(value)) } : null),
  random_uuid: (value, facts) => (isRandomUuid(value) ? { value: token(facts.alias(value)) } : null),
  clock_ms: (value, facts) => accept(isCount(value) && within(value, facts.window), facts),
  snapshot_window: (value, facts) => accept(isCount(value) && within(value, facts.window) && facts.usage?.isWindowOrdered === true, facts),
  duration: (value, { window, lengthMs, ...facts }) => accept(isCount(value) && window !== null && window !== undefined && value <= (lengthMs ?? window.toMs - window.fromMs), facts),
  usage_window: (value, facts) => accept(typeof value === "number" && facts.usage?.isWindowStart(value) === true, facts),
  usage_day: (value, facts) => accept(typeof value === "string" && facts.usage?.isDay(value, Number(facts.pointer.split("/").at(-2))) === true, facts),
  turn_duration: (value, facts) => accept(isCount(value) && value > 0 && facts.usage !== undefined && value <= facts.usage.turnMs, facts),
  tokens_per_second: (value, facts) => {
    const expected = facts.usage?.tokensPerSecond ?? Number.NaN;
    return accept(typeof value === "number" && Number.isFinite(expected) && Math.abs(value - expected) <= expected * 1e-9, facts);
  },
  http_date: (value, facts) => {
    const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
    return accept(!Number.isNaN(time) && new Date(time).toUTCString() === value && within(time, facts.window, DATE_SLACK_MS), facts);
  },
  connection: (value) => (value === "keep-alive" || value === "close" ? "drop" : null),
  transfer_encoding: (value, facts) => (facts.hasOneFraming && value === "chunked" ? "drop" : null),
  content_length: (value, facts) => (facts.hasOneFraming && facts.bodyBytes !== undefined && value === String(facts.bodyBytes) ? "drop" : null),
  pid: (value, facts) => accept(typeof value === "number" && value === facts.pid, facts),
  attestation_proof: (value, facts) => accept(typeof value === "string" && value === facts.attestationProof, facts),
  package_version: (value, facts) => accept(typeof value === "string" && value === facts.packageVersion, facts),
  uptime: (value, facts) => accept(typeof value === "number" && value > 0, facts),
  build_sha: (value, facts) => accept(typeof value === "string" && /^[0-9a-f]{40}$/.test(value), facts),
  retry_after: (value, facts) => accept(value === facts.retryAfter?.header, facts),
  retry_message: (value, facts) => accept(value === facts.retryAfter?.message, facts),
} satisfies Record<string, (value: JsonValue, facts: Facts) => Outcome>;

type CheckName = keyof typeof CHECKS;
const TIMING_CHECKS: ReadonlySet<CheckName> = new Set([
  "clock_ms", "snapshot_window", "duration", "usage_window", "usage_day", "turn_duration", "tokens_per_second", "http_date", "uptime", "retry_after", "retry_message",
]);

const rulesSchema = z.strictObject({
  rules: z.array(z.strictObject({
    id: idSchema.regex(/^N[1-7]-/, "must start with its class, N1 to N7"),
    check: z.enum(Object.keys(CHECKS) as [CheckName, ...CheckName[]]),
    /** The only case the rule applies to. */
    case: idSchema.optional(),
    reason: textSchema,
    at: z.array(z.string().regex(/^(?:\/(?:[^~/]|~[01])+){2,}$/, "must be a JSON Pointer")).min(1),
  })),
});
export type AllowRule = z.infer<typeof rulesSchema>["rules"][number];

export const ALLOW_RULES: readonly AllowRule[] = rulesSchema.parse(rulesFile).rules;

/** Matches the places that a list of pointers with * covers. */
export function pointerPattern(pointers: readonly string[]): RegExp {
  const parts = pointers.map((pointer) => pointer.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*"));
  return new RegExp("^(?:" + parts.join("|") + ")$");
}
/** Rules as the comparator applies them. mutate/trace.ts compiles widened ones to show that they would be noticed. */
export type CompiledRules = readonly (AllowRule & { pattern: RegExp })[];
export function compileRules(rules: readonly AllowRule[]): CompiledRules {
  return rules.map((rule) => ({ ...rule, pattern: pointerPattern(rule.at) }));
}
const COMPILED = compileRules(ALLOW_RULES);
const TIMING_TOKENS = ALLOW_RULES.filter((rule) => TIMING_CHECKS.has(rule.check)).map((rule) => token(rule.id));

/** Whether a normalized value stands for a clock value, a duration or a retry delay. */
export function isTimingToken(value: JsonValue): boolean {
  return typeof value === "string" && TIMING_TOKENS.includes(value);
}

/** Whether a rule replaced this value or a part of it, because it belongs to the run. */
export function hasRunToken(value: string): boolean {
  return value.includes(MARKER);
}

/** Applies the rules to the values of one run. */
export class RunView {
  /** Reasons why the recording cannot be compared at all. A ledger entry never excuses these. */
  readonly problems: string[] = [];
  private readonly rules: CompiledRules;
  private readonly aliases = new Map<string, Map<string, string>>();

  constructor(caseId: string, private readonly facts: RunFacts = {}, rules: CompiledRules = COMPILED) {
    this.rules = rules.filter((rule) => rule.case === undefined || rule.case === caseId);
  }

  /** The value to compare, or undefined for a header that a rule leaves out. */
  header(pointer: string, value: string, message: MessageFacts = {}): JsonValue | undefined {
    // An engine that sends the comparator's own marker could otherwise pass for a replaced value.
    if (value.includes(MARKER)) this.problems.push(pointer + " contains the reserved text " + MARKER);
    return this.apply(pointer, value, message);
  }

  value(pointer: string, value: string | number | boolean | null, message: MessageFacts = {}): JsonValue {
    const result = typeof value === "string" ? this.header(pointer, value, message) : this.apply(pointer, value, message);
    if (result === undefined) throw new Error("rules.json leaves out " + pointer + ", which is not a header");
    return result;
  }

  private apply(pointer: string, value: string | number | boolean | null, message: MessageFacts): JsonValue | undefined {
    for (const { id, check, pattern } of this.rules) {
      if (!pattern.test(pointer)) continue;
      const outcome = CHECKS[check](value, { ...this.facts, ...message, pointer, ruleId: id, alias: (text) => this.alias(id, text) });
      if (outcome === "drop") return undefined;
      if (outcome !== null) return outcome.value;
    }
    return value;
  }

  /** Numbers the ids of one rule in the order they first occur. */
  private alias(ruleId: string, value: string): string {
    const seen = this.aliases.get(ruleId) ?? new Map<string, string>();
    this.aliases.set(ruleId, seen);
    const alias = seen.get(value) ?? ruleId + ":" + seen.size;
    seen.set(value, alias);
    return alias;
  }
}
