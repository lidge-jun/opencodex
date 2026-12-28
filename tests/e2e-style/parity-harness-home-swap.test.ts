import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { assertSafePort } from "../../native/ocx-e2e/drive/guards";
import { assertSyntheticFixture, publishedFixtureHome, runHomeSwap, snapshotDifferences, type SwapEngine } from "../../native/ocx-e2e/drive/swap";
import { parsePublishedHomeCase, type PublishedHomeCase } from "../../native/ocx-e2e/schema";
import { checkReport, REPORT_DIRECTORY } from "../../scripts/ci/netns-parity-e2e";
import { namespaceGate } from "../helpers/netns";
import { repoPath } from "../helpers/repo-root";
import { allocateLoopbackPort, isInNamespace } from "../../native/ocx-e2e/drive/loopback";
import { namespaceCommand } from "../../native/ocx-e2e/drive/network";

const scratch = mkdtempSync(join(tmpdir(), "ocx-parity-home-swap-"));
const caseValue = parsePublishedHomeCase(readFileSync(repoPath("native/ocx-e2e/cases/homes/v2.100.38.json"))) as PublishedHomeCase;
const fixture = publishedFixtureHome(caseValue.published.version, caseValue.published.platform, caseValue.published.variant);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function writeEngine(source: string): string {
  const path = join(scratch, "engine-" + Math.random().toString(16).slice(2) + ".ts");
  writeFileSync(path, "#!" + process.execPath + "\n" + source);
  chmodSync(path, 0o755);
  return path;
}

function engine(path: string, mode: string, extra: Partial<SwapEngine> = {}): SwapEngine {
  return { name: "synthetic " + mode, argv: [process.execPath, path, mode], allowOpenEgress: false, ...extra };
}

const fakeEngine = writeEngine([
  'import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";',
  'const home = process.env.OPENCODEX_HOME;',
  'if (!home) throw new Error("OPENCODEX_HOME missing");',
  'const marker = home + "/.ph12-previous-marker";',
  'JSON.parse(readFileSync(home + "/config.json", "utf8"));',
  'if (existsSync(marker)) unlinkSync(marker); else writeFileSync(marker, "synthetic previous engine completed\\n");',
].join("\n"));

const droppingEngine = writeEngine([
  'import { readFileSync, writeFileSync } from "node:fs";',
  'const home = process.env.OPENCODEX_HOME;',
  'const config = JSON.parse(readFileSync(home + "/config.json", "utf8"));',
  'delete config.xFutureTopLevel;',
  'writeFileSync(home + "/config.json", JSON.stringify(config, null, 2) + "\\n");',
].join("\n"));

const restoringEngine = writeEngine([
  'import { readFileSync, writeFileSync } from "node:fs";',
  'const home = process.env.OPENCODEX_HOME;',
  'const config = JSON.parse(readFileSync(home + "/config.json", "utf8"));',
  'config.xFutureTopLevel = { schema: 99, note: "A later release wrote this block.", nested: { keep: [true, null, "text"] } };',
  'writeFileSync(home + "/config.json", JSON.stringify(config, null, 2) + "\\n");',
].join("\n"));

const dropThenRestoreEngine = writeEngine([
  'import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";',
  'const home = process.env.OPENCODEX_HOME;',
  'const configPath = home + "/config.json";',
  'const marker = home + "/.ph12-drop-marker";',
  'const config = JSON.parse(readFileSync(configPath, "utf8"));',
  'if (!existsSync(marker)) { delete config.xFutureTopLevel; writeFileSync(marker, "drop"); }',
  'else { config.xFutureTopLevel = { schema: 99, note: "A later release wrote this block.", nested: { keep: [true, null, "text"] } }; unlinkSync(marker); }',
  'writeFileSync(configPath, JSON.stringify(config, null, 2) + "\\n");',
].join("\n"));

const reorderEngine = writeEngine([
  'import { readFileSync, writeFileSync } from "node:fs";',
  'const home = process.env.OPENCODEX_HOME;',
  'const config = JSON.parse(readFileSync(home + "/config.json", "utf8"));',
  'const source = config.xFutureTopLevel ?? { mode: "unknown-to-this-release", levels: [1, 2, 3], nested: { keep: [true, null, "text"] } };',
  'config.xFutureTopLevel = { nested: source.nested, note: source.note, schema: source.schema };',
  'writeFileSync(home + "/config.json", JSON.stringify(config, null, 2) + "\\n");',
].join("\n"));

