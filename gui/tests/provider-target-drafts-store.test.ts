import { expect, test } from "bun:test";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";
import {
  createProviderDraftStore,
  draftRequestPacing,
  providerSettingsDraftFromItem,
  providerSettingsDeltaPatch,
  providerSettingsDirty,
  providerSettingsFieldsDirty,
  providerSettingsPacingDirty,
  mergeProviderPacing,
  providerDraftTargetLabel,
  rebaseProviderSettingsDraft,
} from "../src/provider-workspace/target-drafts";
import { threeWayMergeJson } from "../src/provider-workspace/provider-draft-merge";

function provider(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    name: "shared-provider",
    adapter: "openai-chat",
    baseUrl: "https://a.example.test/v1",
    authMode: "key",
    note: "saved",
    hasApiKey: true,
    ...overrides,
  } as WorkspaceItem;
}

function chatgpt(policy?: WorkspaceItem["transientRetryOn5xx"]): WorkspaceItem {
  return provider({ name: "openai", adapter: "openai-responses", authMode: "forward",
    baseUrl: "https://chatgpt.com/backend-api/codex", transientRetryOn5xx: policy });
}

test("ChatGPT settings display retries and save total sends including the first", () => {
  const saved = chatgpt({ attempts: 5 });
  const baseline = providerSettingsDraftFromItem(saved);
  expect(baseline.subscriptionRetries).toBe("4");
  for (const retries of ["0", "9", ""]) {
    const draft = { ...baseline, subscriptionRetries: retries };
    const { patch } = providerSettingsDeltaPatch(draft, baseline, saved, saved.baseUrl);
    expect(patch).toEqual({ transientRetryOn5xx: { edit: { attempts: retries === "" ? null : Number(retries) + 1 } } });
  }
});

test("ChatGPT settings preserve and patch the pre-output hold window", () => {
  const saved = chatgpt({ attempts: 3, holdMaxMs: 90_000 });
  const baseline = providerSettingsDraftFromItem(saved);
  expect(baseline.subscriptionRetryHoldMs).toBe("90000");
  const draft = { ...baseline, subscriptionRetryHoldMs: "60000" };
  expect(providerSettingsDeltaPatch(draft, baseline, saved, saved.baseUrl).patch)
    .toEqual({ transientRetryOn5xx: { edit: { holdMaxMs: 60000 } } });

  const cleared = { ...baseline, subscriptionRetryHoldMs: "" };
  expect(providerSettingsDeltaPatch(cleared, baseline, saved, saved.baseUrl).patch)
    .toEqual({ transientRetryOn5xx: { edit: { holdMaxMs: null } } });
});

test("each retry control sends only its own change", () => {
  const policy = { attempts: 3, holdMaxMs: 90000, overloadBackoff: "extended" } as const;
  const saved = chatgpt(policy);
  const baseline = providerSettingsDraftFromItem(saved);
  const patch = (changes: Partial<typeof baseline>) =>
    providerSettingsDeltaPatch({ ...baseline, ...changes }, baseline, saved, saved.baseUrl).patch;
  expect(patch({ subscriptionRetryHoldMs: "60000" })).toEqual({ transientRetryOn5xx: { edit: { holdMaxMs: 60000 } } });
  expect(patch({ extendedOverloadWait: false })).toEqual({ transientRetryOn5xx: { edit: { overloadBackoff: null } } });
  expect(patch({ subscriptionRetries: "5" })).toEqual({ transientRetryOn5xx: { edit: { attempts: 6 } } });
});

test("ChatGPT drafts display the default until an enabled send total is configured", () => {
  for (const transientRetryOn5xx of [undefined, {}, { enabled: true }, { enabled: false, attempts: 4 }]) {
    const saved = chatgpt(transientRetryOn5xx);
    expect(providerSettingsDraftFromItem(saved).subscriptionRetries).toBe("");
  }
});

