import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXPORT_CLIENTS, type ExportModel } from "../../src/clients/config-export";
import { PARSE_FAILED, fileIO, loadTarget, parseConfig } from "../../src/integrations/config-io";
import { serializeDocument } from "../../src/integrations/serialize";
import {
  canonicalContribution,
  semanticContribution,
  fingerprint,
  writeRecord,
  type OwnershipRecord,
} from "../../src/integrations/ownership";
import { INTEGRATION_CLIENT_IDS, isLoopbackOnly } from "../../src/integrations/registry";
import { classifyIntegration, readIntegrationState } from "../../src/integrations/state";
import { unifiedIntegrationState, UNIFIED_INTEGRATION_STATES } from "../../src/integrations/unified-state";
import { createIntegrationStateStore } from "../../src/integrations/store";
import { applyIntegrationCoordinated } from "../../src/integrations/writer";
import type { OcxConfig } from "../../src/types";
import { interruptLatestChange } from "../helpers/interrupted-integration";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * Activation coverage for devlog/_fin/260802_client_toggle_api/021 §6.
 *
 * Every fixture is built DIRECTLY on disk — write a config, write a record,
 * classify — because the writer does not exist until WP3 and a phase that
 * cannot verify itself is not a phase boundary.
 */
const MODELS: ExportModel[] = [
  { namespaced: "anthropic/claude-opus-4-8", provider: "anthropic", id: "claude-opus-4-8", contextWindow: 200_000 },
];

const CONFIG: OcxConfig = {
  port: 10100,
  hostname: "127.0.0.1",
  defaultProvider: "mock",
  providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1" } },
} as OcxConfig;

let home: string;
let stateRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-integrations-state-"));
  stateRoot = join(home, "state", "integrations");
});

afterEach(() => {
  removeTreeWithRetry(home);
});

function store() {
  return createIntegrationStateStore(stateRoot);
}

function input(overrides: Partial<Parameters<typeof readIntegrationState>[0]> = {}) {
  return {
    clientId: "pi" as const,
    models: MODELS,
    config: CONFIG,
    port: 10100,
    home,
    store: store(),
    ...overrides,
  };
}

/** Write a Pi config carrying our provider entry, and return its exact text. */
function seedOurConfig(models: readonly ExportModel[] = MODELS): string {
  const document = EXPORT_CLIENTS.pi.build({
    baseUrl: "http://127.0.0.1:10100/v1",
    models,
    config: CONFIG,
  });
  const text = `${JSON.stringify(document, null, 2)}\n`;
  const path = join(home, ".pi", "agent", "models.json");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(path, text);
  return text;
}

function seedRecord(
  fileText: string,
  blockOverride?: string,
  recordedModels: readonly ExportModel[] = MODELS,
): OwnershipRecord {
  const contribution = EXPORT_CLIENTS.pi.buildContribution({
    baseUrl: "http://127.0.0.1:10100/v1",
    models: recordedModels,
    config: CONFIG,
  });
  const record: OwnershipRecord = {
    clientId: "pi",
    configPath: join(home, ".pi", "agent", "models.json"),
    fileFingerprint: fingerprint(fileText),
    blockFingerprint: blockOverride ?? fingerprint(canonicalContribution(contribution)),
    fragmentPaths: contribution.fragments.map(fragment => fragment.path),
    appliedAt: "2026-08-02T00:00:00.000Z",
    opId: "seeded-op",
  };
  writeRecord(record, stateRoot);
  return record;
}