const rootModeRefuser = writeEngine([
  'import { chmodSync, statSync } from "node:fs";',
  'const home = process.env.OPENCODEX_HOME;',
  'const mode = statSync(home).mode & 0o7777;',
  'chmodSync(home, mode === 0o700 ? 0o755 : 0o700);',
  'console.error("config refusal");',
  'process.exit(42);',
].join("\n"));

const noOpEngine = writeEngine("");

const earlyExitEngine = writeEngine([
  'const port = Number(process.argv[2]);',
  'Bun.serve({ port, fetch: () => Response.json({ ok: true }) });',
  'setTimeout(() => process.exit(0), 100);',
].join("\n"));

const hangingReadyEngine = writeEngine([
  'const port = Number(process.argv[2]);',
  'Bun.serve({ port, fetch: () => new Promise(() => {}) });',
].join("\n"));

const refusalEnginePath = writeEngine([
  `import { stateCompatibilityRefusal } from ${JSON.stringify(repoPath("src/update/state-compatibility.mjs"))};`,
  'const reason = stateCompatibilityRefusal({ packageDir: process.argv[2], packageVersion: "2.100.38", stateHome: process.env.OPENCODEX_HOME });',
  'console.error(reason ?? "the future state was accepted");',
  'process.exit(reason ? 42 : 1);',
].join("\n"));

async function currentWithPort(): Promise<SwapEngine> {
  const port = await allocateLoopbackPort();
  return {
    name: "current TypeScript engine",
    argv: [process.execPath, "run", repoPath("src/cli/index.ts"), "start", "--port", String(port)],
    port,
    stopAfterMs: 2_000,
    readyUrl: "http://127.0.0.1:" + port + "/readyz",
    allowOpenEgress: false,
  };
}

function byPath(snapshot: { files: readonly { path: string; content: Uint8Array }[] }, path: string): Uint8Array {
  const file = snapshot.files.find((entry) => entry.path === path);
  if (!file) throw new Error("snapshot has no " + path);
  return file.content;
}

function jsonAt(value: unknown, pointer: string): unknown {
  return pointer.slice(1).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~")).reduce<unknown>((current, part) => {
    if (typeof current !== "object" || current === null) throw new Error("missing pointer " + pointer);
    return (current as Record<string, unknown>)[part];
  }, value);
}