test("a retry selection takes precedence over a disabled policy without restoring a hidden wait", () => {
  const saved = chatgpt({ enabled: false, attempts: 6, holdMaxMs: 45_000, overloadBackoff: "extended" });
  const baseline = providerSettingsDraftFromItem(saved);
  const patch = (changes: Partial<typeof baseline>) =>
    providerSettingsDeltaPatch({ ...baseline, ...changes }, baseline, saved, saved.baseUrl).patch;
  expect(patch({ note: "edited" })).toEqual({ note: "edited" });
  expect(patch({ subscriptionRetryHoldMs: "60000" })).toEqual({
    transientRetryOn5xx: { edit: { holdMaxMs: 60_000 } },
  });
  for (const retries of ["0", "2", "5"]) {
    expect(patch({ subscriptionRetries: retries })).toEqual({
      transientRetryOn5xx: { edit: { attempts: Number(retries) + 1 } },
    });
  }
  expect(saved.transientRetryOn5xx?.enabled).toBe(false);
});

test("selecting retries cannot inherit a wait hidden by an absent or single-send budget", () => {
  for (const attempts of [undefined, 1]) {
    const saved = chatgpt({ attempts, overloadBackoff: "extended" });
    const baseline = providerSettingsDraftFromItem(saved);
    const selected = { ...baseline, subscriptionRetries: "2" };
    expect(providerSettingsDeltaPatch(selected, baseline, saved, saved.baseUrl).patch)
      .toEqual({ transientRetryOn5xx: { edit: { attempts: 3 } } });
  }
});

test("resetting the retry count keeps the independent Pool hold, including a simultaneous edit", () => {
  const saved = chatgpt({ attempts: 3, holdMaxMs: 45_000, overloadBackoff: "extended" });
  const baseline = providerSettingsDraftFromItem(saved);
  for (const [hold, expected] of [["45000", undefined], ["90000", 90_000], ["", null]] as const) {
    const draft = { ...baseline, subscriptionRetries: "", subscriptionRetryHoldMs: hold, extendedOverloadWait: false };
    expect(providerSettingsDeltaPatch(draft, baseline, saved, saved.baseUrl).patch).toEqual({
      transientRetryOn5xx: { edit: { attempts: null, ...(expected === undefined ? {} : { holdMaxMs: expected }) } },
    });
  }
});

test("timing can be reset independently and is discarded when retries are disabled", () => {
  const policy = { enabled: true, attempts: 3, overloadBackoff: "extended" } as const;
  const saved = chatgpt(policy);
  const baseline = providerSettingsDraftFromItem(saved);
  expect(baseline.extendedOverloadWait).toBe(true);
  expect(providerSettingsDirty(baseline, saved)).toBe(false);
  const patchFor = (changes: Partial<typeof baseline>) =>
    providerSettingsDeltaPatch({ ...baseline, ...changes }, baseline, saved, saved.baseUrl).patch;
  expect(patchFor({})).toEqual({});
  expect(patchFor({ extendedOverloadWait: false })).toEqual({ transientRetryOn5xx: { edit: { overloadBackoff: null } } });
  expect(patchFor({ subscriptionRetries: "1" })).toEqual({ transientRetryOn5xx: { edit: { attempts: 2 } } });
  expect(patchFor({ subscriptionRetries: "0" })).toEqual({ transientRetryOn5xx: { edit: { attempts: 1 } } });
  expect(patchFor({ subscriptionRetries: "" })).toEqual({ transientRetryOn5xx: { edit: { attempts: null } } });
});

test("a timing-only edit uses the current retry count and cannot restore disabled retries", () => {
  const saved = chatgpt({ attempts: 3 });
  const baseline = providerSettingsDraftFromItem(saved);
  const draft = { ...baseline, extendedOverloadWait: true };
  const patchAfter = (attempts: number) => providerSettingsDeltaPatch(draft, baseline, {
    ...saved, transientRetryOn5xx: { attempts },
  }, saved.baseUrl).patch;
  expect(patchAfter(5)).toEqual({ transientRetryOn5xx: { edit: { overloadBackoff: "extended" } } });
  expect(patchAfter(1)).toEqual({});
});

