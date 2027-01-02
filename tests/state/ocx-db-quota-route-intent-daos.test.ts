import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCompanionSettingsPatch, DEFAULT_COMPANION_SETTINGS } from "../../src/companion/settings";
import {
  readLocalRouteIntentOff,
  readRouteIntentReceiptStrict,
  readRouteIntentUnappliedProof,
} from "../../src/integrations/route-intent-state";
import { readInitialRouteIntent } from "../../src/integrations/route-intent-initial";
import {
  ROUTE_CLIENT_IDS,
  type HomeRouteIntentDocument,
  type RouteClientId,
  type RouteIntentState,
} from "../../src/link/route-intent";
import type { RouteIntentReceipt } from "../../src/integrations/route-intent-contract";
import { parseRouteIntentState } from "../../src/routing/route-intent-state";
import {
  ADVISOR_BUDGET_MAX_TASKS,
  ADVISOR_BUDGET_WINDOW_MS,
  ExternalSecretFileError,
  KIRO_VERDICT_TTL_MS,
  QUOTA_CACHE_MAX_AGE_MS,
  QUOTA_RESET_HARD_MAX_CLAIMS,
  QUOTA_RESET_MAX_CLAIMS,
  QuotaTagSaltMismatchError,
  advisorBudgetTaskDigest,
  claimQuotaResetDoc,
  clearClaudeProfileUsageDoc,
  clearRouteIntentUnappliedProofDoc,
  computeQuotaAccountTag,
  createVerifiedOcxDbBackup,
  deleteCodexAccountQuotaDoc,
  deleteJevPacingBucketDoc,
  exportLegacyQuotaResetStateJson,
  forgetObservedQuotaWindowsDoc,
  hasSeenQuotaResetDoc,
  importLegacyCompanionSettingsJson,
  importLegacyInitialRouteIntentJson,
  importLegacyLocalRouteIntentOffJson,
  importLegacyQuotaResetStateJson,
  importLegacyRouteIntentJson,
  importLegacyRouteIntentReceiptJson,
  importLegacyRouteIntentUnappliedProofJson,
  isAdvisorBudgetExhaustedDoc,
  listClaudeProfileUsageDocs,
  listCodexAccountQuotaDocs,
  listKiroQuotaVerdictDocs,
  listProviderAccountQuotaDocs,
  listRecentQuotaResetEventsDoc,
  loadClaudeProfileUsageDoc,
  loadClaudeUsageAdmissionDoc,
  loadCodexMainPolicyQuotaDoc,
  loadCodexQuotaHistoryDoc,
  loadCompanionSettingsDoc,
  loadInitialRouteIntentDoc,
  loadJevPacingBucketDoc,
  loadLocalRouteIntentOffDoc,
  loadOrCreateQuotaTagSalt,
  loadRouteIntentDoc,
  loadRouteIntentReceiptDoc,
  loadRouteIntentUnappliedProofDoc,
  ocxDbPathForHome,
  openOcxDb,
  quotaTagSaltPath,
  readLegacyAdvisorBudgetSqlite,
  readQuotaTagSalt,
  reconcileAdvisorBudgetHighWaterMark,
  recordQuotaResetEventDoc,
  reserveAdvisorBudgetDoc,
  saveClaudeProfileUsageDoc,
  saveClaudeUsageAdmissionDoc,
  saveCodexAccountQuotaDoc,
  saveCodexMainPolicyQuotaDoc,
  saveCodexQuotaHistoryDoc,
  saveJevPacingBucketDoc,
  serializeCompanionSettingsForLegacyMirror,
  serializeInitialRouteIntentForLegacyMirror,
  serializeLocalRouteIntentOffForLegacyMirror,
  serializeRouteIntentForLegacyMirror,
  serializeRouteIntentReceiptForLegacyMirror,
  serializeRouteIntentUnappliedProofForLegacyMirror,
  swapObservedQuotaWindowsDoc,
  upsertKiroQuotaVerdictDoc,
  upsertProviderAccountQuotaDoc,
} from "../../src/index";
import { removeTreeWithRetry } from "../helpers/remove-tree";

function assertSecretAbsentInSqliteFamily(dbPath: string, backupPath: string, secret: string): void {
  const needle = Buffer.from(secret, "utf8");
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, backupPath]) {
    if (!existsSync(path)) continue;
    expect(readFileSync(path).includes(needle)).toBe(false);
  }
}