describe("the five states, each triggered directly", () => {
  test("absent: a clean config with no entry of ours", () => {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "models.json"), "{}\n");
    expect(readIntegrationState(input()).state).toBe("absent");
  });

  test("absent: no file at all", () => {
    expect(readIntegrationState(input()).state).toBe("absent");
  });

  test("current: our entry, untouched, equal to a fresh build", () => {
    seedRecord(seedOurConfig());
    const status = readIntegrationState(input());
    expect(status.state).toBe("current");
    expect(status.lastOpId).toBe("seeded-op");
  });

  test("stale: untouched, but no longer what we would write now", () => {
    // The file still carries the contribution from the previous catalog. The
    // desired contribution has moved on, so this is drift rather than a user
    // edit to our fragment.
    const previousModels: ExportModel[] = [
      { namespaced: "anthropic/claude-opus-4-7", provider: "anthropic", id: "claude-opus-4-7", contextWindow: 200_000 },
    ];
    const text = seedOurConfig(previousModels);
    seedRecord(text, undefined, previousModels);
    expect(readIntegrationState(input()).state).toBe("stale");
  });

  test("stale: a sibling edit next to an intact json block is drift, not conflict", () => {
    // The full readIntegrationState path — real file I/O, configPath and
    // clientId guards engaged — not just the synthetic classify calls below.
    seedRecord(seedOurConfig());
    const path = join(home, ".pi", "agent", "models.json");
    const edited = JSON.parse(readFileSync(path, "utf8")) as {
      providers: Record<string, unknown>;
    };
    edited.providers.mine = { baseUrl: "http://user.invalid/v1" };
    writeFileSync(path, `${JSON.stringify(edited, null, 2)}\n`);

    expect(readIntegrationState(input()).state).toBe("stale");
  });

  test("conflict: an owned fragment changed after we wrote it", () => {
    const text = seedOurConfig();
    seedRecord(text);
    // A user edit inside our provider block must still win over the catalog
    // drift checks, even though unrelated siblings are allowed to change.
    const editedDocument = JSON.parse(text) as {
      providers: Record<string, Record<string, unknown>>;
    };
    editedDocument.providers.opencodex!.baseUrl = "http://user-edited.invalid/v1";
    writeFileSync(
      join(home, ".pi", "agent", "models.json"),
      `${JSON.stringify(editedDocument, null, 2)}\n`,
    );
    const status = readIntegrationState(input());
    expect(status.state).toBe("conflict");
    expect(status.reason).toBe("foreign-edit");
  });

  test("conflict: our key exists with no ownership record at all", () => {
    seedOurConfig();
    const status = readIntegrationState(input());
    expect(status.state).toBe("conflict");
    expect(status.reason).toBe("unowned-key");
  });

  test("unsafe: the config path is a directory", () => {
    mkdirSync(join(home, ".pi", "agent", "models.json"), { recursive: true });
    const status = readIntegrationState(input());
    expect(status.state).toBe("unsafe");
    expect(status.reason).toBe("not-regular-file");
  });

  test("unsafe: the file cannot be parsed", () => {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "models.json"), "{{{\n");
    const status = readIntegrationState(input());
    expect(status.state).toBe("unsafe");
    expect(status.reason).toBe("unparseable");
  });
});

describe("the unified six-state status contract", () => {
  test("projects every detailed condition into the same six values", () => {
    const cases = [
      [{ safetyState: "absent" as const, installed: true, pending: false }, "off"],
      [{ safetyState: "current" as const, installed: true, pending: false }, "on"],
      [{ safetyState: "stale" as const, installed: true, pending: false }, "modified"],
      [{ safetyState: "conflict" as const, installed: true, pending: false }, "conflict"],
      [{ safetyState: "current" as const, installed: true, pending: true }, "recovering"],
      [{ safetyState: "unsafe" as const, installed: true, pending: false }, "unavailable"],
      [{ safetyState: "absent" as const, installed: false, pending: false }, "unavailable"],
    ] as const;
    expect(cases.map(([input]) => unifiedIntegrationState(input))).toEqual(cases.map(([, state]) => state));
    expect(new Set(cases.map(([, state]) => state))).toEqual(new Set(UNIFIED_INTEGRATION_STATES));
  });

  test("a pending journal takes precedence over a missing client directory", () => {
    expect(unifiedIntegrationState({ safetyState: "absent", installed: false, pending: true })).toBe("recovering");
  });

  test("a P3-5b pending journal is reported as recovering by the reader", async () => {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    expect((await applyIntegrationCoordinated(input())).ok).toBe(true);
    const configPath = join(home, ".pi", "agent", "models.json");
    const current = readFileSync(configPath, "utf8");
    interruptLatestChange(store(), "pi", current);
    expect(readIntegrationState(input()).unifiedState).toBe("recovering");
  });

  test("the projection is client-independent for every registered integration", () => {
    for (const clientId of INTEGRATION_CLIENT_IDS) {
      expect({ clientId, state: unifiedIntegrationState({ safetyState: "current", installed: true, pending: false }) })
        .toEqual({ clientId, state: "on" });
    }
  });
});