test("a parked subscription draft cannot opt a replacement key provider into retries", () => {
  const original = chatgpt({ attempts: 3 });
  const baseline = providerSettingsDraftFromItem(original);
  const draft = { ...baseline, note: "edited", subscriptionRetries: "4", subscriptionRetryHoldMs: "55000",
    codexDaybreakModel: "blue", extendedOverloadWait: true };
  for (const changed of [{ authMode: "key" }, { baseUrl: "https://other.example.test/v1" }, { adapter: "openai-chat" }]) {
    const saved = { ...original, ...changed, transientRetryOn5xx: { enabled: false, attempts: 4 } };
    const latest = providerSettingsDraftFromItem(saved);
    const kept = rebaseProviderSettingsDraft(baseline, draft, latest);
    expect(kept).toEqual({ ...latest, note: "edited" });
    expect(providerSettingsDeltaPatch(kept, latest, saved, saved.baseUrl).patch).toEqual({ note: "edited" });
    expect(providerSettingsDeltaPatch(draft, baseline, saved, draft.baseUrl).patch).toEqual({ note: "edited" });
  }
  for (const changed of [{ authMode: "key" }, { baseUrl: "https://other.example.test/v1" }]) {
    const next = { ...draft, ...changed };
    const { patch } = providerSettingsDeltaPatch(next, baseline, original, next.baseUrl);
    expect(patch).toEqual({ ...changed, note: "edited" });
  }
  const endpoint = "https://other.example.test/v1";
  expect(providerSettingsDeltaPatch(draft, baseline, original, endpoint).patch)
    .toEqual({ baseUrl: endpoint, note: "edited" });
});

test("a kept timing edit cannot outlive the retry picker", () => {
  const baseline = providerSettingsDraftFromItem(chatgpt({ attempts: 3 }));
  for (const policy of [{ enabled: false, attempts: 4 }, { attempts: 1 }]) {
    const latest = providerSettingsDraftFromItem(chatgpt(policy));
    const kept = rebaseProviderSettingsDraft(baseline, { ...baseline, extendedOverloadWait: true }, latest);
    expect(kept.extendedOverloadWait).toBe(false);
  }
});

test("the draft store isolates a same-name provider on two targets", () => {
  const store = createProviderDraftStore();
  const draftA = providerSettingsDraftFromItem(provider());
  const draftB = { ...draftA, note: "B draft" };
  store.write("/a", "shared-provider", { draft: draftA, baseline: draftA });
  store.write("/b", "shared-provider", { draft: draftB, baseline: draftB });

  expect(store.read("/a", "shared-provider")?.draft.note).toBe("saved");
  expect(store.read("/b", "shared-provider")?.draft.note).toBe("B draft");
  store.clear("/a", "shared-provider");
  expect(store.read("/a", "shared-provider")).toBeUndefined();
  expect(store.read("/b", "shared-provider")?.draft.note).toBe("B draft");
});

test("only applicable fields make the Settings draft dirty", () => {
  const saved = provider();
  const draft = providerSettingsDraftFromItem(saved);
  expect(providerSettingsFieldsDirty(draft, saved)).toBe(false);

  expect(providerSettingsFieldsDirty({ ...draft, note: "edited" }, saved)).toBe(true);
  // Vertex project/location are not part of an openai-chat provider's saved shape.
  expect(providerSettingsFieldsDirty({ ...draft, project: "ignored", location: "ignored" }, saved)).toBe(false);
  // Anthropic-only key transport is likewise not applicable here.
  expect(providerSettingsFieldsDirty({ ...draft, apiKeyTransport: "bearer" }, saved)).toBe(false);
});