function buildValidReceipt(): RouteIntentReceipt {
  const clients = {} as HomeRouteIntentDocument["clients"];
  const sources = {} as HomeRouteIntentDocument["sources"];
  const outcomes: RouteIntentReceipt["outcomes"] = [];
  for (const id of ROUTE_CLIENT_IDS) {
    clients[id] = { enabled: id === "codex" || id === "claude" };
    sources[id] = "builtin";
    outcomes.push({ client: id, outcome: "current" });
  }
  const document: HomeRouteIntentDocument = {
    version: 1,
    home: { name: "test-home", version: "2.100.0" },
    clients,
    sources,
  };
  return {
    version: 1,
    document,
    clients,
    sources,
    selectedClients: ["codex", "claude"] as RouteClientId[],
    outcomes,
    appliedAt: "2027-01-02T12:00:00.000Z",
    appliedRouteIntentDigest: "a".repeat(64),
    linkId: "lnk_0123456789abcdef",
  };
}

let root = "";

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-db-quota-route-")));
});

afterEach(() => {
  if (root) removeTreeWithRetry(root);
});

describe("ocx.db quota DAOs and external salt isolation (P10-23)", () => {
  test("isolates quota-tag.salt outside ocx.db/WAL/backups (Trap T9) and prevents duplicate reset notifications across ts/rust engine switches", () => {
    const dbPath = ocxDbPathForHome(root);
    const handle = openOcxDb({ path: dbPath });
    const now = 1_700_000_000_000;
    const legacySalt = "f0e1d2c3b4a5968778695a4b3c2d1e0f";

    const legacyResetJson = JSON.stringify({
      version: 1,
      accountSalt: legacySalt,
      claims: { "codex:acct1:weekly:1700086400000": { at: now - 1000, resetAt: now + 86_400_000 } },
      events: [{ scope: "codex", accountTag: "tag-1", window: "weekly", detectedAt: now - 1000 }],
      observed: { "codex\0tag-1": [{ window: "5h", percent: 42, resetAt: now + 3600_000 }] },
    });

    const imported = importLegacyQuotaResetStateJson(handle, root, legacyResetJson, { nowMs: now, engine: "ts" });
    expect(imported).toEqual({ importedClaims: 1, saltMigrated: true });
    expect(readQuotaTagSalt(root)).toBe(legacySalt);
    if (process.platform !== "win32") {
      expect(statSync(quotaTagSaltPath(root)).mode & 0o777).toBe(0o600);
    }

    expect(hasSeenQuotaResetDoc(handle, "codex:acct1:weekly:1700086400000")).toBe(true);
    expect(
      claimQuotaResetDoc(handle, "codex:acct1:weekly:1700086400000", now, {
        resetAtMs: now + 86_400_000,
        nowMs: now,
        engine: "rust",
      }),
    ).toBe(false);

    expect(
      claimQuotaResetDoc(handle, "codex:acct2:5h:1700005000000", now, {
        resetAtMs: now + 5_000_000.4,
        nowMs: now,
        engine: "rust",
      }),
    ).toBe(true);
    expect(
      claimQuotaResetDoc(handle, "codex:acct2:5h:1700005000000", now + 10, {
        resetAtMs: now + 5_000_001,
        nowMs: now + 10,
        engine: "ts",
      }),
    ).toBe(false);

    expect(computeQuotaAccountTag(legacySalt, "codex", "alice@example.com")).toMatch(/^[a-f0-9]{64}$/);
    expect(() => loadOrCreateQuotaTagSalt(root, "00001111222233334444555566667777")).toThrow(QuotaTagSaltMismatchError);

    const backup = createVerifiedOcxDbBackup(handle, { fromVersion: 1, toVersion: 1, nowUnixMs: now });
    assertSecretAbsentInSqliteFamily(dbPath, backup.path, legacySalt);

    const exportedWithoutSalt = JSON.parse(exportLegacyQuotaResetStateJson(handle)) as Record<string, unknown>;
    expect(exportedWithoutSalt.accountSalt).toBeUndefined();
    const exportedWithSalt = JSON.parse(
      exportLegacyQuotaResetStateJson(handle, { homeDir: root, includeExternalSalt: true }),
    ) as Record<string, unknown>;
    expect(exportedWithSalt.accountSalt).toBe(legacySalt);

    const prev = swapObservedQuotaWindowsDoc(handle, "codex", "tag-1", [{ window: "weekly", percent: 10, resetAt: now + 1000 }], {
      nowMs: now,
      retainAbsentShortWindow: true,
    });
    expect(prev).toHaveLength(1);
    expect(forgetObservedQuotaWindowsDoc(handle, "codex", "tag-1", { nowMs: now })).toBe(1);
    expect(hasSeenQuotaResetDoc(handle, "codex:acct1:weekly:1700086400000")).toBe(true);

    recordQuotaResetEventDoc(
      handle,
      { scope: "codex", accountTag: "tag-2", window: "5h", detectedAt: now } as unknown as Parameters<typeof recordQuotaResetEventDoc>[1],
      { nowMs: now },
    );
    expect(listRecentQuotaResetEventsDoc(handle, 2)).toHaveLength(2);

    if (process.platform !== "win32") {
      chmodSync(quotaTagSaltPath(root), 0o644);
      expect(() => readQuotaTagSalt(root)).toThrow(ExternalSecretFileError);
    }
    handle.close();
  });

  test("enforces 4-phase quota reset claim pruning without evicting live claims before settled ones", () => {
    const handle = openOcxDb({ path: ocxDbPathForHome(root) });
    const now = 1_700_000_000_000;

    for (let i = 0; i < QUOTA_RESET_MAX_CLAIMS + 5; i += 1) {
      expect(
        claimQuotaResetDoc(handle, `settled-${i}`, now - 10_000 + i, {
          resetAtMs: now - 1_000,
          nowMs: now,
        }),
      ).toBe(true);
    }
    expect(hasSeenQuotaResetDoc(handle, "settled-0")).toBe(false);
    expect(hasSeenQuotaResetDoc(handle, `settled-${QUOTA_RESET_MAX_CLAIMS + 4}`)).toBe(true);

    expect(
      claimQuotaResetDoc(handle, "ancient-settled", now - 100 * 86_400_000, {
        resetAtMs: now - 95 * 86_400_000,
        nowMs: now,
      }),
    ).toBe(false);

    for (let i = 0; i < QUOTA_RESET_HARD_MAX_CLAIMS + 2; i += 1) {
      claimQuotaResetDoc(handle, `live-${i}`, now, {
        resetAtMs: now + 10_000 + i * 1000,
        nowMs: now,
      });
    }
    expect(hasSeenQuotaResetDoc(handle, "live-0")).toBe(true);
    expect(hasSeenQuotaResetDoc(handle, `live-${QUOTA_RESET_HARD_MAX_CLAIMS + 1}`)).toBe(false);
    handle.close();
  });

  test("handles Codex quota multi-TTL, provider quota & Kiro verdicts, JEV pacing history, and Claude CLI usage state", () => {
    const handle = openOcxDb({ path: ocxDbPathForHome(root) });
    const now = 1_700_000_000_000;
    const hex64 = "b".repeat(64);

    saveCodexAccountQuotaDoc(
      handle,
      { accountId: "acct-1", quota: { updatedAt: now, weeklyPercent: 25, shortPercent: 10 } },
      now,
    );
    saveCodexMainPolicyQuotaDoc(handle, { identityKey: hex64, quota: { updatedAt: now, weeklyPercent: 5 } }, now);
    saveCodexQuotaHistoryDoc(handle, { accounts: { "acct-1": { samples: [1, 2] } } }, now);

    expect(listCodexAccountQuotaDocs(handle, now + 1000)).toHaveLength(1);
    expect(listCodexAccountQuotaDocs(handle, now + QUOTA_CACHE_MAX_AGE_MS + 1)).toEqual([]);
    expect(loadCodexMainPolicyQuotaDoc(handle)?.identityKey).toBe(hex64);
    expect(loadCodexQuotaHistoryDoc(handle)).toEqual({ accounts: { "acct-1": { samples: [1, 2] } } });
    expect(deleteCodexAccountQuotaDoc(handle, "acct-1")).toBe(1);

    expect(() =>
      upsertProviderAccountQuotaDoc(
        handle,
        { key: "anthropic\0acct-1", quota: { updatedAt: now }, anthropicCredentialKey: ["raw", "credential", "value"].join("-") },
        now,
      ),
    ).toThrow(RangeError);
    upsertProviderAccountQuotaDoc(
      handle,
      { key: "anthropic\0acct-1", quota: { updatedAt: now, weeklyPercent: 30 }, anthropicCredentialKey: hex64 },
      now,
    );
    expect(listProviderAccountQuotaDocs(handle, now + 1000)).toHaveLength(1);

    upsertKiroQuotaVerdictDoc(
      handle,
      "kiro\0acct-k",
      { exhausted: true, identity: hex64, observedAt: now, resetAt: now + 300_000.4 },
      now,
    );
    expect(listKiroQuotaVerdictDocs(handle, now + 1000)[0]?.verdict.resetAt).toBe(now + 300_001);
    expect(listKiroQuotaVerdictDocs(handle, now + KIRO_VERDICT_TTL_MS + 1)).toEqual([]);

    saveJevPacingBucketDoc(
      handle,
      {
        provider: "codex",
        accountId: "acct-1",
        lineage: "lin-1",
        series: { weekly: [{ at: now - 1000, percent: 15, resetAt: now + 10 * 86_400_000 }] },
        periods: { monthly: { at: now - 1000, resetAt: now + 20 * 86_400_000 } },
      },
      now,
    );
    const after9Days = loadJevPacingBucketDoc(handle, "codex", "acct-1", now + 9 * 86_400_000);
    expect(after9Days?.series.weekly).toBeUndefined();
    expect(after9Days?.periods.monthly?.resetAt).toBe(now + 20 * 86_400_000);
    expect(deleteJevPacingBucketDoc(handle, "codex", "acct-1")).toBe(1);

    saveClaudeUsageAdmissionDoc(
      handle,
      { identity: "claude-id-1", checkedAt: now + 0.9, refusalUntil: now + 5000.2, modelRefusals: { opus: now + 9000.1 } },
      { nowMs: now },
    );
    const adm = loadClaudeUsageAdmissionDoc(handle, "claude-id-1");
    expect(adm?.checkedAt).toBe(now);
    expect(adm?.refusalUntil).toBe(now + 5001);
    expect(adm?.modelRefusals?.opus).toBe(now + 9001);

    saveClaudeProfileUsageDoc(
      handle,
      "work",
      { identity: "id-w", checkedAt: now, status: "ok", detail: "healthy" },
      { nowMs: now },
    );
    saveClaudeProfileUsageDoc(
      handle,
      "personal",
      { identity: "id-p", checkedAt: now, status: "quota_exhausted" },
      { nowMs: now },
    );
    expect(Object.keys(listClaudeProfileUsageDocs(handle)).sort()).toEqual(["personal", "work"]);
    expect(clearClaudeProfileUsageDoc(handle, "work")).toBe(1);
    expect(loadClaudeProfileUsageDoc(handle, "work")).toBeNull();
    expect(loadClaudeProfileUsageDoc(handle, "personal")?.status).toBe("quota_exhausted");
    handle.close();
  });
});