const IN_NAMESPACE = isInNamespace();
const NAMESPACE = IN_NAMESPACE ? null : namespaceGate();
const RUN_NAMESPACE_WRAPPER = !IN_NAMESPACE && NAMESPACE === null && process.env.OCX_PH12_NAMESPACE_RUN !== "1";
if (RUN_NAMESPACE_WRAPPER) {
  test("PH-12 published home swap namespace bootstrap round-trips a published home and preserves accounts and unknown fields | fails the round-trip contract when a transition drops an unknown field | checks preservation after current before a later engine can restore it | ignores object key order while checking preserved JSON | rejects a server that exits before the driver sends SIGTERM | bounds a readiness probe that never replies | refuses a future state format with identical bytes and SHA-256 | requires an engine refusal before returning a future-format refusal | rejects a refusal that changes only the isolated root mode | rejects a real user home before materializing or starting anything | strictly rejects a duplicate key and a non-future format in a home case | rejects port 10100 at the driver boundary", () => {
    const report = join(process.env[REPORT_DIRECTORY] ?? scratch, "home-swap-namespace.xml");
    const result = Bun.spawnSync(namespaceCommand([process.execPath, "test", "--timeout", "60000", "--reporter=junit", "--reporter-outfile=" + report, import.meta.path]), {
      env: { ...process.env, OCX_PH12_NAMESPACE_RUN: "1" }, stdout: "inherit", stderr: "inherit",
    });
    expect(result.exitCode).toBe(0);
    // A child that skipped its cases would end with 0 as well.
    expect(checkReport(existsSync(report) ? readFileSync(report, "utf8") : null).problems).toEqual([]);
  }, 180_000);
}
// The child reports the cases. Registering them here too would show each one as skipped.
if (!RUN_NAMESPACE_WRAPPER) describe.skipIf(NAMESPACE !== null)("PH-12 published home swap", () => {
  beforeAll(() => assertSyntheticFixture(fixture));

  test("round-trips a published home and preserves accounts and unknown fields", async () => {
    const result = await runHomeSwap({
      sourceHome: fixture,
      current: await currentWithPort(),
      previous: await currentWithPort(),
      byteExactFiles: caseValue.preserve.byteExactFiles,
      preserveJsonFields: caseValue.preserve.unknownFields,
    });
    expect(result.refusal).toBeNull();
    expect(result.afterCurrent).not.toBeNull();
    expect(result.afterPrevious).not.toBeNull();
    expect(result.transitions).toHaveLength(3);
    expect(result.transitions.every((transition) => transition.changedOutsideHome.length === 0)).toBe(true);
    expect(result.transitions.every((transition) => transition.teardown.treeGone && transition.teardown.survivors.length === 0)).toBe(true);
    expect(result.transitions[1]!.teardown.exitedBeforeStop).toBe(false);
    for (const path of caseValue.preserve.accountFiles) {
      if (path === "config.json") {
        const before = JSON.parse(Buffer.from(byPath(result.initial, path)).toString("utf8"));
        const after = JSON.parse(Buffer.from(byPath(result.afterPrevious!, path)).toString("utf8"));
        expect(after.codexAccounts).toEqual(before.codexAccounts);
      } else {
        expect(Buffer.from(byPath(result.afterPrevious!, path))).toEqual(Buffer.from(byPath(result.initial, path)));
      }
    }
    for (const field of caseValue.preserve.unknownFields) {
      const before = JSON.parse(Buffer.from(byPath(result.initial, field.file)).toString("utf8"));
      const after = JSON.parse(Buffer.from(byPath(result.afterPrevious!, field.file)).toString("utf8"));
      expect(jsonAt(after, field.pointer)).toEqual(jsonAt(before, field.pointer));
    }
    expect(snapshotDifferences(result.initial, result.afterPrevious!)).not.toContain(".ph12-previous-marker");
    expect(existsSync(result.homesRoot)).toBe(false);
  }, 30_000);

  test("fails the round-trip contract when a transition drops an unknown field", async () => {
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: engine(droppingEngine, "dropping current"),
      previous: engine(fakeEngine, "previous"),
      preserveJsonFields: caseValue.preserve.unknownFields,
    })).rejects.toThrow("Home swap lost preserved field config.json/xFutureTopLevel");
  });

  test("checks preservation after current before a later engine can restore it", async () => {
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: engine(droppingEngine, "dropping current"),
      previous: engine(restoringEngine, "restoring previous"),
      preserveJsonFields: caseValue.preserve.unknownFields,
    })).rejects.toThrow("Home swap lost preserved field config.json/xFutureTopLevel");
  });

  test("checks the first previous transition before a later engine can restore it", async () => {
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: engine(fakeEngine, "current"),
      previous: engine(dropThenRestoreEngine, "drop then restore"),
      preserveJsonFields: caseValue.preserve.unknownFields,
    })).rejects.toThrow("Home swap lost preserved field config.json/xFutureTopLevel");
  });

  test("ignores object key order while checking preserved JSON", async () => {
    const result = await runHomeSwap({
      sourceHome: fixture,
      current: engine(reorderEngine, "reordering current"),
      previous: engine(fakeEngine, "previous"),
      preserveJsonFields: caseValue.preserve.unknownFields,
    }).catch((error: unknown) => { console.error("reorder failure", error); throw error; });
    expect(result.refusal).toBeNull();
  });

  test("rejects a server that exits before the driver sends SIGTERM", async () => {
    const port = await allocateLoopbackPort();
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: {
        name: "early-exit server",
        argv: [process.execPath, earlyExitEngine, String(port)],
        port,
        readyUrl: "http://127.0.0.1:" + port + "/readyz",
        stopAfterMs: 1_000,
        allowOpenEgress: false,
      },
      previous: engine(fakeEngine, "previous"),
    })).rejects.toThrow("exited before the driver sent SIGTERM");
  });

  test("bounds a readiness probe that never replies", async () => {
    const port = await allocateLoopbackPort();
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: {
        name: "hanging readiness server",
        argv: [process.execPath, hangingReadyEngine, String(port)],
        port,
        readyUrl: "http://127.0.0.1:" + port + "/readyz",
        timeoutMs: 500,
        allowOpenEgress: false,
      },
      previous: engine(fakeEngine, "previous"),
    })).rejects.toThrow("did not become ready");
  });

  test("refuses a future state format with identical bytes and SHA-256", async () => {
    const result = await runHomeSwap({
      sourceHome: fixture,
      current: await currentWithPort(),
      previous: {
        ...engine(refusalEnginePath, "published updater refusal"),
        argv: [process.execPath, refusalEnginePath, scratch],
        expectedExit: { code: 42, messageIncludes: "config is format 3" },
      },
      newerFormat: caseValue.future,
    });
    expect(result.transitions).toHaveLength(2);
    expect(result.refusal?.reason).toContain("config is format 3");
    expect(result.refusal).not.toBeNull();
    expect(snapshotDifferences(result.refusal!.before, result.refusal!.after)).toEqual([]);
    const before = result.refusal!.before.files.map(({ path, bytes, sha256 }) => [path, bytes, sha256]);
    const after = result.refusal!.after.files.map(({ path, bytes, sha256 }) => [path, bytes, sha256]);
    expect(after).toEqual(before);
    expect(existsSync(result.homesRoot)).toBe(false);
  }, 30_000);

  test("requires an engine refusal before returning a future-format refusal", async () => {
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: engine(fakeEngine, "current"),
      previous: engine(noOpEngine, "no-op", { expectedExit: { code: 0, messageIncludes: "config" } }),
      newerFormat: caseValue.future,
    })).rejects.toThrow("requires a nonzero expected exit");
  });

  test("rejects a refusal that changes only the isolated root mode", async () => {
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: await currentWithPort(),
      previous: engine(rootModeRefuser, "root-mode refusal", { expectedExit: { code: 42, messageIncludes: "config" } }),
      newerFormat: caseValue.future,
    })).rejects.toThrow("Newer-format refusal modified the home");
  });

  test("rejects a real user home before materializing or starting anything", () => {
    expect(() => assertSyntheticFixture(userInfo().homedir)).toThrow("outside the checked-in synthetic fixture roots");
    const link = join(scratch, "real-home-link");
    symlinkSync(userInfo().homedir, link);
    const before = readFileSync(repoPath("native/ocx-e2e/cases/homes/v2.100.38.json"));
    expect(() => assertSyntheticFixture(link)).toThrow("outside the checked-in synthetic fixture roots");
    expect(readFileSync(repoPath("native/ocx-e2e/cases/homes/v2.100.38.json"))).toEqual(before);
    expect(() => assertSyntheticFixture(repoPath("tests/fixtures/homes/v2.100.38/linux-x64/interrupted"))).toThrow("synthetic published-home manifest");
  });

  test("strictly rejects a duplicate key and a non-future format in a home case", () => {
    expect(() => parsePublishedHomeCase(Buffer.from(readFileSync(repoPath("native/ocx-e2e/cases/homes/v2.100.38.json"), "utf8").replace('"v": 1', '"v": 1, "v": 1')))).toThrow("duplicate key");
    const invalid = JSON.parse(readFileSync(repoPath("native/ocx-e2e/cases/homes/v2.100.38.json"), "utf8"));
    invalid.future.futureFormat = invalid.future.currentFormat;
    expect(() => parsePublishedHomeCase(Buffer.from(JSON.stringify(invalid)))).toThrow("futureFormat must be newer");
  });

  test("rejects port 10100 at the driver boundary", async () => {
    expect(() => assertSafePort(10_100)).toThrow("Refusing port 10100");
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: engine(fakeEngine, "current", { port: 10_100 }),
      previous: engine(fakeEngine, "previous"),
    })).rejects.toThrow("Refusing port 10100");
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: engine(fakeEngine, "current", { port: 12_345, readyUrl: "http://127.0.0.1:10100/readyz" }),
      previous: engine(fakeEngine, "previous"),
    })).rejects.toThrow("readiness URL outside");
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: engine(fakeEngine, "current", { argv: [process.execPath, fakeEngine, "010100"] }),
      previous: engine(fakeEngine, "previous"),
    })).rejects.toThrow("Refusing port 10100");
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: engine(fakeEngine, "current", { argv: [process.execPath, fakeEngine], env: { PORT: "010100" } }),
      previous: engine(fakeEngine, "previous"),
    })).rejects.toThrow("Refusing port 10100");
    await expect(runHomeSwap({
      sourceHome: fixture,
      current: engine(fakeEngine, "current", { argv: [process.execPath, fakeEngine, "--port=010100"] }),
      previous: engine(fakeEngine, "previous"),
    })).rejects.toThrow("Refusing port 10100");
  });
});
