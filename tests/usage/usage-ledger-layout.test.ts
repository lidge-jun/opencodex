/** A ledger split into pieces reads like the one file it came from. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queryRequestHistory, closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { buildIndexFile } from "../../src/routing/history/build-file";
import { usageLedgerRetentionStatus } from "../../src/server/usage-ledger-retention";
import { inspectUsageFilterIndexHealth, refreshUsageFilterIndexForHome } from "../../src/usage/filter-index";
import { compactUsageLedger, restoreUsageLedger } from "../../src/usage/ledger-compaction";
import { currentUsageLogRevision, openUsageLedger, usageLedgerStoredBytes } from "../../src/usage/ledger-file";
import { LEDGER_MANIFEST_NAME, ledgerManifestText, partFileName, pendingFileName, readLedgerLayout, USAGE_LEDGER_GAP_BYTES, USAGE_LEDGER_MAX_ROW_BYTES, UsageLedgerIncompleteError, usageSegmentsDir } from "../../src/usage/ledger-layout";
import { openLedgerPart, writeLedgerPart } from "../../src/usage/ledger-part";
import { scanUsageLedgerCooperatively } from "../../src/usage/ledger-scanner";
import { appendUsageEntry, readRecentUsageEntries, readUsageEntries, readUsageSnapshotForManagement, resetUsageReadCacheForTests, usageLogIdentityKey, usageLogPath, usageLogRevisionKey, type PersistedUsageEntry } from "../../src/usage/log";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

let home = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-ledger-layout-"));
  process.env.OPENCODEX_HOME = home;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
});

afterEach(() => {
  closeRequestHistoryIndex();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const line = (id: string): string => `${JSON.stringify({ requestId: id, timestamp: 1000 + Number(id.replace(/\D/g, "")), provider: "a", model: "m", status: 200, durationMs: 5, usageStatus: "reported" })}\n`;
const lines = (from: number, to: number): string => Array.from({ length: to - from }, (_, index) => line(`r${from + index}`)).join("");

const manifestPath = (): string => join(usageSegmentsDir(usageLogPath()), LEDGER_MANIFEST_NAME);

/** What the rename step of the compactor does. */
function renameLedger(): string {
  const layout = readLedgerLayout(usageLogPath());
  const original = layout?.original ?? currentUsageLogRevision()!;
  mkdirSync(usageSegmentsDir(usageLogPath()), { recursive: true });
  const target = join(usageSegmentsDir(usageLogPath()), pendingFileName(original, layout?.currentStart ?? 0, statSync(usageLogPath()).size));
  renameSync(usageLogPath(), target);
  const renamed = readLedgerLayout(usageLogPath())!;
  writeFileSync(manifestPath(), ledgerManifestText(original, { start: renamed.base, currentStart: renamed.currentStart }));
  return target;
}

/** Replaces a pending file by two compressed parts. */
async function compress(pendingPath: string): Promise<string[]> {
  const layout = readLedgerLayout(usageLogPath())!;
  const piece = layout.pieces.find(candidate => candidate.path === pendingPath)!;
  const identity = layout.original;
  const bytes = readFileSync(pendingPath);
  const middle = bytes.indexOf(0x0a, Math.floor(bytes.length / 2)) + 1;
  const read = (target: Buffer, offset: number, length: number, position: number) => bytes.copy(target, offset, position - piece.start, Math.min(bytes.length, position - piece.start + length));
  const ledgerId = `${identity.dev}_${identity.ino}_${identity.birthtimeMs}`;
  const paths = [partFileName(identity, piece.start, piece.start + middle), partFileName(identity, piece.start + middle, piece.nextStart, piece.lateBytes)].map(name => join(usageSegmentsDir(usageLogPath()), name));
  await writeLedgerPart(paths[0]!, { ledgerId, start: piece.start, end: piece.start + middle, nextStart: piece.start + middle }, read);
  await writeLedgerPart(paths[1]!, { ledgerId, start: piece.start + middle, end: piece.start + bytes.length, nextStart: piece.nextStart }, read);
  rmSync(pendingPath);
  return paths;
}