describe("ocx.db companion, route-intent, and advisor-budget DAOs (P10-24 & P10-25)", () => {
  test("preserves unknown forward fields in ocx.db while legacy mirror serializers emit strictly closed key sets (Trap T11)", () => {
    const handle = openOcxDb({ path: ocxDbPathForHome(root) });
    const now = 1_700_000_000_000;

    const companionRaw = JSON.stringify({
      ...DEFAULT_COMPANION_SETTINGS,
      menuBarMetric: "cost",
      futureWidgetLayout: { columns: 3 },
      __proto__: { evil: 1 },
    });
    const compStored = importLegacyCompanionSettingsJson(handle, companionRaw, { nowMs: now });
    expect(compStored.extraFields).toEqual({ futureWidgetLayout: { columns: 3 } });
    expect(loadCompanionSettingsDoc(handle)?.extraFields).toEqual({ futureWidgetLayout: { columns: 3 } });

    const compMirror = serializeCompanionSettingsForLegacyMirror(compStored);
    const compParsed = JSON.parse(compMirror) as Record<string, unknown>;
    expect(compParsed.futureWidgetLayout).toBeUndefined();
    const legacyCompCheck = applyCompanionSettingsPatch(DEFAULT_COMPANION_SETTINGS, compParsed);
    expect("error" in legacyCompCheck).toBe(false);

    const routeState: RouteIntentState = {
      version: 1,
      defaults: { codex: { enabled: true }, aside: { enabled: true, accounts: ["alice"] } },
      devices: { laptop: { claude: { enabled: false } } },
      revisions: { laptop: { claude: 2 } },
    };
    const routeRaw = JSON.stringify({ ...routeState, futureRoutingFlag: "beta" });
    const routeStored = importLegacyRouteIntentJson(handle, routeRaw, { nowMs: now });
    expect(routeStored.extraFields).toEqual({ futureRoutingFlag: "beta" });
    expect(loadRouteIntentDoc(handle)?.extraFields).toEqual({ futureRoutingFlag: "beta" });

    const routeMirror = serializeRouteIntentForLegacyMirror(routeStored);
    expect(() => parseRouteIntentState(JSON.parse(routeMirror))).not.toThrow();
    expect((JSON.parse(routeMirror) as Record<string, unknown>).futureRoutingFlag).toBeUndefined();

    const stateDir = join(root, "route-intent-mirror");
    const localOffStored = importLegacyLocalRouteIntentOffJson(
      handle,
      JSON.stringify({ version: 1, clients: ["codex"], futureOffReason: "manual" }),
      { nowMs: now },
    );
    expect(loadLocalRouteIntentOffDoc(handle)?.extraFields).toEqual({ futureOffReason: "manual" });
    writeFileSync(join(root, "local-off-check.json"), serializeLocalRouteIntentOffForLegacyMirror(localOffStored));
    const localOffDir = join(stateDir);
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(localOffDir, { recursive: true });
    writeFileSync(join(localOffDir, "local-off.json"), serializeLocalRouteIntentOffForLegacyMirror(localOffStored));
    expect(readLocalRouteIntentOff(localOffDir)).toEqual(["codex"]);

    const unappliedStored = importLegacyRouteIntentUnappliedProofJson(
      handle,
      JSON.stringify({
        version: 1,
        linkId: "lnk_0123456789abcdef",
        connectedAt: "2027-01-02T12:00:00.000Z",
        futureTraceId: "tr-1",
      }),
      { nowMs: now },
    );
    expect(loadRouteIntentUnappliedProofDoc(handle)?.extraFields).toEqual({ futureTraceId: "tr-1" });
    writeFileSync(
      join(localOffDir, "unapplied.json"),
      serializeRouteIntentUnappliedProofForLegacyMirror(unappliedStored),
    );
    expect(readRouteIntentUnappliedProof(localOffDir)).toEqual({
      version: 1,
      linkId: "lnk_0123456789abcdef",
      connectedAt: "2027-01-02T12:00:00.000Z",
    });
    expect(clearRouteIntentUnappliedProofDoc(handle)).toBe(1);

    const receipt = buildValidReceipt();
    const receiptStored = importLegacyRouteIntentReceiptJson(
      handle,
      JSON.stringify({ ...receipt, futureAuditMeta: { ok: true } }),
      { nowMs: now },
    );
    expect(loadRouteIntentReceiptDoc(handle)?.extraFields).toEqual({ futureAuditMeta: { ok: true } });
    writeFileSync(join(localOffDir, "receipt.json"), serializeRouteIntentReceiptForLegacyMirror(receiptStored));
    expect(readRouteIntentReceiptStrict(localOffDir)?.linkId).toBe("lnk_0123456789abcdef");

    expect(() =>
      importLegacyRouteIntentReceiptJson(
        handle,
        JSON.stringify({ ...receipt, appliedRouteIntentDigest: "not-a-hex-digest" }),
        { nowMs: now },
      ),
    ).toThrow("appliedRouteIntentDigest");
    expect(() =>
      importLegacyRouteIntentReceiptJson(handle, JSON.stringify({ ...receipt, appliedAt: "not-a-date" }), { nowMs: now }),
    ).toThrow("appliedAt");
    expect(() =>
      importLegacyRouteIntentReceiptJson(handle, JSON.stringify({ ...receipt, linkId: "bad-link" }), { nowMs: now }),
    ).toThrow("linkId");
    expect(() =>
      importLegacyRouteIntentReceiptJson(
        handle,
        JSON.stringify({ ...receipt, sources: { ...receipt.sources, codex: "invalid-source" } }),
        { nowMs: now },
      ),
    ).toThrow("client or source");
    expect(() =>
      importLegacyRouteIntentReceiptJson(
        handle,
        JSON.stringify({ ...receipt, outcomes: receipt.outcomes.slice(1) }),
        { nowMs: now },
      ),
    ).toThrow("outcomes");

    const initialStored = importLegacyInitialRouteIntentJson(
      handle,
      JSON.stringify({
        version: 1,
        linkId: "lnk_0123456789abcdef",
        clients: { codex: { enabled: true, revision: 1 } },
        futureProvisioner: "v2",
      }),
      { nowMs: now },
    );
    expect(loadInitialRouteIntentDoc(handle, "lnk_0123456789abcdef")?.extraFields).toEqual({
      futureProvisioner: "v2",
    });
    writeFileSync(
      join(localOffDir, "initial-lnk_0123456789abcdef.json"),
      serializeInitialRouteIntentForLegacyMirror(initialStored),
    );
    expect(readInitialRouteIntent("lnk_0123456789abcdef", localOffDir)).toEqual({
      codex: { enabled: true, revision: 1 },
    });
    handle.close();
  });

  test("enforces non-sliding advisor budget windows and protects high-water marks across crash gaps (Trap T12)", () => {
    const dbPath = ocxDbPathForHome(root);
    const handle = openOcxDb({ path: dbPath });
    const now = 1_700_000_000_000;
    const taskName = "sensitive-customer-task-id-42";

    const first = reserveAdvisorBudgetDoc(handle, taskName, 3, now);
    expect(first).toEqual({ ok: true, used: 1, expiresAtMs: now + ADVISOR_BUDGET_WINDOW_MS });
    const second = reserveAdvisorBudgetDoc(handle, taskName, 3, now + 60_000);
    expect(second).toEqual({ ok: true, used: 2, expiresAtMs: now + ADVISOR_BUDGET_WINDOW_MS });
    expect(isAdvisorBudgetExhaustedDoc(handle, taskName, 3, now + 60_000)).toBe(false);

    const backup = createVerifiedOcxDbBackup(handle, { fromVersion: 1, toVersion: 1, nowUnixMs: now });
    assertSecretAbsentInSqliteFamily(dbPath, backup.path, taskName);

    const digest = advisorBudgetTaskDigest(taskName);
    const digestLegacyAhead = advisorBudgetTaskDigest("task-legacy-ahead");
    const legacyBudgetPath = join(root, "advisor-budget.sqlite");
    const legacyDb = new Database(legacyBudgetPath);
    legacyDb.exec("CREATE TABLE tasks (task TEXT PRIMARY KEY, used INTEGER NOT NULL, expires INTEGER NOT NULL)");
    legacyDb.query("INSERT INTO tasks VALUES (?, ?, ?)").run(digest, 1, now + 120_000);
    legacyDb.query("INSERT INTO tasks VALUES (?, ?, ?)").run(digestLegacyAhead, 5, now + ADVISOR_BUDGET_WINDOW_MS);
    legacyDb.close();

    const legacyRows = readLegacyAdvisorBudgetSqlite(legacyBudgetPath, now + 60_000);
    const reconciled = reconcileAdvisorBudgetHighWaterMark(handle, legacyRows, now + 60_000);
    expect(reconciled.mergedCount).toBe(2);
    expect(reconciled.preservedHighWaterMarks).toBe(1);

    // High-water mark preserved: DB had used=2 (ahead of stale legacy used=1), so 3rd call hits limit=3.
    const third = reserveAdvisorBudgetDoc(handle, taskName, 3, now + 60_000);
    expect(third).toEqual({ ok: true, used: 3, expiresAtMs: now + ADVISOR_BUDGET_WINDOW_MS });
    expect(reserveAdvisorBudgetDoc(handle, taskName, 3, now + 60_000)).toEqual({ ok: false, reason: "exhausted" });

    // Legacy ahead (used=5) raised DB high-water mark so limit=5 is already exhausted.
    expect(isAdvisorBudgetExhaustedDoc(handle, "task-legacy-ahead", 5, now + 60_000)).toBe(true);
    expect(reserveAdvisorBudgetDoc(handle, "task-legacy-ahead", 5, now + 60_000)).toEqual({
      ok: false,
      reason: "exhausted",
    });

    // Edge cases: limit <= 0 and non-finite now.
    expect(reserveAdvisorBudgetDoc(handle, "any", 0, now)).toEqual({ ok: false, reason: "exhausted" });
    expect(reserveAdvisorBudgetDoc(handle, "any", 3, Number.NaN)).toEqual({ ok: false, reason: "unavailable" });

    // 512-task non-evicting cap: existing live task still reserves while 513th distinct task fails unavailable.
    for (let i = 0; i < ADVISOR_BUDGET_MAX_TASKS - 2; i += 1) {
      expect(reserveAdvisorBudgetDoc(handle, `fill-${i}`, 2, now + 60_000).ok).toBe(true);
    }
    expect(reserveAdvisorBudgetDoc(handle, "overflow-task", 2, now + 60_000)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(reserveAdvisorBudgetDoc(handle, "fill-0", 2, now + 60_000)).toEqual({
      ok: true,
      used: 2,
      expiresAtMs: now + 60_000 + ADVISOR_BUDGET_WINDOW_MS,
    });
    handle.close();
  });
});