describe("ordering guards", () => {
  test("an unreadable file is never reported as absent", () => {
    // stat says file, read fails: a real file we cannot see.
    const io = {
      ...fileIO(),
      statKind: () => "file" as const,
      readText: () => ({ kind: "failed" as const, code: "EACCES" }),
      appendJournal: () => {},
      putRecord: () => {},
      dropRecord: () => {},
    };
    const status = readIntegrationState(input({ io }));
    expect(status.state).toBe("unsafe");
    expect(status.state).not.toBe("absent");
  });

  test("a foreign edit is never reported as stale", () => {
    // Both axes differ: the owned fragment changed AND the contribution moved
    // on. The foreign edit must win, because reporting drift here would let a
    // later disable delete the user's change.
    const previousModels: ExportModel[] = [
      { namespaced: "anthropic/claude-opus-4-7", provider: "anthropic", id: "claude-opus-4-7", contextWindow: 200_000 },
    ];
    const text = seedOurConfig(previousModels);
    seedRecord(text, undefined, previousModels);
    const editedDocument = JSON.parse(text) as {
      providers: Record<string, Record<string, unknown>>;
    };
    editedDocument.providers.opencodex!.baseUrl = "http://user-edited.invalid/v1";
    writeFileSync(
      join(home, ".pi", "agent", "models.json"),
      `${JSON.stringify(editedDocument, null, 2)}\n`,
    );
    const status = readIntegrationState(input());
    expect(status.state).toBe("conflict");
    expect(status.reason).toBe("foreign-edit");
  });

  test("a file that is not UTF-8 is never read as a text it does not hold", () => {
    const path = join(home, "encoded.json");
    const load = (...bytes: (string | number[])[]) => {
      writeFileSync(path, Buffer.concat(bytes.map(part => Buffer.from(part as string))));
      return loadTarget({ ...fileIO(), appendJournal: () => {}, putRecord: () => {}, dropRecord: () => {} }, path);
    };
    for (const text of ["", "{}", "\uFEFF{}", '{ "name": "\uC6D0\uBCF8 \u{1F600} \uFFFD" }']) expect(load(text)).toEqual({ ok: true, before: text });
    // Korean in CP949, one Latin-1 letter, a character cut off at the end, and UTF-16.
    for (const bytes of [[0xbf, 0xf8, 0xba, 0xbb], [0xe9], [0xec, 0x9b], [0xff, 0xfe, 0x7b, 0x00, 0x7d, 0x00]]) {
      expect(load("// ", bytes)).toEqual({ ok: false, why: "read-failed", notUtf8: path });
    }
  });

  test("a stat failure is not absence either", () => {
    const io = {
      ...fileIO(),
      statKind: () => "failed" as const,
      appendJournal: () => {},
      putRecord: () => {},
      dropRecord: () => {},
    };
    expect(loadTarget(io, "/nowhere").ok).toBe(false);
  });

  /**
   * The DEFAULT io is what ships. Substituting a fake statKind proves the
   * classifier's ordering but would pass even if fileIO collapsed EACCES into
   * "missing" — so exercise the real implementation against a real
   * unreadable path.
   */
  test("the default IO reports a real unreadable file as failed, not missing", () => {
    const io = fileIO();
    const secret = join(home, "locked", "models.json");
    mkdirSync(join(home, "locked"), { recursive: true });
    writeFileSync(secret, "{}\n");
    chmodSync(join(home, "locked"), 0o000);
    try {
      const kind = io.statKind(secret);
      // Some CI users (root, or a filesystem without POSIX modes) can still
      // stat it; only assert the distinction where the OS actually enforces it.
      if (kind !== "file") {
        expect(kind).toBe("failed");
        expect(loadTarget(io, secret)).toEqual({ ok: false, why: "read-failed" });
      }
      // A genuinely absent path is the other side of the distinction.
      expect(io.statKind(join(home, "definitely-not-there"))).toBe("missing");
    } finally {
      chmodSync(join(home, "locked"), 0o700);
    }
  });

  /**
   * A record proves ownership of ONE file. This is the case that would let a
   * disable delete fragments from a file we never wrote.
   */
  test("a record from another config path never grants ownership here", () => {
    const text = seedOurConfig();
    const record = seedRecord(text);
    // Same client, same bytes, same fingerprints — different file. That happens
    // whenever HOME or a client's own *_HOME variable moves.
    writeRecord({ ...record, configPath: join(home, "elsewhere", "models.json") }, stateRoot);
    const status = readIntegrationState(input());
    expect(status.state).toBe("conflict");
    expect(status.reason).toBe("unowned-key");
  });

  /**
   * The records file is keyed by client, so a mismatched `clientId` inside the
   * entry only arises from a hand-edited or half-migrated store. It still must
   * not grant ownership: the writer would then remove fragments on behalf of a
   * client that never applied anything here.
   */
  test("a record whose clientId disagrees with its key never grants ownership", () => {
    const text = seedOurConfig();
    const record = seedRecord(text);
    writeFileSync(
      join(stateRoot, "records.json"),
      `${JSON.stringify({ pi: { ...record, clientId: "kimi" } }, null, 2)}\n`,
    );
    const status = readIntegrationState(input());
    expect(status.state).toBe("conflict");
    expect(status.reason).toBe("unowned-key");
  });

  /**
   * An unreadable memory is never permission to delete. A corrupt records file
   * means "we remember nothing", and our block on disk then reads as someone
   * else's — not as ours to overwrite or remove.
   */
  test("a corrupt records file fails closed to conflict, never to current", () => {
    const text = seedOurConfig();
    seedRecord(text);
    writeFileSync(join(stateRoot, "records.json"), "{ this is not json\n");
    const status = readIntegrationState(input());
    expect(status.state).toBe("conflict");
    expect(status.reason).toBe("unowned-key");
    // No stale provenance leaks out of a memory we could not read.
    expect(status.appliedAt).toBeUndefined();
    expect(status.lastOpId).toBeUndefined();
  });

  /**
   * Retention is derived from what is ON DISK. When the snapshot directory
   * cannot be inspected the status must say so (-1, degraded) instead of
   * reporting a reassuring zero.
   */
  test("an uninspectable snapshot directory reports degraded retention", () => {
    const bound = store();
    bound.captureSnapshot("pi", "op-1", "bytes\n");
    const snapshots = join(stateRoot, "snapshots");
    chmodSync(snapshots, 0o000);
    try {
      // Running as root defeats the permission bit; assert only where the OS
      // enforces it.
      if (bound.countSnapshots("pi") === null) {
        const status = readIntegrationState(input({ store: bound }));
        expect(status.snapshotCount).toBe(-1);
        expect(status.retentionDegraded).toBe(true);
      }
    } finally {
      chmodSync(snapshots, 0o700);
    }
  });
});

