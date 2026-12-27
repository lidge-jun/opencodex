/**
 * The TypeScript half of the shared answer vectors in native/ocx-e2e/vectors.
 *
 * native/ocx-core-wasm/tests/shared_vectors.rs reads the same files for Rust, so changing one expected
 * value fails both suites. TypeScript is authoritative. Where live code answers the same question as the
 * core, that code is checked against the vector too, and not only the bridge's copy of the Rust functions.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyAgyUsage, parseAgyUsageGroups } from "../../src/adapters/agy-acp/usage";
import {
  dispatchCoreJsonFallback, type AbiResponse, type ModelFamily, type PoolSelectionDecision, type PoolSelectionRequest,
  type QuotaGroup, type UnifiedAccountQuota,
} from "../../src/lib/ocx-wasm-bridge";
import { credentialGeneration } from "../../src/oauth/store";
import type { OAuthCredentials } from "../../src/oauth/types";
import {
  poolAccountFromQuota, selectPoolAccount, type AccountPoolStrategy, type PoolDecision,
} from "../../src/providers/account-pool/selector";
import type { UnifiedAccountQuota as LiveQuota } from "../../src/providers/quota-unified/types";
import { repoPath } from "../helpers/repo-root";

const VECTORS = repoPath("native", "ocx-e2e", "vectors");
const FOLDERS = ["credential", "pool"];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };
interface Vector {
  v: number; id: string; kernel: string; origin: { kind: string; refs: string[]; license: string };
  now: string; random: string[]; input: JsonObject; expect: Json;
}

/** The bridge operation that answers each kernel, and where it takes the time. */
const OPERATIONS: Record<string, { op: string; clock?: "input" | "request" }> = {
  "circuit.admit": { op: "circuit_admit", clock: "input" },
  "circuit.peek": { op: "circuit_peek", clock: "input" },
  "circuit.record": { op: "circuit_record", clock: "input" },
  "pool.fail_over_after_429": { op: "fail_over_after_429", clock: "request" },
  "pool.select_account": { op: "select_account", clock: "input" },
  "protocol.evaluate_turn": { op: "protocol_evaluate_turn" },
  "quota.classify_usage_failure": { op: "classify_usage_failure" },
  "quota.parse_usage_output": { op: "parse_quota" },
};

const files = FOLDERS.flatMap(folder => readdirSync(join(VECTORS, folder)).sort()
  .map(name => ({ folder, name, text: readFileSync(join(VECTORS, folder, name), "utf8") })));
const vectors = files.map(file => JSON.parse(file.text) as Vector);
const rows = (kernel: string, keep: (vector: Vector) => boolean = () => true): [string, Vector][] =>
  vectors.filter(vector => vector.kernel === kernel && keep(vector)).map(vector => [vector.id, vector]);

function withClock(input: JsonObject, now: string): JsonObject {
  if ("nowMs" in input) throw new Error("the time comes from now only");
  return { ...input, nowMs: Date.parse(now) };
}

/** What TypeScript answers, in the shape of a vector's expect. */
function answer({ kernel, input, now }: Vector): Json {
  if (kernel === "credential.generation") {
    return { ok: true, data: { generation: credentialGeneration(input as unknown as OAuthCredentials) } };
  }
  const operation = OPERATIONS[kernel];
  if (!operation) throw new Error("unknown kernel " + kernel);
  const payload = operation.clock === "input" ? withClock(input, now)
    : operation.clock === "request" ? { ...input, request: withClock(input.request as JsonObject, now) } : input;
  const response = JSON.parse(dispatchCoreJsonFallback(JSON.stringify({ op: operation.op, payload }))) as AbiResponse<Json>;
  return response.ok ? { ok: true, data: response.data! } : { ok: false, error: { code: response.error!.code } };
}

/** Every copy of value in which exactly one leaf is changed. An empty list or object counts as a leaf. */
function withOneLeafChanged(value: Json): Json[] {
  if (Array.isArray(value) && value.length > 0) {
    return value.flatMap((item, index) => withOneLeafChanged(item).map(changed => value.with(index, changed)));
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0) {
    return Object.entries(value).flatMap(([key, field]) => withOneLeafChanged(field).map(changed => ({ ...value, [key]: changed })));
  }
  if (typeof value === "number") return [value + 1];
  if (typeof value === "string") return [value + "x"];
  return [typeof value === "boolean" ? !value : "changed"];
}