test("pacing is its own dirty axis and ignores model/key order", () => {
  const saved = provider({ requestPacing: {
    enabled: true,
    requestsPerMinute: 30,
    models: { beta: { minIntervalMs: 20 }, alpha: { maxConcurrentRequests: 2 } },
    keys: { requestsPerMinute: 10 },
  } });
  const draft = providerSettingsDraftFromItem(saved);
  draft.pacingModels = { alpha: { maxConcurrentRequests: 2 }, beta: { minIntervalMs: 20 } };
  expect(providerSettingsPacingDirty(draft, saved)).toBe(false);
  expect(providerSettingsFieldsDirty(draft, saved)).toBe(false);
  expect(providerSettingsDirty(draft, saved)).toBe(false);

  draft.pacingRpm = "31";
  expect(providerSettingsPacingDirty(draft, saved)).toBe(true);
  expect(providerSettingsFieldsDirty(draft, saved)).toBe(false);
  expect(providerSettingsDirty(draft, saved)).toBe(true);
  expect(draftRequestPacing(draft).requestsPerMinute).toBe(31);
});

test("an omitted liveModels value and an explicit true are the same saved state", () => {
  const omitted = provider();
  const draft = providerSettingsDraftFromItem(omitted);
  expect(draft.liveModels).toBe(true);
  expect(providerSettingsFieldsDirty(draft, provider({ liveModels: true }))).toBe(false);
  expect(providerSettingsFieldsDirty(draft, provider({ liveModels: false }))).toBe(true);
});

test("a newer mount owns the entry and a stale completion cannot write or clear it", () => {
  const store = createProviderDraftStore();
  const base = providerSettingsDraftFromItem(provider());
  const first = Symbol("first");
  const second = Symbol("second");
  store.claim("/a", "shared-provider", first, { draft: base, baseline: base });
  expect(store.writeOwned("/a", "shared-provider", first, { draft: { ...base, note: "first edit" }, baseline: base })).toBe(true);

  const claimed = store.claim("/a", "shared-provider", second, { draft: base, baseline: base });
  expect(claimed.draft.note).toBe("first edit");
  expect(store.writeOwned("/a", "shared-provider", first, { draft: base, baseline: base })).toBe(false);
  expect(store.clearOwned("/a", "shared-provider", first)).toBe(false);
  expect(store.read("/a", "shared-provider")?.draft.note).toBe("first edit");

  expect(store.writeOwned("/a", "shared-provider", second, { draft: { ...base, note: "second edit" }, baseline: base })).toBe(true);
  expect(store.clearOwned("/a", "shared-provider", second)).toBe(true);
  expect(store.read("/a", "shared-provider")).toBeUndefined();
  expect(store.writeOwned("/a", "shared-provider", second, { draft: base, baseline: base })).toBe(false);
});

test("pacing merges different models and subfields independently", () => {
  const baseline = provider({ requestPacing: {
    enabled: true,
    models: { alpha: { requestsPerMinute: 10 }, beta: { requestsPerMinute: 20 } },
  } });
  const baselineDraft = providerSettingsDraftFromItem(baseline);
  const draft = { ...baselineDraft, pacingModels: { alpha: { requestsPerMinute: 11 }, beta: { requestsPerMinute: 20 } } };
  const merged = mergeProviderPacing(baselineDraft, draft, {
    enabled: true,
    models: { alpha: { requestsPerMinute: 10 }, beta: { requestsPerMinute: 99 }, gamma: { requestsPerMinute: 30 } },
  });
  expect(merged.models).toEqual({
    alpha: { requestsPerMinute: 11 },
    beta: { requestsPerMinute: 99 },
    gamma: { requestsPerMinute: 30 },
  });
});

test("JSON merge keeps prototype-named keys as own data and labels drop composite identity", () => {
  const latest = JSON.parse('{"__proto__":{"polluted":true},"provider":{"note":"saved"}}');
  const draft = JSON.parse('{"provider":{"note":"user"}}');
  const merged = threeWayMergeJson({}, latest, draft);
  expect(Object.hasOwn(merged.value as object, "__proto__")).toBe(true);
  expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  expect(providerDraftTargetLabel("https://hub.example\u0000key-material")).toBe("https://hub.example");
});