describe("classifier unit behavior", () => {
  const contribution = EXPORT_CLIENTS.pi.buildContribution({
    baseUrl: "http://127.0.0.1:10100/v1",
    models: MODELS,
    config: CONFIG,
  });

  test("a document whose container is an array is unsafe, not absent", () => {
    /*
     * This used to assert `absent`, on the reasoning that not throwing was
     * enough. It is not: `absent` authorizes an apply, and `setPath` replaces
     * a non-object container with `{}` on its way to our leaf — so a user with
     * `providers: []` (legal in their schema, not in ours) had it silently
     * replaced by an operation that reported success.
     */
    const result = classifyIntegration({
      fileText: "{}",
      fileIsRegular: true,
      parsed: { providers: [] },
      record: null,
      contribution,
    });
    expect(result).toEqual({ state: "unsafe", reason: "blocked-container" });
  });

  test("a scalar where a container belongs is unsafe too", () => {
    const result = classifyIntegration({
      fileText: "{}",
      fileIsRegular: true,
      parsed: { providers: "not-an-object" },
      record: null,
      contribution,
    });
    expect(result).toEqual({ state: "unsafe", reason: "blocked-container" });
  });

  test("an ordinary empty container is still absent, not blocked", () => {
    // The guard must not turn a normal first-time apply into a refusal.
    const result = classifyIntegration({
      fileText: "{}",
      fileIsRegular: true,
      parsed: { providers: {} },
      record: null,
      contribution,
    });
    expect(result.state).toBe("absent");
  });

  test("PARSE_FAILED short-circuits before any fragment lookup", () => {
    const result = classifyIntegration({
      fileText: "{{{",
      fileIsRegular: true,
      parsed: PARSE_FAILED,
      record: null,
      contribution,
    });
    expect(result).toEqual({ state: "unsafe", reason: "unparseable" });
  });

  test("parseConfig treats an empty file as an empty document, not a failure", () => {
    expect(parseConfig("", "json")).toEqual({});
    expect(parseConfig(null, "yaml")).toEqual({});
    expect(parseConfig("{{{", "json")).toBe(PARSE_FAILED);
  });

  test("parseConfig refuses typed TOML dates before a JSON clone can turn them into strings", () => {
    for (const literal of [
      "2026-09-05T10:00:00Z",
      "2026-09-05T10:00:00-07:00",
      "2026-09-05T10:00:00.123456",
      "2026-09-05",
      "10:00:00.123456",
    ]) {
      for (const text of [
        `expires = ${literal}\n`,
        `[user]\nexpires = ${literal}\n`,
        `items = [{ expires = ${literal} }]\n`,
      ]) {
        expect(parseConfig(text, "toml")).toBe(PARSE_FAILED);
      }
      expect(parseConfig(`expires = "${literal}"\n`, "toml")).toEqual({ expires: literal });
    }
  });

  test("parseConfig refuses json number literals a rewrite would change", () => {
    // Overflow to Infinity — a rewrite would bake in null.
    expect(parseConfig("{\"a\": 1e999}", "json")).toBe(PARSE_FAILED);
    expect(parseConfig("[-1e999]", "json")).toBe(PARSE_FAILED);
    // Rounded at parse: consumers reading JSON integers exactly (python, jq)
    // would see a different value after the rewrite.
    expect(parseConfig("{\"a\": 9007199254740993}", "json")).toBe(PARSE_FAILED);
    expect(parseConfig("{\"a\": [{\"b\": [9007199254740993]}]}", "json")).toBe(PARSE_FAILED);
    // Negative zero re-serializes as 0 — in every literal spelling.
    expect(parseConfig("{\"a\": -0}", "json")).toBe(PARSE_FAILED);
    expect(parseConfig("{\"a\": -0.0}", "json")).toBe(PARSE_FAILED);
    expect(parseConfig("{\"a\": -0e5}", "json")).toBe(PARSE_FAILED);
    // Scanner lexing edges: a bare top-level literal (token touches both text
    // boundaries), a literal right after a comma, and a backslash-terminated
    // string followed by a real literal (escape-flag handling).
    expect(parseConfig("9007199254740993", "json")).toBe(PARSE_FAILED);
    expect(parseConfig("[1, 9007199254740993]", "json")).toBe(PARSE_FAILED);
    expect(parseConfig("{\"a\": \"x\\\\\", \"b\": 9007199254740993}", "json")).toBe(PARSE_FAILED);
    // Underflow: a nonzero value the parse already flattened to +0, so a
    // rewrite would write 0. The sign is irrelevant here.
    expect(parseConfig("{\"a\": 1e-9999}", "json")).toBe(PARSE_FAILED);
    expect(parseConfig("{\"a\": -1e-9999}", "json")).toBe(PARSE_FAILED);
    expect(parseConfig("{\"a\": 0.00001e-9999}", "json")).toBe(PARSE_FAILED);
  });

  test("parseConfig refuses duplicate json members a rewrite would delete", () => {
    // JSON.parse keeps only the last member, so serializing the parsed
    // document drops the earlier one — content loss, not normalization.
    expect(parseConfig("{\"a\": 1, \"a\": 2}", "json")).toBe(PARSE_FAILED);
    expect(parseConfig("{\"providers\": {\"mine\": 1}, \"providers\": {\"ocx\": 2}}", "json"))
      .toBe(PARSE_FAILED);
    // Two spellings of ONE member name: the comparison is on decoded names.
    expect(parseConfig("{\"a\": 1, \"\\u0061\": 2}", "json")).toBe(PARSE_FAILED);
    // Nested, and after a closed container (the frame must pop, not leak).
    expect(parseConfig("{\"x\": {\"a\": 1, \"a\": 2}}", "json")).toBe(PARSE_FAILED);
    expect(parseConfig("{\"a\": {\"b\": 1}, \"a\": 2}", "json")).toBe(PARSE_FAILED);
    expect(parseConfig("{\"a\": [1], \"a\": 2}", "json")).toBe(PARSE_FAILED);
  });

  test("parseConfig keeps repeated names that are separate json members", () => {
    // Same name in sibling objects, in array elements, and as string data —
    // none of these lose anything in a rewrite.
    expect(parseConfig("{\"a\": {\"b\": 1}, \"c\": {\"b\": 2}}", "json"))
      .toEqual({ a: { b: 1 }, c: { b: 2 } });
    expect(parseConfig("[{\"a\": 1}, {\"a\": 2}]", "json")).toEqual([{ a: 1 }, { a: 2 }]);
    expect(parseConfig("{\"a\": \"x:y\", \"b\": \"a\"}", "json"))
      .toEqual({ a: "x:y", b: "a" });
    // A colon and a brace inside a string must not be read as structure.
    expect(parseConfig("{\"a\": \"{\\\"a\\\": 1, \\\"a\\\": 2}\"}", "json"))
      .toEqual({ a: "{\"a\": 1, \"a\": 2}" });
  });

  test("parseConfig keeps json numbers that underflow to a genuine zero", () => {
    // Exact-zero spellings: the value never changes, only the spelling may.
    expect(parseConfig("{\"a\": 0e10}", "json")).toEqual({ a: 0 });
    expect(parseConfig("{\"a\": 0.0}", "json")).toEqual({ a: 0 });
    // A subnormal is a representable nonzero double — it survives a rewrite.
    expect(parseConfig("{\"a\": 1e-320}", "json")).toEqual({ a: 1e-320 });
  });

  test("parseConfig refuses json nested deeper than the rewrite can carry", () => {
    // Nesting past the ceiling: parse would succeed, but the downstream
    // rewrite machinery recurses — refuse at the trust boundary.
    expect(parseConfig(`${"[".repeat(1001)}1${"]".repeat(1001)}`, "json")).toBe(PARSE_FAILED);
    // The exact boundary: what the scanner admits, the serializer must also
    // rewrite — one document through both layers, or a config the classifier
    // reported recoverable would refuse at rewrite time.
    const atCeiling = parseConfig(`${"[".repeat(1000)}1${"]".repeat(1000)}`, "json");
    expect(atCeiling).not.toBe(PARSE_FAILED);
    expect(() => serializeDocument(atCeiling, "json")).not.toThrow();
    // Brackets inside strings do not count toward depth.
    expect(parseConfig(`{"a": "${"[".repeat(2000)}"}`, "json"))
      .toEqual({ a: "[".repeat(2000) });
  });

  test("parseConfig keeps json numbers that round-trip exactly", () => {
    // 1e21 and 2^54 are exactly representable doubles; only the literal's
    // spelling may normalize, never the value any JSON consumer reads.
    expect(parseConfig("{\"a\": 1e21}", "json")).toEqual({ a: 1e21 });
    expect(parseConfig("{\"a\": 18014398509481984}", "json")).toEqual({ a: 2 ** 54 });
    // A huge number inside a string is data, not a number literal — even
    // behind an escaped quote.
    expect(parseConfig("{\"a\": \"1e999\"}", "json")).toEqual({ a: "1e999" });
    expect(parseConfig("{\"a\": \"id 9007199254740993 ok\"}", "json"))
      .toEqual({ a: "id 9007199254740993 ok" });
    expect(parseConfig("{\"a\": \"he said \\\" 9007199254740993\"}", "json"))
      .toEqual({ a: "he said \" 9007199254740993" });
    // Decimal/exponent spellings are float semantics for every consumer —
    // they round identically before and after a rewrite, so they stay usable
    // (only plain digit runs carry exact-integer semantics, e.g. python's
    // json module reads them as arbitrary-precision int).
    expect(parseConfig("{\"a\": 9007199254740993e0}", "json"))
      .toEqual({ a: 9007199254740992 });
    expect(parseConfig("{\"a\": 9007199254740993.0}", "json"))
      .toEqual({ a: 9007199254740992 });
    // The guard is json-only: json5 keeps today's behavior.
    expect(parseConfig("{\"a\": 9007199254740993}", "json5")).toEqual({ a: 9007199254740992 });
  });

  test("fragment order does not change the contribution fingerprint", () => {
    const reversed = { ...contribution, fragments: [...contribution.fragments].reverse() };
    expect(canonicalContribution(reversed)).toBe(canonicalContribution(contribution));
  });

  test("nested JSON object key order does not change the contribution fingerprint (#2759)", () => {
    const original = {
      clientId: "zcode" as const,
      fragments: [{
        path: ["provider", "opencodex"],
        value: {
          enabled: true,
          options: { apiKey: "loopback", baseURL: "http://127.0.0.1:10100/v1" },
          models: {
            routed: {
              modalities: { input: ["text", "image"], output: ["text"] },
              limit: { context: 350_000 },
            },
          },
        },
      }],
    };
    const reordered = {
      clientId: "zcode" as const,
      fragments: [{
        path: ["provider", "opencodex"],
        value: {
          models: {
            routed: {
              limit: { context: 350_000 },
              modalities: { output: ["text"], input: ["text", "image"] },
            },
          },
          options: { baseURL: "http://127.0.0.1:10100/v1", apiKey: "loopback" },
          enabled: true,
        },
      }],
    };

    expect(semanticContribution(reordered)).toBe(semanticContribution(original));
    const reorderedArray = structuredClone(reordered);
    reorderedArray.fragments[0]!.value.models.routed.modalities.input = ["image", "text"];
    expect(semanticContribution(reorderedArray)).not.toBe(semanticContribution(original));
  });
});