describe("shared answer vectors", () => {
  test.each(files.map(file => [file.folder + "/" + file.name, file] as const))("%s uses the agreed format", (_path, file) => {
    const vector = JSON.parse(file.text) as Vector;
    // One spelling per value: no repeated key and no number that Rust would read as another type.
    expect(file.text).toBe(JSON.stringify(vector, null, 2) + "\n");
    expect(Object.keys(vector)).toEqual(["v", "id", "kernel", "origin", "now", "random", "input", "expect"]);
    expect(vector.v).toBe(1);
    expect(vector.id).toMatch(/^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/);
    expect(file.name).toBe(vector.id + ".json");
    expect(vector.id.split(".")[0]).toBe(file.folder);
    expect(vector.now).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(vector.random, "no kernel draws a random number").toEqual([]);
    expect(vector.origin).toEqual({ kind: "contract", refs: expect.any(Array), license: "MIT" });
    expect(vector.origin.refs.length).toBeGreaterThan(0);
    for (const ref of vector.origin.refs) {
      const [path, symbol] = ref.split("#") as [string, string];
      expect(existsSync(repoPath(...path.split("/"))), ref).toBe(true);
      expect(readFileSync(repoPath(...path.split("/")), "utf8"), ref).toMatch(new RegExp("function " + symbol + "\\b"));
    }
  });

  test("the vectors cover every kernel", () => {
    expect([...new Set(vectors.map(vector => vector.kernel))].sort()).toEqual([...Object.keys(OPERATIONS), "credential.generation"].sort());
  });

  test.each(vectors.map(vector => [vector.id, vector] as const))("%s", (_id, vector) => {
    expect(answer(vector)).toStrictEqual(vector.expect);
  });

  test("a change to any expected leaf is noticed", () => {
    for (const vector of vectors) {
      const actual = answer(vector);
      for (const changed of withOneLeafChanged(vector.expect)) expect(Bun.deepEquals(actual, changed, true), vector.id).toBe(false);
    }
  });
});

const LIVE_GROUP: Record<ModelFamily, string> = { gemini: "gemini", claude_gpt: "3p", other: "other" };

/** The reading for the live selector, which never gets two groups of one family: the live parser merges them by window. */
function liveQuota(quota: UnifiedAccountQuota | undefined): LiveQuota | undefined {
  if (!quota) return undefined;
  const groups = new Map<string, LiveQuota["groups"][number]>();
  for (const { family, name, buckets } of quota.groups) {
    const id = LIVE_GROUP[family];
    const group = groups.get(id) ?? { id, name, buckets: [] };
    groups.set(id, group);
    const earlier = new Set(group.buckets.map(bucket => bucket.window));
    for (const bucket of buckets) {
      const window = bucket.window === "five_hour" ? "5h" as const : "weekly" as const;
      if (earlier.has(window)) continue;
      group.buckets.push({
        id: bucket.id, window, remainingFraction: bucket.remainingFraction, ...(bucket.resetAtMs === undefined ? {} : { resetAt: bucket.resetAtMs }),
      });
    }
  }
  return {
    provider: quota.provider, accountId: "a", source: "agy-cli", status: quota.status, groups: [...groups.values()],
    updatedAt: quota.checkedAtMs, checkedAt: quota.checkedAtMs, stale: quota.stale === true,
  };
}

/** The same request through the selector that serves requests today. */
function liveDecision(request: PoolSelectionRequest): PoolDecision {
  const strategy = (request.strategy ?? "sticky_cache").replace("_", "-") as AccountPoolStrategy;
  return selectPoolAccount({
    strategy, now: request.nowMs,
    accounts: request.accounts.map(account =>
      poolAccountFromQuota(account.id, liveQuota(account.quota), LIVE_GROUP[request.target.family], request.nowMs, account.cooldownUntilMs)),
    current: strategy === "pinned" ? request.pinnedAccountId : request.stickyAccountId,
    previous: request.lastAccountId, conversation: request.conversationAccountId, tried: request.attemptedAccountIds,
  });
}