async function everyReader() {
  resetUsageReadCacheForTests();
  const scanned: Array<[string, number]> = [];
  const scan = await scanUsageLedgerCooperatively({ onEntry: (entry, offset) => { scanned.push([entry.requestId, offset]); } });
  const ids = (entries: PersistedUsageEntry[]) => entries.map(entry => entry.requestId);
  return {
    counts: { parsed: scan.parsedRows, invalid: scan.invalidRows, oversized: scan.oversizedRows },
    scanned: scanned.map(([id]) => id),
    offsets: scanned,
    management: ids((await readUsageSnapshotForManagement()).entries),
    recent: ids(readRecentUsageEntries(5)),
    all: ids(readUsageEntries()),
    history: ids((await queryRequestHistory({}, undefined, 100)).rows),
  };
}
const withoutOffsets = ({ offsets: _, ...rest }: Awaited<ReturnType<typeof everyReader>>) => rest;

describe("reading a split ledger", () => {
  test("every reader gives the same rows and counts after a rename and after compression", async () => {
    writeFileSync(usageLogPath(), `${lines(0, 40)}{"broken\n\n${lines(40, 60)}`);
    const before = await everyReader();
    expect(before.counts).toEqual({ parsed: 60, invalid: 1, oversized: 0 });
    const identity = usageLogIdentityKey(currentUsageLogRevision());

    const pending = renameLedger();
    // Nothing was appended yet, so there is no usage.jsonl at all.
    expect(withoutOffsets(await everyReader())).toEqual(withoutOffsets(before));
    writeFileSync(usageLogPath(), lines(60, 63));
    const renamed = await everyReader();
    expect(renamed.counts).toEqual({ parsed: 63, invalid: 1, oversized: 0 });
    expect(renamed.offsets.slice(0, 60)).toEqual(before.offsets);
    expect(renamed.recent).toEqual(["r58", "r59", "r60", "r61", "r62"]);

    await compress(pending);
    expect(await everyReader()).toEqual(renamed);
    renameLedger();
    writeFileSync(usageLogPath(), lines(63, 64));
    const twice = await everyReader();
    expect(twice.counts).toEqual({ parsed: 64, invalid: 1, oversized: 0 });
    expect(twice.offsets.slice(0, 63)).toEqual(renamed.offsets);
    expect(usageLogIdentityKey(currentUsageLogRevision())).toBe(identity);
  });

  test("sizes, lag and progress count rows only, and replacing the plain file is not a rewrite", async () => {
    writeFileSync(usageLogPath(), lines(0, 40));
    const rows = statSync(usageLogPath()).size;
    const pending = renameLedger();
    expect(usageLedgerStoredBytes()).toBe(rows);
    await refreshUsageFilterIndexForHome({});
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "current", lagBytes: 0 });
    const revision = usageLogRevisionKey(currentUsageLogRevision());
    // No usage.jsonl exists yet. The compressed files have other times than the plain one.
    await compress(pending);
    expect(usageLogRevisionKey(currentUsageLogRevision())).toBe(revision);
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "current", lagBytes: 0 });
    writeFileSync(usageLogPath(), lines(40, 45));
    const added = statSync(usageLogPath()).size;
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "current", lagBytes: added });
    renameLedger();
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "current", lagBytes: added });
    expect(usageLedgerRetentionStatus().currentBytes).toBe(rows + added);
    const reports: Array<[number, number]> = [];
    buildIndexFile(join(home, "build.sqlite"), "test", currentUsageLogRevision()!, (read, total) => { reports.push([read, total]); });
    expect(reports.at(-1)).toEqual([rows + added, rows + added]);
  });

  test("an index built before the rename continues after it", async () => {
    writeFileSync(usageLogPath(), lines(0, 10));
    const before = (await queryRequestHistory({}, undefined, 1)).meta.builtAtMs;
    const scan = await scanUsageLedgerCooperatively({ onEntry: () => {} });
    renameLedger();
    writeFileSync(usageLogPath(), lines(10, 12));
    const tail: string[] = [];
    const next = await scanUsageLedgerCooperatively({
      onEntry: entry => { tail.push(entry.requestId); },
      startAtBytes: scan.processedThroughBytes,
      expectedIdentityKey: usageLogIdentityKey(scan.revision),
      expectedProcessedThroughDigest: scan.processedThroughDigest,
    });
    expect([tail, next.invalidRows]).toEqual([["r10", "r11"], 0]);
    const page = await queryRequestHistory({}, undefined, 100);
    expect(page.rows).toHaveLength(12);
    // Continued, not rebuilt: a rebuild leaves its reason here.
    expect([page.meta.lastError, page.meta.builtAtMs >= before]).toEqual(["", true]);
  });
});