describe("ownership is scoped to recorded fragments", () => {
  const ownedValue = {
    baseUrl: "http://127.0.0.1:10100/v1",
    api: "openai-chat",
  };
  const ownedContribution = {
    clientId: "omp" as const,
    fragments: [{ path: ["providers", "opencodex"], value: ownedValue }],
  };
  const extraValue = {
    baseUrl: "https://freebuff.invalid/v1",
    api: "openai-chat",
  };
  const documentWithExtra = {
    providers: { opencodex: ownedValue, freebuff: extraValue },
  };
  const originalText = "providers:\n  opencodex:\n    baseUrl: http://127.0.0.1:10100/v1\n    api: openai-chat\n";
  const textWithExtra = `${originalText}  freebuff:\n    baseUrl: https://freebuff.invalid/v1\n    api: openai-chat\n`;
  const record: OwnershipRecord = {
    clientId: "omp",
    configPath: "/tmp/models.yml",
    // The extra provider was added after this record was written. The
    // classifier must not use this whole-file hash to claim our block changed.
    fileFingerprint: fingerprint(originalText),
    blockFingerprint: fingerprint(canonicalContribution(ownedContribution)),
    fragmentPaths: [["providers", "opencodex"]],
    appliedAt: "2026-08-02T00:00:00.000Z",
    opId: "seeded-op",
  };

  test("an unrelated extra fragment remains current", () => {
    const result = classifyIntegration({
      fileText: textWithExtra,
      fileIsRegular: true,
      parsed: documentWithExtra,
      record,
      contribution: ownedContribution,
    });

    expect(result).toEqual({ state: "current" });
  });

  test("DSH also ignores whole-file edits outside its registry-declared fragment", () => {
    const dshContribution = {
      clientId: "dsh" as const,
      fragments: [{
        path: ["llm-pi-ai", "providers", "opencodex"],
        value: ownedValue,
      }],
    };
    const dshDocument = {
      "agent-default-model": "user-edited-after-apply",
      "llm-pi-ai": { providers: { opencodex: ownedValue } },
    };
    const dshRecord: OwnershipRecord = {
      ...record,
      clientId: "dsh",
      configPath: "/tmp/settings.yaml",
      blockFingerprint: fingerprint(canonicalContribution(dshContribution)),
      fragmentPaths: [["llm-pi-ai", "providers", "opencodex"]],
    };
    expect(classifyIntegration({
      fileText: "agent-default-model: user-edited-after-apply\n",
      fileIsRegular: true,
      parsed: dshDocument,
      record: dshRecord,
      contribution: dshContribution,
      clientId: "dsh",
      configPath: "/tmp/settings.yaml",
    })).toEqual({ state: "current" });
  });

  test("an unrelated extra fragment remains stale when our catalog moves", () => {
    const newerContribution = {
      ...ownedContribution,
      fragments: [
        {
          ...ownedContribution.fragments[0],
          value: { ...ownedValue, model: "new-model" },
        },
      ],
    };
    const result = classifyIntegration({
      fileText: textWithExtra,
      fileIsRegular: true,
      parsed: documentWithExtra,
      record,
      contribution: newerContribution,
    });

    expect(result).toEqual({ state: "stale" });
  });

  test("modifying an owned fragment remains a conflict", () => {
    const editedDocument = {
      providers: {
        opencodex: { ...ownedValue, baseUrl: "http://user-edited.invalid/v1" },
        freebuff: extraValue,
      },
    };
    const result = classifyIntegration({
      fileText: `${JSON.stringify(editedDocument, null, 2)}\n`,
      fileIsRegular: true,
      parsed: editedDocument,
      record,
      contribution: ownedContribution,
    });

    expect(result).toEqual({ state: "conflict", reason: "foreign-edit" });
  });

  test("json clients report a sibling edit as stale, not conflict", () => {
    // Strict JSON cannot carry comments — a commented file fails parsing long
    // before this branch — so rewriting the document cannot destroy anything
    // but formatting. Refusing forever here dead-ended the integration on the
    // user's first own config edit (#1631).
    const piContribution = { ...ownedContribution, clientId: "pi" as const };
    const piRecord: OwnershipRecord = {
      ...record,
      clientId: "pi",
      configPath: "/tmp/pi-models.json",
      blockFingerprint: fingerprint(canonicalContribution(piContribution)),
    };
    const result = classifyIntegration({
      fileText: textWithExtra,
      fileIsRegular: true,
      parsed: documentWithExtra,
      record: piRecord,
      contribution: piContribution,
    });

    expect(result).toEqual({ state: "stale" });
  });

  test("Hermes also ignores whole-file edits outside its registry-declared fragment", () => {
    // Hermes declares sourcePreservingYaml: { path: ["providers", "opencodex"] }.
    const contribution = { ...ownedContribution, clientId: "hermes" as const };
    const clientRecord: OwnershipRecord = {
      ...record,
      clientId: "hermes",
      configPath: "/tmp/hermes-config.yaml",
      blockFingerprint: fingerprint(canonicalContribution(contribution)),
    };
    const result = classifyIntegration({
      fileText: textWithExtra,
      fileIsRegular: true,
      parsed: documentWithExtra,
      record: clientRecord,
      contribution,
    });
    expect(result).toEqual({ state: "current" });
  });

  test("Kimi patches its TOML tables in place, so a sibling edit is not a conflict (#9152)", () => {
    const contribution = { ...ownedContribution, clientId: "kimi" as const };
    const result = classifyIntegration({
      fileText: textWithExtra,
      fileIsRegular: true,
      parsed: documentWithExtra,
      record: {
        ...record,
        clientId: "kimi",
        configPath: "/tmp/kimi-config.toml",
        blockFingerprint: fingerprint(canonicalContribution(contribution)),
      },
      contribution,
    });
    expect(result).toEqual({ state: "current" });
  });

  // Re-serializing a whole document in these formats would drop any comments
  // the user keeps next to our block, so file-level drift stays a hard
  // conflict for every one of them. OpenClaw left this list when its JSON5 file
  // came to be patched in place (tests/clients/file-client-preservation.test.ts).
  for (const { clientId, configPath } of [
    { clientId: "gajae" as const, configPath: "/tmp/gajae-models.yaml" },
    { clientId: "raycast" as const, configPath: "/tmp/raycast-providers.yaml" },
  ]) {
    test(`${clientId} (comment-capable) still conflicts on an unrelated source edit`, () => {
      const contribution = { ...ownedContribution, clientId };
      const clientRecord: OwnershipRecord = {
        ...record,
        clientId,
        configPath,
        blockFingerprint: fingerprint(canonicalContribution(contribution)),
      };
      const result = classifyIntegration({
        fileText: textWithExtra,
        fileIsRegular: true,
        parsed: documentWithExtra,
        record: clientRecord,
        contribution,
      });

      expect(result).toEqual({ state: "conflict", reason: "foreign-edit" });
    });
  }

  test("a json sibling edit combined with an edit inside our block is still a conflict", () => {
    // The sibling-edit exemption must never mask tampering with an owned
    // fragment: the block check runs first.
    const piContribution = { ...ownedContribution, clientId: "pi" as const };
    const piRecord: OwnershipRecord = {
      ...record,
      clientId: "pi",
      configPath: "/tmp/pi-models.json",
      blockFingerprint: fingerprint(canonicalContribution(piContribution)),
    };
    const editedDocument = {
      providers: {
        opencodex: { ...ownedValue, baseUrl: "http://user-edited.invalid/v1" },
        freebuff: extraValue,
      },
    };
    const result = classifyIntegration({
      fileText: `${JSON.stringify(editedDocument, null, 2)}\n`,
      fileIsRegular: true,
      parsed: editedDocument,
      record: piRecord,
      contribution: piContribution,
    });

    expect(result).toEqual({ state: "conflict", reason: "foreign-edit" });
  });
});

