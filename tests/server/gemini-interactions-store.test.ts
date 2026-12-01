import { afterEach, describe, expect, test } from "bun:test";
import {
  INTERACTION_TTL_MS,
  KEYLESS_INTERACTION_OWNER,
  MAX_INTERACTION_BYTES,
  MAX_INTERACTION_STORE_BYTES,
  MAX_OWNER_INTERACTION_BYTES,
  MAX_OWNER_INTERACTIONS,
  clearInteractionsForTests,
  evictOldestInteractionForBudget,
  forgetInteraction,
  interactionsRetainedStoreSnapshot,
  recallInteraction,
  rememberInteraction,
} from "../../src/server/gemini-interactions-store";
import { APP_OWNED_RETAINED_STORE_REGISTRATIONS } from "../../src/lib/app-owned-memory-stores";

const entry = (id: string, owner: string, text = "hi") => ({ id, owner, history: [{ role: "user", content: text }], resource: { id, steps: [] } });

afterEach(() => clearInteractionsForTests());

describe("stored Gemini interactions", () => {
  test("the store is on the app-owned memory roster as an evictable continuation", () => {
    const row = APP_OWNED_RETAINED_STORE_REGISTRATIONS.find(registration => registration.id === "gemini_interactions");
    expect(row).toMatchObject({ category: "continuation", passiveEvictable: true });
  });

  test("an entry is visible only to its owner", () => {
    expect(rememberInteraction(entry("a", "owner-1"), 1_000)).toBe(true);
    expect(recallInteraction("a", "owner-1", 1_001)?.history).toEqual([{ role: "user", content: "hi" }]);
    expect(rememberInteraction(entry("a", "owner-2", "different"), 1_001)).toBe(false);
    expect(recallInteraction("a", "owner-2", 1_001)).toBeUndefined();
    expect(recallInteraction("a", undefined, 1_001)).toBeUndefined();
    expect(forgetInteraction("a", "owner-2", 1_001)).toBe(false);
    expect(forgetInteraction("a", "owner-1", 1_001)).toBe(true);
    expect(recallInteraction("a", "owner-1", 1_002)).toBeUndefined();
  });

  test("entries expire 24 hours after their last write", () => {
    rememberInteraction(entry("a", "o"), 0);
    expect(recallInteraction("a", "o", INTERACTION_TTL_MS - 1)).toBeDefined();
    expect(recallInteraction("a", "o", INTERACTION_TTL_MS)).toBeUndefined();
    expect(interactionsRetainedStoreSnapshot().count).toBe(0);
  });

  test("an entry over the per-entry cap, or over a smaller caller cap, is refused and nothing else changes", () => {
    rememberInteraction(entry("a", "o"), 0);
    expect(rememberInteraction(entry("big", "o", "x".repeat(MAX_INTERACTION_BYTES)), 1)).toBe(false);
    expect(rememberInteraction(entry("mid", "o", "x".repeat(2_000)), 1, 1_000)).toBe(false);
    expect(recallInteraction("big", "o", 2)).toBeUndefined();
    expect(recallInteraction("a", "o", 2)).toBeDefined();
  });

  test("an owner at its cap evicts its own oldest entry, never another owner's", () => {
    rememberInteraction(entry("other", "o2"), 0);
    for (let i = 0; i < MAX_OWNER_INTERACTIONS; i++) rememberInteraction(entry("o1-" + i, "o1"), 1 + i);
    rememberInteraction(entry("o1-new", "o1"), 10_000);
    expect(recallInteraction("o1-0", "o1", 10_001)).toBeUndefined();
    expect(recallInteraction("o1-1", "o1", 10_001)).toBeDefined();
    expect(recallInteraction("o1-new", "o1", 10_001)).toBeDefined();
    expect(recallInteraction("other", "o2", 10_001)).toBeDefined();
  });

  test("keyless writes preserve retained history at capacity and reuse expired space", () => {
    for (let i = 0; i < MAX_OWNER_INTERACTIONS; i++) {
      expect(rememberInteraction(entry(String(i), KEYLESS_INTERACTION_OWNER), i)).toBe(true);
    }
    expect(rememberInteraction(entry("0", KEYLESS_INTERACTION_OWNER, "updated"), 0)).toBe(true);
    const next = entry("next", KEYLESS_INTERACTION_OWNER);
    expect(rememberInteraction(next, MAX_OWNER_INTERACTIONS)).toBe(false);
    expect(recallInteraction("0", KEYLESS_INTERACTION_OWNER, MAX_OWNER_INTERACTIONS)).toBeDefined();
    expect(recallInteraction("next", KEYLESS_INTERACTION_OWNER, MAX_OWNER_INTERACTIONS)).toBeUndefined();
    expect(rememberInteraction(next, INTERACTION_TTL_MS)).toBe(true);
    expect(recallInteraction("1", KEYLESS_INTERACTION_OWNER, INTERACTION_TTL_MS)).toBeDefined();
    expect(interactionsRetainedStoreSnapshot().count).toBe(MAX_OWNER_INTERACTIONS);
  });

  test.each(["new", "current"])("a refused write to %s preserves every retained turn and its accounting", id => {
    const owner = KEYLESS_INTERACTION_OWNER;
    // Three records of this size cannot share the owner budget, even after retiring all eligible turns.
    const section = "x".repeat(Math.floor(MAX_OWNER_INTERACTION_BYTES / 3) + 1);
    expect(rememberInteraction(entry("report-a", owner, section), 1)).toBe(true);
    expect(rememberInteraction(entry("report-b", owner, section), 2)).toBe(true);
    expect(rememberInteraction(entry("root", owner, "first"), 3)).toBe(true);
    expect(rememberInteraction({ ...entry("current", owner, "second"), previous: "root" }, 4)).toBe(true);
    const before = interactionsRetainedStoreSnapshot();
    const previous = id === "new" ? "current" : "root";

    expect(rememberInteraction({ ...entry(id, owner, section), previous }, 5)).toBe(false);
    expect(interactionsRetainedStoreSnapshot()).toEqual(before);
    expect(recallInteraction("root", owner, 6)?.history).toEqual(entry("root", owner, "first").history);
    expect(recallInteraction("current", owner, 6)?.history).toEqual(entry("current", owner, "second").history);
    expect(recallInteraction("report-a", owner, 6)?.resource.id).toBe("report-a");
    expect(recallInteraction("report-b", owner, 6)?.resource.id).toBe("report-b");
    expect(recallInteraction("new", owner, 6)).toBeUndefined();
  });

  test("a keyless branch can progress at capacity while a sibling tip remains available", () => {
    const owner = KEYLESS_INTERACTION_OWNER;
    expect(rememberInteraction(entry("root", owner), 0)).toBe(true);
    expect(rememberInteraction({ ...entry("left", owner, "plan A"), previous: "root" }, 1)).toBe(true);
    expect(rememberInteraction({ ...entry("right", owner, "plan B"), previous: "root" }, 2)).toBe(true);
    for (let i = 3; i < MAX_OWNER_INTERACTIONS; i++) {
      expect(rememberInteraction(entry(`separate-${i}`, owner), i)).toBe(true);
    }
    const now = MAX_OWNER_INTERACTIONS;
    expect(rememberInteraction({ ...entry("right-2", owner), previous: "right" }, now)).toBe(true);
    expect(rememberInteraction({ ...entry("right-3", owner), previous: "right-2" }, now + 1)).toBe(true);
    expect(recallInteraction("left", owner, now + 2)?.history).toEqual(entry("left", owner, "plan A").history);
    expect(recallInteraction("right-3", owner, now + 2)).toBeDefined();
    expect(interactionsRetainedStoreSnapshot().count).toBe(MAX_OWNER_INTERACTIONS);
  });

  test("deleting an intermediate turn keeps its older predecessor eligible and frees the id for a new conversation", () => {
    const owner = KEYLESS_INTERACTION_OWNER;
    expect(rememberInteraction(entry("root", owner), 1)).toBe(true);
    expect(rememberInteraction({ ...entry("middle", owner), previous: "root" }, 2)).toBe(true);
    expect(rememberInteraction({ ...entry("tip", owner), previous: "middle" }, 3)).toBe(true);
    expect(forgetInteraction("middle", owner, 4)).toBe(true);
    expect(rememberInteraction(entry("middle", owner, "unrelated"), 5)).toBe(true);
    for (let i = 3; i < MAX_OWNER_INTERACTIONS; i++) {
      expect(rememberInteraction(entry(`other-${i}`, owner), 6)).toBe(true);
    }
    expect(rememberInteraction({ ...entry("next", owner), previous: "tip" }, 7)).toBe(true);
    expect(recallInteraction("root", owner, 7)).toBeUndefined();
    expect(recallInteraction("tip", owner, 7)).toBeDefined();
    expect(rememberInteraction({ ...entry("later", owner), previous: "next" }, 8)).toBe(true);
    expect(rememberInteraction({ ...entry("latest", owner), previous: "later" }, 9)).toBe(true);
    expect(recallInteraction("middle", owner, 9)?.history).toEqual(entry("middle", owner, "unrelated").history);
  });

  test("a long keyless conversation keeps its newest turn past 16 MiB without touching another conversation", () => {
    const turn = { role: "user", content: "x".repeat(20_000) };
    expect(rememberInteraction(entry("other", KEYLESS_INTERACTION_OWNER), 0)).toBe(true);
    const history: Record<string, unknown>[] = [];
    for (let i = 0; i < 60; i++) {
      history.push(turn);
      const previous = i === 0 ? {} : { previous: `t${i - 1}` };
      expect(rememberInteraction({ id: `t${i}`, owner: KEYLESS_INTERACTION_OWNER, history: [...history], resource: {}, ...previous }, 1 + i)).toBe(true);
    }
    expect(recallInteraction("t59", KEYLESS_INTERACTION_OWNER, 100)?.history).toHaveLength(60);
    expect(recallInteraction("t0", KEYLESS_INTERACTION_OWNER, 100)).toBeUndefined();
    expect(recallInteraction("other", KEYLESS_INTERACTION_OWNER, 100)).toBeDefined();
  });

  test("the app-owned budget sees every byte as evictable and evicts oldest first", () => {
    rememberInteraction(entry("a", "o"), 5);
    rememberInteraction(entry("b", "o"), 6);
    const snapshot = interactionsRetainedStoreSnapshot();
    expect(snapshot).toMatchObject({ count: 2, pinnedBytes: 0, oldestAt: 5 });
    expect(snapshot.evictableBytes).toBe(snapshot.bytes);
    expect(evictOldestInteractionForBudget()).toBeGreaterThan(0);
    expect(recallInteraction("a", "o", 7)).toBeUndefined();
    expect(recallInteraction("b", "o", 7)).toBeDefined();
  });

  test("rewriting an id replaces it and keeps the accounting exact", () => {
    rememberInteraction(entry("a", "o", "one"), 0);
    rememberInteraction(entry("a", "o", "two"), 1);
    expect(recallInteraction("a", "o", 2)?.history).toEqual([{ role: "user", content: "two" }]);
    expect(interactionsRetainedStoreSnapshot().count).toBe(1);
    forgetInteraction("a", "o", 3);
    expect(interactionsRetainedStoreSnapshot()).toMatchObject({ count: 0, bytes: 0 });
  });
});