describe("rows that arrive after the rename", () => {
  for (const compressed of [false, true]) {
    test(`are read, and an index that had already passed them is rebuilt (${compressed ? "compressed" : "plain"})`, async () => {
      writeFileSync(usageLogPath(), lines(0, 5));
      const pending = renameLedger();
      writeFileSync(usageLogPath(), lines(10, 12));
      expect((await queryRequestHistory({}, undefined, 100)).rows).toHaveLength(7);
      const identity = usageLogIdentityKey(currentUsageLogRevision());
      appendFileSync(pending, line("r5"));
      if (compressed) await compress(pending);
      expect(usageLogIdentityKey(currentUsageLogRevision())).not.toBe(identity);
      const { counts, scanned, history } = await everyReader();
      expect(counts).toEqual({ parsed: 8, invalid: 0, oversized: 0 });
      expect(scanned).toEqual(["r0", "r1", "r2", "r3", "r4", "r5", "r10", "r11"]);
      expect([...history].sort()).toEqual([...scanned].sort());
    });
  }

  test("a cut-off row never joins what follows it", async () => {
    const torn = line("r5").slice(0, 30);
    writeFileSync(usageLogPath(), lines(0, 5) + torn);
    const pending = renameLedger();
    writeFileSync(usageLogPath(), lines(10, 11));
    expect((await everyReader()).counts).toEqual({ parsed: 6, invalid: 1, oversized: 0 });
    // Late rows follow the torn one in the same file, as they always did in one ledger file.
    appendFileSync(pending, `\n${line("r6")}${line("r7").slice(0, 20)}`);
    const { counts, scanned } = await everyReader();
    expect(counts).toEqual({ parsed: 7, invalid: 2, oversized: 0 });
    expect(scanned).toEqual(["r0", "r1", "r2", "r3", "r4", "r6", "r10"]);
  });

  test("a gap can be filled to its last byte; one more is an error that names the way back", async () => {
    writeFileSync(usageLogPath(), lines(0, 3));
    const pending = renameLedger();
    writeFileSync(usageLogPath(), lines(10, 11));
    const late = line("r3");
    const blank = `${" ".repeat(1023)}\n`;
    const room = USAGE_LEDGER_GAP_BYTES - late.length;
    appendFileSync(pending, late + blank.repeat(Math.floor(room / 1024)) + `${" ".repeat(room % 1024 - 1)}\n`);
    expect((await everyReader()).scanned).toEqual(["r0", "r1", "r2", "r3", "r10"]);
    appendFileSync(pending, "\n");
    expect(() => openUsageLedger()).toThrow("ocx storage ledger restore");
    await expect(scanUsageLedgerCooperatively({ onEntry: () => {} })).rejects.toBeInstanceOf(UsageLedgerIncompleteError);
    expect(statSync(pending).size).toBeGreaterThan(USAGE_LEDGER_GAP_BYTES);
  });

  test("a cut-off row that fills the gap to its last byte does not swallow the next row", async () => {
    writeFileSync(usageLogPath(), lines(0, 3));
    const pending = renameLedger();
    writeFileSync(usageLogPath(), lines(10, 11));
    const blank = `${" ".repeat(1023)}\n`;
    const torn = '{"requestId":"torn'.padEnd(1024, "x");
    appendFileSync(pending, blank.repeat(USAGE_LEDGER_GAP_BYTES / 1024 - 1) + torn);
    expect(() => openUsageLedger()).toThrow("ocx storage ledger restore");
    await restoreUsageLedger({ ledgerPath: usageLogPath(), settleMs: 0, now: () => Date.now() + 3_600_000 });
    const { scanned, counts } = await everyReader();
    expect(scanned).toEqual(["r0", "r1", "r2", "r10"]);
    expect(counts.invalid).toBe(1);
  });

  test("no append can come near the size of the gap", () => {
    const attempts = Array.from({ length: 20_000 }, (_, index) => ({ ordinal: index + 1, adapter: "openai-chat", sendCount: 1, provider: "p".repeat(200), model: "m".repeat(200), status: 500, durationMs: index, usageStatus: "unreported" as const }));
    const entry = { requestId: "huge", timestamp: 1, provider: "a", model: "m", status: 200, durationMs: 1, usageStatus: "reported", attempts } as unknown as PersistedUsageEntry;
    expect(JSON.stringify(entry).length).toBeGreaterThan(USAGE_LEDGER_GAP_BYTES);
    appendUsageEntry(entry);
    const size = statSync(usageLogPath()).size;
    expect(size).toBeLessThanOrEqual(USAGE_LEDGER_MAX_ROW_BYTES + 1);
    expect(size * 3).toBeLessThan(USAGE_LEDGER_GAP_BYTES);
    const [row] = readUsageEntries();
    expect([row?.requestId, row?.status, row?.attemptNormalizationDropped]).toEqual(["huge", 200, true]);
    // Keeps the attempts that fit, so the row still says what happened.
    expect(row!.attempts!.length).toBeGreaterThan(100);
  });
});