/** The parts of both answers that mean the same. candidates counts the accounts the strategy could use. */
function comparable(core: PoolSelectionDecision, live: PoolDecision, candidates: number): [unknown, unknown] {
  if (core.accountId !== null || live.ok) return [core.accountId, live.ok ? live.id : null];
  // The core lists a reason per account and the live selector one for all. "attempted" hides the account's own reason.
  const reasons = new Set(core.skipped.map(account => account.reason));
  const summary = reasons.has("attempted") ? live.reason
    : candidates === 0 ? "none"
    // At the switch limit an account can be usable and still not chosen.
    : core.skipped.length < candidates || [...reasons].some(reason => reason !== "needs_login" && reason !== "not_eligible") ? "exhausted"
    : reasons.has("needs_login") ? "needs_login" : "not_eligible";
  return [{ reason: summary, retryAt: core.retryAtMs }, { reason: live.reason, retryAt: live.retryAt }];
}

const candidatesOf = (request: PoolSelectionRequest): number => request.strategy === "pinned" ? 1 : request.accounts.length;

/** The live selector has no circuit, no single-window target, no adjustable limit and no refused request. */
const hasLiveCounterpart = (request: PoolSelectionRequest, expected: Json): boolean =>
  (expected as { ok: boolean }).ok && request.target.window === undefined
  && request.accounts.every(account => account.circuit === undefined);

describe("the live account selector", () => {
  test.each(rows("pool.select_account", ({ input, expect: expected }) =>
    input.maxFailovers === undefined && hasLiveCounterpart(input as unknown as PoolSelectionRequest, expected)))("agrees on %s", (_id, vector) => {
    const request = withClock(vector.input, vector.now) as unknown as PoolSelectionRequest;
    const [core, live] = comparable((vector.expect as unknown as { data: PoolSelectionDecision }).data, liveDecision(request), candidatesOf(request));
    expect(live).toEqual(core);
  });

  test.each(rows("pool.fail_over_after_429", vector => (vector.expect as { ok: boolean }).ok))("agrees on %s", (_id, vector) => {
    const { request, decision } = (vector.expect as unknown as { data: { request: PoolSelectionRequest; decision: PoolSelectionDecision } }).data;
    const [core, live] = comparable(decision, liveDecision(request), candidatesOf(request));
    expect(live).toEqual(core);
  });

  test("agrees with the bridge on 5000 generated requests", () => {
    let state = 0x0c0de;
    const below = (limit: number): number => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return (state >>> 16) % limit;
    };
    const pick = <T>(...options: T[]): T => options[below(options.length)]!;
    const now = Date.parse("2026-12-27T00:00:00Z");
    const names = ["d", "b", "\u{1F600}", "a", "\u{FF00}", "c", "e", "f"];
    const seen = new Set<string>();
    for (let round = 0; round < 5000; round++) {
      const ids = names.slice(0, below(names.length + 1));
      const known = (): string => pick(...names, "deleted");
      const strategy = pick("sticky_cache", "round_robin", "least_used", "pinned");
      if (strategy === "pinned" && ids.length === 0) continue;
      const request: PoolSelectionRequest = {
        strategy, nowMs: now, target: { family: pick("gemini", "claude_gpt") },
        accounts: ids.map(id => ({
          id,
          ...(below(4) === 0 ? { cooldownUntilMs: now + pick(-1, 0, 1, 60_000, 90_000) } : {}),
          ...(below(4) === 0 ? {} : {
            quota: {
              provider: "antigravity", status: pick("ok", "ok", "ok", "needs_login", "not_eligible", "error"),
              checkedAtMs: now - pick(0, 60_000, 299_999, 300_000, 3_600_000), ...(below(3) === 0 ? { stale: true } : {}),
              groups: (["gemini", "claude_gpt", "gemini"] as const).slice(0, pick(2, 3)).map(family => ({
                family, name: family,
                buckets: pick([], ["five_hour"] as const, ["weekly"] as const, ["five_hour", "weekly"] as const, ["weekly", "weekly"] as const).map(window => ({
                  id: window, window, remainingFraction: pick(0, 0, 0.1, 0.5, 0.5, 1),
                  ...(below(3) === 0 ? {} : { resetAtMs: now + pick(-1, 0, 1, 30_000, 3_600_000) }),
                })),
              })),
            },
          }),
        })),
        ...(below(4) === 0 ? {} : { stickyAccountId: known(), lastAccountId: known(), conversationAccountId: known() }),
        ...(strategy === "pinned" ? { pinnedAccountId: pick(...ids) } : {}),
        attemptedAccountIds: Array.from({ length: pick(0, 0, 1, 2, 5, 6, 7) }, known),
      };
      const response = JSON.parse(dispatchCoreJsonFallback(JSON.stringify({ op: "select_account", payload: request }))) as AbiResponse<PoolSelectionDecision>;
      const [core, live] = comparable(response.data!, liveDecision(request), candidatesOf(request));
      expect(live, JSON.stringify(request)).toEqual(core);
      seen.add(response.data!.reason);
    }
    expect([...seen].sort()).toEqual([
      "conversation", "failover_limit", "least_used", "next_in_order", "no_usable_account", "pinned", "round_robin", "sticky",
    ]);
  });
});