describe("installation detection is independent of config state", () => {
  test("installed is false when the client's directory is absent", () => {
    expect(readIntegrationState(input()).installed).toBe(false);
  });

  test("installed is true once the directory exists, even with no config", () => {
    mkdirSync(join(home, ".pi"), { recursive: true });
    const status = readIntegrationState(input());
    expect(status.installed).toBe(true);
    expect(status.state).toBe("absent");
  });
});

/**
 * The loopback set decides whether we write a config that 401s, so it is pinned
 * at the seam WP3 actually calls — not only on the export registry it reads
 * from. Rationale and the per-client table: 020 §1 amendment.
 */
describe("the loopback-only set is one fact, read through one seam", () => {
  test("identifies exactly the registered loopback-only clients", () => {
    const loopbackOnly = INTEGRATION_CLIENT_IDS.filter(id => isLoopbackOnly(id));
    expect(loopbackOnly).toEqual(["qoder", "qoder-cn", "workbuddy", "workbuddy-ai", "pi", "omp", "kimi", "gajae", "dsh", "mcode", "zcode", "commandcode", "prime", "aside", "raycast", "omo", "cline", "droid", "gentle-shell", "t3code", "github-copilot-app", "github-copilot", "gemini-cli"]);
  });

  test("the registry restates nothing — it reads the export spec", () => {
    for (const id of INTEGRATION_CLIENT_IDS) {
      expect(isLoopbackOnly(id)).toBe(EXPORT_CLIENTS[id].loopbackOnly);
    }
  });
});

describe("the managed file size bound", () => {
  test("a config past the read bound classifies unsafe, never absent", () => {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    const path = join(home, ".pi", "agent", "models.json");
    writeFileSync(path, `{"pad":"${"x".repeat(4 * 1024 * 1024)}"}\n`);
    const status = readIntegrationState(input());
    /*
     * Too large to read is a read failure like any other: the file reports
     * unsafe rather than absent, so nothing mistakes it for an empty target
     * a write could replace.
     */
    expect(status.state).toBe("unsafe");
    expect(status.reason).toBe("unparseable");
    expect(loadTarget(fileIO(), path)).toEqual({ ok: false, why: "read-failed" });
  });
});