describe("a ledger that is not whole", () => {
  test("another spelling of the folder leads to the same ledger", async () => {
    writeFileSync(usageLogPath(), lines(0, 5));
    await compress(renameLedger());
    writeFileSync(usageLogPath(), lines(10, 11));
    // Windows ignores case and accepts either slash. Elsewhere a path can still take a detour.
    const spelling = process.platform === "win32" ? home.toUpperCase().replaceAll("\\", "/") : home + "/usage-segments/..";
    const [known, other] = [usageLogPath(), spelling + "/usage.jsonl"].map(path => {
      const file = openUsageLedger(path);
      try { return { revision: { ...file.revision(), path: "" }, rows: file.stat().size, pieces: readLedgerLayout(path)!.pieces.length }; } finally { file.close(); }
    });
    expect(other).toEqual(known!);
    expect(known!.pieces).toBe(2);
  });

  test("a missing, foreign or damaged piece is reported, never skipped", async () => {
    writeFileSync(usageLogPath(), lines(0, 50));
    const parts = await compress(renameLedger());
    renameLedgerWith(lines(50, 60));
    const good = (await everyReader()).scanned;
    expect(good).toHaveLength(60);
    const aside = join(home, "aside");
    const manifest = readFileSync(manifestPath());
    for (const part of parts) {
      renameSync(part, aside);
      expect(() => currentUsageLogRevision()).toThrow("is missing");
      copyFileSync(aside, part);
    }
    // Without its manifest, or with a damaged one, a whole ledger still reads.
    for (const text of [null, "{", ledgerManifestText({ dev: "1", ino: "2", birthtimeMs: 3 }, { start: 5, currentStart: 9 })]) {
      if (text === null) rmSync(manifestPath()); else writeFileSync(manifestPath(), text);
      expect((await everyReader()).scanned).toEqual(good);
    }
    writeFileSync(manifestPath(), manifest);
    const damaged = readFileSync(aside);
    damaged[100]! ^= 1;
    writeFileSync(parts[1]!, damaged);
    await expect(scanUsageLedgerCooperatively({ onEntry: () => {} })).rejects.toThrow("usage history is incomplete");
    copyFileSync(aside, parts[1]!);
    const foreign = join(usageSegmentsDir(usageLogPath()), partFileName({ dev: "1", ino: "2", birthtimeMs: 3 }, 0, 10));
    writeFileSync(foreign, "x");
    expect(() => currentUsageLogRevision()).toThrow("different ledgers");
    rmSync(foreign);
    expect((await everyReader()).scanned).toEqual(good);
  });

  test("a ledger whose files are all gone is not taken for a short one", async () => {
    writeFileSync(usageLogPath(), lines(0, 50));
    for (const part of await compress(renameLedger())) rmSync(part);
    writeFileSync(usageLogPath(), lines(50, 51));
    expect(() => currentUsageLogRevision()).toThrow("is missing");
  });

  test("a part of another ledger under the expected name is refused wherever parts are opened", async () => {
    writeFileSync(usageLogPath(), lines(0, 50));
    const [first] = await compress(renameLedger());
    const part = openLedgerPart(first!);
    const { start, end, nextStart } = part;
    const foreign = Buffer.from(lines(0, 50).replaceAll('"a"', '"b"')).subarray(0, end - start);
    part.close();
    rmSync(first!);
    await writeLedgerPart(first!, { ledgerId: "1_2_3", start, end, nextStart }, (target, offset, length, position) => foreign.copy(target, offset, position - start, position - start + length));
    const before = readFileSync(first!);
    await expect(scanUsageLedgerCooperatively({ onEntry: () => {} })).rejects.toThrow("belongs to another ledger");
    await expect(restoreUsageLedger({ ledgerPath: usageLogPath(), settleMs: 0 })).rejects.toThrow("belongs to another ledger");
    await expect(compactUsageLedger({ ledgerPath: usageLogPath(), rotate: false, maxBytes: 1 })).rejects.toThrow("belongs to another ledger");
    const cli = Bun.spawnSync([process.execPath, repoPath("src/cli/index.ts"), "storage", "ledger", "--json"], { env: { ...process.env, OPENCODEX_HOME: home, HOME: home }, stderr: "pipe" });
    expect(cli.stderr.toString()).toContain("belongs to another ledger");
    expect(cli).toMatchObject({ exitCode: 1 });
    expect(cli.stdout.toString()).toBe("");
    // Without the manifest the oldest part is compared with usage.jsonl.
    rmSync(manifestPath());
    writeFileSync(usageLogPath(), lines(50, 200));
    expect(() => readLedgerLayout(usageLogPath())).toThrow("belongs to another ledger");
    expect(readFileSync(first!)).toEqual(before);
  }, 30_000);

  test("parts dropped by the size limit are gone for every reader, also before they are deleted", async () => {
    writeFileSync(usageLogPath(), lines(0, 50));
    const parts = await compress(renameLedger());
    writeFileSync(usageLogPath(), lines(50, 52));
    const whole = await everyReader();
    const layout = readLedgerLayout(usageLogPath())!;
    const kept = readLedgerLayout(usageLogPath())!.pieces[1]!;
    writeFileSync(manifestPath(), ledgerManifestText(layout.original, { start: kept.start, currentStart: layout.currentStart }));
    const waiting = await everyReader();
    expect(waiting.scanned.length).toBeGreaterThan(10);
    expect(waiting.scanned).toEqual(whole.scanned.slice(-waiting.scanned.length));
    expect(waiting.offsets[0]![1]).toBe(0);
    rmSync(parts[0]!);
    expect(await everyReader()).toEqual(waiting);
    writeFileSync(manifestPath(), ledgerManifestText(layout.original, { start: layout.currentStart, currentStart: layout.currentStart }));
    rmSync(parts[1]!);
    expect((await everyReader()).scanned).toEqual(["r50", "r51"]);
  });

  test("a home that was copied or restored keeps its rows and its identity", async () => {
    writeFileSync(usageLogPath(), lines(0, 30));
    await compress(renameLedger());
    writeFileSync(usageLogPath(), lines(30, 33));
    const before = await everyReader();
    const revision = currentUsageLogRevision()!;
    closeRequestHistoryIndex();
    // New file ids and creation times, same path, as after restoring a backup.
    const copy = `${home}-copy`;
    cpSync(home, copy, { recursive: true });
    removeTreeWithRetry(home);
    renameSync(copy, home);
    expect(usageLogIdentityKey(currentUsageLogRevision())).toBe(usageLogIdentityKey(revision));
    expect(await everyReader()).toEqual(before);
  });
});

function renameLedgerWith(text: string): void {
  writeFileSync(usageLogPath(), text);
}