/**
 * Where src/adapters/agy-acp/usage.ts and the core's quota functions answer differently. The core shares
 * these rules with native/ocx-acp, and one shared crate is planned to replace both. An entry that stops
 * being a difference fails its test, so remove it then.
 */
const KNOWN_QUOTA_DIFFERENCES: Record<string, string> = {
  "pool.quota.parse_missing_turn_count_from_usage_command": "live requires num_turns, the core accepts its absence from agy usage --json",
  "pool.quota.parse_unknown_window": "live drops a window it does not know, the core keeps it as other",
  "pool.quota.parse_repeated_window": "live keeps the first bucket per window, the core one per bucket id",
  "pool.quota.parse_mixed_family_group": "live sorts each bucket into a family, the core the whole group",
  "pool.quota.parse_bucket_family_against_group_name": "live reads the bucket id and the name together, the core the name first",
  "pool.quota.parse_reset_with_offset": "live reads any date Date.parse knows, the core only UTC",
  "pool.quota.classify_authentication_required": "live matches only the sign-in prompt, the core more texts",
  "pool.quota.classify_both_messages": "live checks the sign-in prompt first, the core eligibility",
};

describe("the live quota parser", () => {
  const compare = (id: string, live: unknown, core: unknown): void => {
    if (KNOWN_QUOTA_DIFFERENCES[id]) expect(live, KNOWN_QUOTA_DIFFERENCES[id]).not.toEqual(core);
    else expect(live).toEqual(core);
  };

  test.each(rows("quota.parse_usage_output"))("reads %s", (id, vector) => {
    let value: unknown;
    try { value = JSON.parse(vector.input.stdout as string); } catch { /* plain text is no reply */ }
    const live = parseAgyUsageGroups(value)?.flatMap(group => group.buckets.map(bucket => [group.id, bucket.window, bucket.remainingFraction, bucket.resetAt]));
    const expected = vector.expect as unknown as { ok: boolean; data: { groups: QuotaGroup[] } };
    const core = expected.ok ? expected.data.groups.flatMap(group => group.buckets.map(bucket =>
      [LIVE_GROUP[group.family], bucket.window === "five_hour" ? "5h" : bucket.window, bucket.remainingFraction, bucket.resetAtMs])) : undefined;
    compare(id, live, core);
  });

  test.each(rows("quota.classify_usage_failure"))("classifies %s", (id, vector) => {
    const { stdout, stderr } = vector.input as { stdout: string; stderr: string };
    compare(id, classifyAgyUsage({ code: 1, stdout, stderr }).status, (vector.expect as unknown as { data: { status: string } }).data.status);
  });

  test("every known difference names a vector", () => {
    const ids = new Set(vectors.map(vector => vector.id));
    expect(Object.keys(KNOWN_QUOTA_DIFFERENCES).filter(id => !ids.has(id))).toEqual([]);
  });
});