describe("stored Gemini interactions at the global limit", () => {
  test("refusing a keyed turn at the global byte limit removes only expired entries", () => {
    expect(rememberInteraction(entry("expired", "old-owner"), 0)).toBe(true);
    const expiredBytes = recallInteraction("expired", "old-owner", 0)!.bytes;
    const section = "x".repeat(MAX_INTERACTION_BYTES - 1024);
    const reports = MAX_INTERACTION_STORE_BYTES / MAX_INTERACTION_BYTES;
    for (let i = 0; i < reports; i++) {
      expect(rememberInteraction(entry(`report-${i}`, `owner-${i}`, section), 1)).toBe(true);
    }
    expect(rememberInteraction(entry("original", "writer"), 2)).toBe(true);
    const before = interactionsRetainedStoreSnapshot();

    expect(rememberInteraction(entry("next", "writer", "x".repeat(reports * 1024)), INTERACTION_TTL_MS)).toBe(false);
    expect(interactionsRetainedStoreSnapshot()).toEqual({
      ...before, count: before.count - 1, bytes: before.bytes - expiredBytes, evictableBytes: before.evictableBytes - expiredBytes, oldestAt: 1,
    });
    expect(recallInteraction("expired", "old-owner", INTERACTION_TTL_MS)).toBeUndefined();
    expect(recallInteraction("original", "writer", INTERACTION_TTL_MS)).toBeDefined();
    expect(recallInteraction("next", "writer", INTERACTION_TTL_MS)).toBeUndefined();
  });

  test("a full store never evicts another owner's entry; the writer evicts its own oldest or keeps nothing", () => {
    for (let owner = 0; owner < 5; owner++) {
      for (let n = 0; n < MAX_OWNER_INTERACTIONS; n++) {
        const ownerId = owner === 0 && n === 0 ? KEYLESS_INTERACTION_OWNER : `owner-${owner}`;
        expect(rememberInteraction(entry(`o${owner}-${n}`, ownerId), 1_000 + n)).toBe(true);
      }
    }
    expect(interactionsRetainedStoreSnapshot().count).toBe(1_000);
    expect(rememberInteraction(entry("shared-new", KEYLESS_INTERACTION_OWNER), 5_000)).toBe(false);
    // A newcomer owns nothing to evict, so its interaction is not kept and nobody loses history.
    expect(rememberInteraction(entry("new", "owner-new"), 5_000)).toBe(false);
    expect(recallInteraction("o0-0", KEYLESS_INTERACTION_OWNER, 5_001)).toBeDefined();
    // An owner already in the store makes room from its own entries.
    expect(rememberInteraction(entry("o1-next", "owner-1"), 5_002)).toBe(true);
    expect(recallInteraction("o1-0", "owner-1", 5_003)).toBeUndefined();
    expect(recallInteraction("o0-0", KEYLESS_INTERACTION_OWNER, 5_003)).toBeDefined();
    expect(interactionsRetainedStoreSnapshot().count).toBe(1_000);
  });
});
