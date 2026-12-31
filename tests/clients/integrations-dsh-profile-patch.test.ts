import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DSH_PROFILE_PROVIDER_PATH, type ExportModel } from "../../src/clients/config-export";
import { refreshOwnedCatalogIntegrations } from "../../src/integrations/catalog-refresh";
import { INTEGRATION_CLIENTS } from "../../src/integrations/registry";
import { defaultIntegrationIO } from "../../src/integrations/config-io";
import { previewIntegration } from "../../src/integrations/mutation-plan";
import { readIntegrationState, readPath } from "../../src/integrations/state";
import { createIntegrationStateStore, type IntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegration,
  applyIntegrationCoordinated,
  disableIntegration,
  disableIntegrationCoordinated,
  refreshIntegration,
  restoreIntegration,
  restoreIntegrationCoordinated,
  overwriteIntegration,
  overwriteIntegrationCoordinated,
  type IntegrationWriteInput,
} from "../../src/integrations/writer";
import { IntegrationWriterLockBusyError, IntegrationWriterLockIOError, type IntegrationWriterLockSeams } from "../../src/integrations/writer-lock";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
let store: IntegrationStateStore;

const TEST_ENV = {} as NodeJS.ProcessEnv;
const MODELS: ExportModel[] = [
  { namespaced: "anthropic/claude-opus-4-8", provider: "anthropic", id: "claude-opus-4-8", contextWindow: 200_000 },
];
const MORE_MODELS: ExportModel[] = [
  ...MODELS,
  { namespaced: "xai/grok-4-2", provider: "xai", id: "grok-4-2", contextWindow: 256_000 },
];
const CONFIG: OcxConfig = {
  port: 10100,
  hostname: "127.0.0.1",
  defaultProvider: "mock",
  providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1" } },
} as unknown as OcxConfig;

/** What DSH writes into a profile it has just created. */
const TEMPLATE = [
  "# Your patch layer for this dsh profile, applied after every bundle layer:",
  "# a top-level YAML array of loader patch entries (id-targeted config",
  "# overrides, disables, and insert lists; `!!js` expressions allowed).",
  "[]",
  "",
].join("\n");

const LIVED_IN = [
  "# Your patch layer for this dsh profile.",
  "- id: session-persistence-jsonl",
  "  config:",
  "    root: !!js dshHomePath('sessions')",
  "- id: llm-pi-ai",
  "  name: '@deepseek-ai/dsh-llm-pi-ai'",
  "  config:",
  "    providers:",
  "      mine: # kept by hand",
  "        api: openai-completions",
  "        baseURL: http://127.0.0.1:9999/v1",
  "- id: ui-chat",
  "  config:",
  "    transcriptView: detailed",
  "",
].join("\n");

const spec = () => INTEGRATION_CLIENTS.dsh;
const storePath = () => spec().currentStore!.path(TEST_ENV, home);
const tuiStorePath = () => INTEGRATION_CLIENTS["dsh-tui"].currentStore!.path(TEST_ENV, home);
const settingsPath = () => spec().configPath(TEST_ENV, home);
const readStore = () => readFileSync(storePath(), "utf8");
const parsedStore = () => Bun.YAML.parse(readStore());

function installDesktop(contents: string): string {
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
  return path;
}

function input(overrides: Partial<IntegrationWriteInput> = {}): IntegrationWriteInput {
  return { clientId: "dsh", models: MODELS, config: CONFIG, port: 10100, env: TEST_ENV, home, store, ...overrides };
}

// Observe actual filesystem locks at the mutation boundary, including undo.
function lockedInput(): IntegrationWriteInput {
  const io = defaultIntegrationIO(store);
  return input({ io: { ...io, writeText: (path, text) => {
    expect(existsSync(`${settingsPath()}.lock`)).toBe(true);
    if (path === storePath()) expect(existsSync(join(dirname(path), "package.json.lock"))).toBe(true);
    io.writeText(path, text);
  } } });
}

function realLocks(onAcquire?: (path: string) => void): IntegrationWriterLockSeams {
  return {
    writeFile: async (path, payload, options) => {
      onAcquire?.(path);
      await writeFile(path, payload, options);
    },
    removeFile: async path => { await rm(path); },
    now: () => 0, delay: async () => {}, pid: 4242,
  };
}

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), "ocx-dsh-profile-"));
  home = join(base, "home");
  mkdirSync(join(home, ".dsh"), { recursive: true });
  store = createIntegrationStateStore(join(base, "store", "integrations"));
});

afterEach(() => {
  removeTreeWithRetry(dirname(home));
});

describe("DSH Desktop profile patch", () => {
  test("enable replaces the empty `[]` with our row and keeps DSH's header", () => {
    const path = installDesktop(TEMPLATE);

    expect(applyIntegration(input()).ok).toBe(true);

    const text = readStore();
    expect(text.startsWith(TEMPLATE.slice(0, TEMPLATE.indexOf("[]")))).toBe(true);
    expect(text).toContain("- id: llm-pi-ai\n  config:\n    providers:\n      opencodex:\n");
    expect(readPath(parsedStore(), [...DSH_PROFILE_PROVIDER_PATH, "api"])).toBe("openai-responses");
    expect(existsSync(settingsPath())).toBe(false);
    expect(store.readRecords().dsh?.configPath).toBe(path);
    expect(readIntegrationState(input())).toMatchObject({ state: "current", configPath: path });
  });

  test("enable joins the user's own llm-pi-ai row without touching any other byte", () => {
    installDesktop(LIVED_IN);

    expect(applyIntegration(input()).ok).toBe(true);

    const text = readStore();
    const ours = text.indexOf("      opencodex:");
    expect(ours).toBeGreaterThan(0);
    // Everything before our block and everything after it is what the user had.
    expect(text.slice(0, ours)).toBe(LIVED_IN.slice(0, LIVED_IN.indexOf("- id: ui-chat")));
    expect(text.endsWith("- id: ui-chat\n  config:\n    transcriptView: detailed\n")).toBe(true);
    const providers = readPath(parsedStore(), ["[id=llm-pi-ai]", "config", "providers"]) as Record<string, unknown>;
    expect(Object.keys(providers)).toEqual(["mine", "opencodex"]);
  });

  test("automatic catalog refresh updates the owned DSH Desktop profile", async () => {
    installDesktop(LIVED_IN);
    expect(applyIntegration(input()).ok).toBe(true);
    expect(existsSync(settingsPath())).toBe(false);
    const minePath = ["[id=llm-pi-ai]", "config", "providers", "mine"];
    const userProvider = readPath(parsedStore(), minePath);
    expect(userProvider).toEqual({
      api: "openai-completions",
      baseURL: "http://127.0.0.1:9999/v1",
    });

    const outcomes = await refreshOwnedCatalogIntegrations(input({ models: MORE_MODELS }));

    const models = readPath(parsedStore(), [...DSH_PROFILE_PROVIDER_PATH, "models"]) as Array<{ id: string }>;
    expect(models.map(model => model.id)).toEqual(MORE_MODELS.map(model => model.namespaced));
    expect(outcomes).toEqual([{ client: "dsh", ok: true, changed: true }]);
    expect(readPath(parsedStore(), minePath)).toEqual(userProvider);
    expect(existsSync(settingsPath())).toBe(false);
  });

  test("a refresh rewrites only our provider, after DSH added a row of its own", () => {
    installDesktop(LIVED_IN);
    expect(applyIntegration(input()).ok).toBe(true);
    // DSH's settings form appends a row while we are not looking.
    writeFileSync(storePath(), `${readStore()}- id: ui-settings-general\n  config:\n    welcomeNoticeVersion: 2026-08-13.1\n`);

    expect(refreshIntegration(input({ models: MORE_MODELS })).ok).toBe(true);

    const models = readPath(parsedStore(), [...DSH_PROFILE_PROVIDER_PATH, "models"]) as Array<{ id: string }>;
    expect(models.map(model => model.id)).toEqual(MORE_MODELS.map(model => model.namespaced));
    expect(readStore()).toContain("    root: !!js dshHomePath('sessions')\n");
    expect(readStore().endsWith("    welcomeNoticeVersion: 2026-08-13.1\n")).toBe(true);
  });

  for (const initial of [TEMPLATE, "[]\n"]) {
    for (const position of ["before", "after"] as const) {
      test(`refresh keeps a created row's position with a user row ${position} (${initial === TEMPLATE ? "template" : "empty"})`, () => {
        installDesktop(initial);
        expect(applyIntegration(input()).ok).toBe(true);
        const created = store.readRecords().dsh!.createdContainers;
        const userRow = "# user's loader row\n- id: ui-settings-general\n  config:\n    welcomeNoticeVersion: 2026-08-13.1 # keep this comment\n";
        const managed = readStore();
        const header = initial.slice(0, initial.indexOf("[]"));
        writeFileSync(storePath(), position === "after"
          ? managed + userRow : header + userRow + managed.slice(header.length));

        expect(refreshIntegration(input({ models: MORE_MODELS }))).toMatchObject({ ok: true, changed: true });
        expect((parsedStore() as Array<{ id: string }>).map(row => row.id)).toEqual(position === "after"
          ? ["llm-pi-ai", "ui-settings-general"] : ["ui-settings-general", "llm-pi-ai"]);
        expect(readPath(parsedStore(), [...DSH_PROFILE_PROVIDER_PATH, "models"])).toHaveLength(MORE_MODELS.length);
        expect(readStore()).toContain(userRow);
        expect(store.readRecords().dsh!.createdContainers).toEqual(created);
        expect(refreshIntegration(input({ port: 10101 }))).toMatchObject({ ok: true, changed: true });
        expect(disableIntegration(input()).ok).toBe(true);
        expect(readStore()).toBe(header + userRow);
      });
    }
  }

  test("explicit overwrite also keeps a created row before a later user row", () => {
    installDesktop(TEMPLATE);
    expect(applyIntegration(input()).ok).toBe(true);
    const later = "- id: ui-chat\n  config:\n    transcriptView: detailed # keep\n";
    writeFileSync(storePath(), readStore().replace("openai-responses", "openai-completions") + later);
    expect(overwriteIntegration(input({ models: MORE_MODELS }))).toMatchObject({ ok: true, changed: true });
    expect((parsedStore() as Array<{ id: string }>).map(row => row.id)).toEqual(["llm-pi-ai", "ui-chat"]);
    expect(disableIntegration(input()).ok).toBe(true);
    expect(readStore()).toBe(TEMPLATE.slice(0, TEMPLATE.indexOf("[]")) + later);
  });

  test("disable gives back the exact file it was enabled on", () => {
    installDesktop(TEMPLATE);
    expect(applyIntegration(input()).ok).toBe(true);
    expect(disableIntegration(input()).ok).toBe(true);
    expect(readStore()).toBe(TEMPLATE);

    installDesktop(LIVED_IN);
    expect(applyIntegration(input()).ok).toBe(true);
    expect(disableIntegration(input()).ok).toBe(true);
    expect(readStore()).toBe(LIVED_IN);
  });

  for (const original of ["[]", "[]\r\n", "# header\r\n[]", TEMPLATE.replaceAll("\n", "\r\n"), LIVED_IN.trimEnd(), LIVED_IN.replaceAll("\n", "\r\n")]) {
    test(`disable preserves final newline and line endings (${JSON.stringify(original.slice(-12))})`, () => {
      installDesktop(original);
      expect(applyIntegration(input()).ok).toBe(true);
      expect(disableIntegration(input()).ok).toBe(true);
      expect(readStore()).toBe(original);
    });
  }

  test("disable keeps a row we created once the user put something of theirs in it", () => {
    installDesktop(TEMPLATE);
    expect(applyIntegration(input()).ok).toBe(true);
    writeFileSync(storePath(), readStore().replace("  config:\n", "  name: '@deepseek-ai/dsh-llm-pi-ai'\n  config:\n"));

    expect(disableIntegration(input()).ok).toBe(true);

    expect(parsedStore()).toEqual([{ id: "llm-pi-ai", name: "@deepseek-ai/dsh-llm-pi-ai" }]);
  });

  test("a Desktop profile whose patch is missing is reported, never written to the settings file", () => {
    // DSH manages the profile (its manifest exists) and renames settings.yaml to .imported on
    // startup, so a write there would orphan the ownership record: refuse with the remedy.
    mkdirSync(dirname(storePath()), { recursive: true });
    writeFileSync(join(dirname(storePath()), "package.json"), "{}\n");

    const status = readIntegrationState(input());
    expect(status.supersededBy).toBe(storePath());
    expect(status.supersededReason).toBe("missing-store");
    expect(status.missingStoreDocument).toBe("[]");
    // The preview carries the same structured remedy, so the dashboard can name what to create
    // in its own language instead of only the generic superseded-store refusal.
    expect(previewIntegration(input(), { operation: "apply" })).toMatchObject({
      canApply: false,
      refusalReason: "superseded_store",
      supersededReason: "missing-store",
      missingStoreDocument: "[]",
    });
    const applied = applyIntegration(input());
    expect(applied.ok).toBe(false);
    if (!applied.ok) {
      expect(applied.reason).toBe("superseded_store");
      expect(applied.message).toContain("does not exist");
      expect(applied.message).toContain("`[]`");
    }
    expect(existsSync(settingsPath())).toBe(false);
    expect(existsSync(storePath())).toBe(false);
    expect(store.readRecords().dsh).toBeUndefined();

    // Once the patch is back, enable writes the row DSH reads.
    installDesktop("[]\n");
    expect(applyIntegration(input()).ok).toBe(true);
    expect(readPath(parsedStore(), [...DSH_PROFILE_PROVIDER_PATH, "api"])).toBe("openai-responses");
  });

  test("the declared empty patch is the document the remedy text names", () => {
    const missing = spec().currentStore?.missingStore;
    expect(missing?.emptyDocument).toBe("[]");
    expect(missing?.remedy).toContain(`\`${missing?.emptyDocument}\``);
  });

  test("without a Desktop profile the legacy settings file is still the target", () => {
    expect(applyIntegration(input()).ok).toBe(true);
    expect(existsSync(settingsPath())).toBe(true);
    expect(existsSync(storePath())).toBe(false);
  });

  test("a profile patch that is not a list of rows is reported, never merged into", () => {
    installDesktop("llm-pi-ai:\n  providers: {}\n");

    const status = readIntegrationState(input());

    expect(status.supersededBy).toBe(storePath());
    expect(readStore()).toBe("llm-pi-ai:\n  providers: {}\n");
  });

  test("two llm-pi-ai rows are ambiguous, so nothing is written", () => {
    const twice = `${LIVED_IN}- id: llm-pi-ai\n  config:\n    providers: {}\n`;
    installDesktop(twice);

    expect(applyIntegration(input()).ok).toBe(false);
    expect(readStore()).toBe(twice);
  });

  test("a coordinated write holds DSH's profile lock as well as the settings lock", async () => {
    installDesktop(TEMPLATE);
    const locks: string[] = [];
    const seams: IntegrationWriterLockSeams = {
      writeFile: async path => { locks.push(path); },
      removeFile: async () => {},
      now: () => 0,
      delay: async () => {},
      pid: 4242,
    };

    expect((await applyIntegrationCoordinated(input(), { lockSeams: seams })).ok).toBe(true);

    expect(locks).toEqual([`${settingsPath()}.lock`, join(dirname(storePath()), "package.json.lock")]);
  });

  test("a profile appearing during settings-lock acquisition is locked before mutation", async () => {
    const acquired: string[] = [];
    const seams = realLocks(path => {
      acquired.push(path);
      if (path === `${settingsPath()}.lock`) installDesktop(TEMPLATE);
      else {
        expect(existsSync(`${settingsPath()}.lock`)).toBe(true);
        expect(readStore()).toBe(TEMPLATE);
      }
    });
    expect((await applyIntegrationCoordinated(lockedInput(), { lockSeams: seams })).ok).toBe(true);
    expect(acquired).toEqual([`${settingsPath()}.lock`, join(dirname(storePath()), "package.json.lock")]);
    expect(store.readRecords().dsh!.configPath).toBe(storePath());
    expect(existsSync(settingsPath())).toBe(false);
  });

  test("a profile appearing during revalidation is locked and revalidated again", async () => {
    let validations = 0;
    const options = {
      lockSeams: realLocks(),
      revalidate: async () => {
        validations += 1;
        expect(existsSync(`${settingsPath()}.lock`)).toBe(true);
        if (validations === 1) installDesktop(TEMPLATE);
        else expect(existsSync(join(dirname(storePath()), "package.json.lock"))).toBe(true);
        expect(readStore()).toBe(TEMPLATE);
        return null;
      },
    };
    expect((await applyIntegrationCoordinated(lockedInput(), options)).ok).toBe(true);
    expect(validations).toBe(2);
    expect(store.readRecords().dsh!.configPath).toBe(storePath());
  });

  test("revalidation can refuse the newly locked profile without writing it", async () => {
    let validations = 0;
    const result = await applyIntegrationCoordinated(lockedInput(), {
      lockSeams: realLocks(),
      revalidate: async () => {
        if (++validations === 1) { installDesktop(TEMPLATE); return null; }
        expect(existsSync(join(dirname(storePath()), "package.json.lock"))).toBe(true);
        return { ok: false, clientId: "dsh", reason: "conflict", state: "conflict", message: "plan changed" };
      },
    });
    expect(result).toMatchObject({ ok: false, message: "plan changed" });
    expect(readStore()).toBe(TEMPLATE);
    expect(store.readRecords().dsh).toBeUndefined();
    expect(existsSync(`${settingsPath()}.lock`)).toBe(false);
    expect(existsSync(join(dirname(storePath()), "package.json.lock"))).toBe(false);
  });

  for (const code of ["EACCES", "EEXIST"]) {
    test(`nested profile-lock acquisition failure (${code}) releases the settings lock`, async () => {
      installDesktop(TEMPLATE);
      const profileLock = join(dirname(storePath()), "package.json.lock");
      if (code === "EEXIST") writeFileSync(profileLock, "another writer\n");
      let now = 0;
      const seams = realLocks(path => {
        if (path === profileLock) {
          expect(existsSync(`${settingsPath()}.lock`)).toBe(true);
          expect(readStore()).toBe(TEMPLATE);
          throw Object.assign(new Error("lock denied"), { code });
        }
      });
      seams.now = () => now;
      seams.delay = async milliseconds => { now += milliseconds; };
      await expect(applyIntegrationCoordinated(lockedInput(), { lockSeams: seams })).rejects.toBeInstanceOf(
        code === "EEXIST" ? IntegrationWriterLockBusyError : IntegrationWriterLockIOError,
      );
      expect(existsSync(`${settingsPath()}.lock`)).toBe(false);
      expect(readStore()).toBe(TEMPLATE);
      expect(store.readRecords().dsh).toBeUndefined();
      if (code === "EEXIST") expect(readFileSync(profileLock, "utf8")).toBe("another writer\n");
    });
  }

  test("restore refuses a removed profile directory in preview and mutation", async () => {
    installDesktop(TEMPLATE);
    const options = { lockSeams: realLocks() };
    expect((await applyIntegrationCoordinated(lockedInput(), options)).ok).toBe(true);
    const disabled = await disableIntegrationCoordinated(lockedInput(), options);
    if (!disabled.ok || !disabled.opId) throw new Error("missing disable operation");
    const profileDir = dirname(storePath());
    removeTreeWithRetry(profileDir);
    expect(existsSync(spec().detectDir(TEST_ENV, home))).toBe(true);
    const operations = store.listOperations("dsh").length;
    const request = { operation: "restore", opId: disabled.opId, confirmDrift: true } as const;
    expect(previewIntegration(input(), request)).toMatchObject({
      canApply: false, refusalReason: "unsafe", state: "unsafe",
    });
    expect(existsSync(profileDir)).toBe(false);
    for (const revalidate of [undefined, async () => null]) {
      const restored = await restoreIntegrationCoordinated({ ...input(), ...request }, { ...options, revalidate });
      expect(restored).toMatchObject({ ok: false, reason: "unsafe", state: "unsafe" });
      if (!restored.ok) expect(restored.message).toContain("store directory is missing; restore will not create it");
      expect(existsSync(profileDir)).toBe(false);
      expect(existsSync(`${settingsPath()}.lock`)).toBe(false);
      expect(store.listOperations("dsh")).toHaveLength(operations);
      expect(store.readRecords().dsh).toBeUndefined();
    }
  });

  test("disable and restore both hold the profile lock through their writes", async () => {
    installDesktop(TEMPLATE);
    const options = { lockSeams: realLocks() };
    expect((await applyIntegrationCoordinated(lockedInput(), options)).ok).toBe(true);
    const managed = readStore();
    const disabled = await disableIntegrationCoordinated(lockedInput(), options);
    expect(disabled).toMatchObject({ ok: true, changed: true });
    if (!disabled.ok || !disabled.opId) throw new Error("missing disable operation");
    expect(readStore()).toBe(TEMPLATE);
    expect((await restoreIntegrationCoordinated({ ...lockedInput(), opId: disabled.opId }, options)).ok).toBe(true);
    expect(readStore()).toBe(managed);
    expect(existsSync(`${settingsPath()}.lock`)).toBe(false);
    expect(existsSync(join(dirname(storePath()), "package.json.lock"))).toBe(false);
  });

  test("overwriting a row whose only provider is opencodex disables cleanly", () => {
    const path = storePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, [
      "# Your patch layer for this dsh profile, applied after every bundle layer.",
      "- id: llm-pi-ai",
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      "  config:",
      "    providers:",
      "      opencodex:",
      "        displayName: OpenCodex",
      "        api: openai-completions",
      "        baseURL: http://127.0.0.1:9999/v1",
      "",
    ].join("\n"));

    expect(applyIntegration(input()).ok).toBe(false);
    expect(overwriteIntegration(input()).ok).toBe(true);
    expect(disableIntegration(input()).ok).toBe(true);

    expect(Bun.YAML.parse(readStore())).toEqual([{
      id: "llm-pi-ai",
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: {} },
    }]);
  });

  test("disabling and re-enabling preserves header and indented comments on an emptied providers block", () => {
    const path = storePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, [
      "# Your patch layer for this dsh profile, applied after every bundle layer.",
      "- id: llm-pi-ai",
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      "  config:",
      "    providers: # keep",
      "      # my other provider, off for now",
      "      opencodex:",
      "        displayName: OpenCodex",
      "        api: openai-completions",
      "        baseURL: http://127.0.0.1:9999/v1",
      "",
    ].join("\n"));

    expect(overwriteIntegration(input()).ok).toBe(true);
    expect(disableIntegration(input()).ok).toBe(true);
    const disabled = readStore();
    expect(disabled).toContain("    providers: {} # keep\n");
    expect(disabled).toContain("      # my other provider, off for now\n");

    expect(applyIntegration(input()).ok).toBe(true);
    const reenabled = readStore();
    expect(reenabled).toContain("    providers: # keep\n");
    expect(reenabled).toContain("      # my other provider, off for now\n");
    const parsed = Bun.YAML.parse(reenabled) as Array<{ config?: { providers?: Record<string, unknown> } }>;
    expect(parsed[0]?.config?.providers?.opencodex).toBeDefined();
  });
});

describe("DSH TUI profile patch", () => {
  const tuiInput = (overrides: Partial<IntegrationWriteInput> = {}) => input({ clientId: "dsh-tui", ...overrides });

  test("dsh-tui writes the TUI profile patch and leaves the Desktop profile alone", async () => {
    const desktopPath = installDesktop(TEMPLATE);
    const path = tuiStorePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, TEMPLATE);

    expect(applyIntegration(tuiInput()).ok).toBe(true);

    expect(readFileSync(desktopPath, "utf8")).toBe(TEMPLATE);
    const text = readFileSync(path, "utf8");
    expect(text.startsWith(TEMPLATE.slice(0, TEMPLATE.indexOf("[]")))).toBe(true);
    expect(text).toContain("- id: llm-pi-ai\n  config:\n    providers:\n      opencodex:\n");
    const parsed = Bun.YAML.parse(text);
    expect(readPath(parsed, [...DSH_PROFILE_PROVIDER_PATH, "api"])).toBe("openai-responses");
    expect(store.readRecords()["dsh-tui"]?.configPath).toBe(path);
    expect(readIntegrationState(tuiInput())).toMatchObject({ state: "current", configPath: path });
    expect(store.readRecords().dsh).toBeUndefined();
    expect(existsSync(settingsPath())).toBe(false);
    for (const [removed, survivor, missing] of [[input(), tuiInput(), desktopPath], [tuiInput(), input(), path]] as const) {
      expect(applyIntegration(removed).ok).toBe(true);
      const original = readFileSync(missing);
      await rm(dirname(missing), { recursive: true });
      expect(refreshIntegration({ ...survivor, models: MORE_MODELS })).toMatchObject({ ok: true, changed: true });
      expect(disableIntegration(survivor)).toMatchObject({ ok: true, changed: true });
      expect(store.readRecords()[removed.clientId]?.configPath).toBe(missing);
      mkdirSync(dirname(missing), { recursive: true });
      writeFileSync(missing, original);
    }
  });

  test("catalog refresh and undo preserve the Desktop patch and its history", async () => {
    installDesktop(TEMPLATE);
    expect(applyIntegration(input()).ok).toBe(true);
    const desktop = readStore();
    const desktopRecord = store.readRecords().dsh;
    const path = tuiStorePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, LIVED_IN);
    const locks: string[] = [];
    expect(await applyIntegrationCoordinated(tuiInput(), { lockSeams: realLocks(file => locks.push(file)) }))
      .toMatchObject({ ok: true, changed: true });
    expect(locks).toEqual([`${settingsPath()}.lock`, join(dirname(path), "package.json.lock")]);

    const outcomes = await refreshOwnedCatalogIntegrations(tuiInput({ models: MORE_MODELS }), ["dsh-tui"]);
    expect(outcomes).toEqual([{ client: "dsh-tui", ok: true, changed: true }]);
    const managed = readFileSync(path, "utf8");
    const models = readPath(Bun.YAML.parse(managed), [...DSH_PROFILE_PROVIDER_PATH, "models"]) as { id: string }[];
    expect(models.map(model => model.id)).toEqual(MORE_MODELS.map(model => model.namespaced));
    const disabled = await disableIntegrationCoordinated(tuiInput());
    if (!disabled.ok || !disabled.opId) throw new Error("missing disable operation");
    expect(readFileSync(path, "utf8")).toBe(LIVED_IN);

    const request = { operation: "restore", opId: disabled.opId } as const;
    expect(previewIntegration(tuiInput(), request).canApply).toBe(true);
    expect(await restoreIntegrationCoordinated({ ...tuiInput(), ...request })).toMatchObject({ ok: true, changed: true });
    expect(readFileSync(path, "utf8")).toBe(managed);
    expect(readIntegrationState(tuiInput({ models: MORE_MODELS })).state).toBe("current");
    const snapshot = store.readSnapshot(store.findOperation(disabled.opId)!);
    if (snapshot.kind !== "stored") throw new Error("missing backup");
    await rm(snapshot.path);
    expect(previewIntegration(tuiInput(), request).refusalReason).toBe("snapshot_expired");
    expect(restoreIntegration({ ...tuiInput(), ...request })).toMatchObject({ ok: false, reason: "snapshot_expired" });
    expect(readFileSync(path, "utf8")).toBe(managed);
    expect(readStore()).toBe(desktop);
    expect(store.readRecords().dsh).toEqual(desktopRecord);
    expect(store.listOperations("dsh")).toHaveLength(1);
  });

  test("a missing TUI patch refuses either manifest or a Desktop patch and permits legacy writes without profiles", async () => {
    for (const patch of [storePath(), tuiStorePath()]) {
      mkdirSync(dirname(patch), { recursive: true });
      const manifest = join(dirname(patch), "package.json");
      writeFileSync(manifest, "{}\n");
      expect(previewIntegration(tuiInput(), { operation: "apply" })).toMatchObject({
        canApply: false, refusalReason: "superseded_store", supersededReason: "missing-store", missingStoreDocument: "[]",
      });
      expect(applyIntegration(tuiInput())).toMatchObject({ ok: false, reason: "superseded_store" });
      expect(existsSync(settingsPath())).toBe(false);
      expect(existsSync(tuiStorePath())).toBe(false);
      await rm(manifest);
    }
    const original = "llm-pi-ai:\n  providers: {}\nui-theme:\n  preference: system\n";
    writeFileSync(settingsPath(), original);
    installDesktop(TEMPLATE);
    expect(previewIntegration(tuiInput(), { operation: "apply" })).toMatchObject({
      canApply: false, refusalReason: "superseded_store", supersededReason: "missing-store", missingStoreDocument: "[]",
    });
    expect(applyIntegration(tuiInput())).toMatchObject({ ok: false, reason: "superseded_store" });
    expect(readFileSync(settingsPath(), "utf8")).toBe(original);
    expect(readStore()).toBe(TEMPLATE);
    expect(store.readRecords()["dsh-tui"]).toBeUndefined();
    await rm(storePath());
    const io = defaultIntegrationIO(store);
    const failed = tuiInput({ io: { ...io, statKind: path => path === storePath() ? "failed" : io.statKind(path) } });
    expect(applyIntegration(failed)).toMatchObject({ ok: false, reason: "superseded_store" });
    mkdirSync(storePath());
    expect(applyIntegration(tuiInput())).toMatchObject({ ok: false, reason: "superseded_store" });
    await rm(storePath(), { recursive: true });
    if (process.platform !== "win32") {
      symlinkSync("missing-patch", storePath());
      expect(applyIntegration(tuiInput())).toMatchObject({ ok: false, reason: "superseded_store" });
      await rm(storePath());
    }
    expect(readFileSync(settingsPath(), "utf8")).toBe(original);
    expect(store.readRecords()["dsh-tui"]).toBeUndefined();
    expect(applyIntegration(tuiInput())).toMatchObject({ ok: true, changed: true });
    expect(store.readRecords()["dsh-tui"]?.configPath).toBe(settingsPath());
    expect(disableIntegration(tuiInput())).toMatchObject({ ok: true, changed: true });
    expect(readFileSync(settingsPath(), "utf8")).toBe(original);
    writeFileSync(settingsPath(), original.replace("providers: {}", "providers:\n    opencodex:\n      api: openai-completions"));
    expect(overwriteIntegration(tuiInput())).toMatchObject({ ok: true, changed: true });
    installDesktop(TEMPLATE);
    writeFileSync(tuiStorePath(), TEMPLATE);
    expect(applyIntegration(tuiInput())).toMatchObject({ ok: false, reason: "superseded_store" });
    expect(disableIntegration(tuiInput())).toMatchObject({ ok: true, changed: true });
    expect(readFileSync(settingsPath(), "utf8")).toBe(original);
    expect(applyIntegration(tuiInput())).toMatchObject({ ok: true, changed: true });
    expect(store.readRecordsStrict()["dsh-tui"]?.configPath).toBe(tuiStorePath());
    expect(readStore()).toBe(TEMPLATE);
  });

  test("legacy overwrite binds peer ownership even when adopting identical bytes", () => {
    expect(applyIntegration(input()).ok).toBe(true);
    const managed = readFileSync(settingsPath(), "utf8");
    expect(disableIntegration(input()).ok).toBe(true);
    writeFileSync(settingsPath(), managed);
    const before = previewIntegration(tuiInput(), { operation: "overwrite" });
    expect(before.canApply).toBe(true);
    expect(overwriteIntegration(input())).toMatchObject({ ok: true });
    expect(readFileSync(settingsPath(), "utf8")).toBe(managed);
    const linked = join(home, "linked-home");
    symlinkSync(dirname(settingsPath()), linked, "junction");
    const alias = tuiInput({ env: { DSH_HOME: linked } });
    expect(overwriteIntegration(alias)).toMatchObject({ ok: false, reason: "conflict" });
    const after = previewIntegration(tuiInput(), { operation: "overwrite" });
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after).toMatchObject({ canApply: false, refusalReason: "conflict" });
    expect(readIntegrationState(tuiInput())).toMatchObject({ state: "conflict", reason: "unowned-key", sharedOwner: "dsh" });
    for (const mutate of [overwriteIntegration, disableIntegration]) {
      expect(mutate(tuiInput())).toMatchObject({ ok: false, reason: "conflict", message: expect.stringContaining("owned by the dsh integration") });
    }
    expect(readFileSync(settingsPath(), "utf8")).toBe(managed);
    expect(disableIntegration(input())).toMatchObject({ ok: true, changed: true });
    expect(Bun.YAML.parse(readFileSync(settingsPath(), "utf8"))).toEqual({ "llm-pi-ai": { providers: {} } });
  });

  test("a manually removed legacy block must release its record before the peer can claim or undo", () => {
    for (const [first, next] of [[input(), tuiInput()], [tuiInput(), input()]] as const) {
      writeFileSync(settingsPath(), "ui-theme: {}\n");
      const initial = applyIntegration(first);
      if (!initial.ok || !initial.opId) throw new Error("missing legacy operation");
      writeFileSync(settingsPath(), "ui-theme: {}\n");
      expect(previewIntegration(next, { operation: "apply" })).toMatchObject({ canApply: false, refusalReason: "conflict" });
      expect(applyIntegration(next)).toMatchObject({ ok: false, reason: "conflict" });
      const failed = disableIntegration({ ...first, io: { ...store.io(), appendJournal() { throw new Error("disk full"); } } });
      expect(failed).toMatchObject({ ok: false, reason: "write_failed" });
      expect(store.readRecordsStrict()[first.clientId]?.opId).toBe(initial.opId);
      expect(overwriteIntegration(next)).toMatchObject({ ok: false, reason: "conflict" });
      expect(disableIntegration(first)).toMatchObject({ ok: true, changed: true });
      expect(applyIntegration(next)).toMatchObject({ ok: true, changed: true });
      expect(store.readRecords()[first.clientId]).toBeUndefined();
      expect(store.readSnapshot(store.findOperation(initial.opId)!)).toMatchObject({ kind: "stored", text: "ui-theme: {}\n" });
      const request = { operation: "restore", opId: initial.opId, confirmDrift: true } as const;
      expect(previewIntegration(first, request)).toMatchObject({ canApply: false, refusalReason: "conflict" });
      expect(restoreIntegration({ ...first, ...request })).toMatchObject({ ok: false, reason: "conflict" });
      expect(refreshIntegration({ ...next, models: MORE_MODELS })).toMatchObject({ ok: true, changed: true });
      expect(disableIntegration(next)).toMatchObject({ ok: true, changed: true });
      expect(readFileSync(settingsPath(), "utf8")).toBe("ui-theme: {}\n");
    }
  });

  test("a missing home link does not free the shared file or allow a profile to orphan it", async () => {
    const link = join(home, "tui-home");
    symlinkSync(dirname(settingsPath()), link, "junction");
    const owner = tuiInput({ env: { DSH_HOME: link } });
    expect(await applyIntegrationCoordinated(owner)).toMatchObject({ ok: true, changed: true });
    const original = readFileSync(settingsPath(), "utf8");
    const records = store.readRecordsStrict();
    await rm(link, { recursive: true });
    writeFileSync(settingsPath(), "ui-theme: {}\n");
    expect(previewIntegration(input(), { operation: "apply" }).canApply).toBe(false);
    expect(await applyIntegrationCoordinated(input())).toMatchObject({ ok: false, reason: "conflict" });
    expect(readFileSync(settingsPath(), "utf8")).toBe("ui-theme: {}\n");
    symlinkSync(dirname(settingsPath()), link, "junction");
    writeFileSync(settingsPath(), original);
    mkdirSync(dirname(tuiStorePath()), { recursive: true });
    writeFileSync(tuiStorePath(), TEMPLATE);
    expect(previewIntegration(tuiInput(), { operation: "apply" }).canApply).toBe(false);
    expect((await applyIntegrationCoordinated(tuiInput())).ok).toBe(false);
    expect((await disableIntegrationCoordinated(tuiInput())).ok).toBe(false);
    expect(store.readRecordsStrict()).toEqual(records);
    expect(readFileSync(settingsPath(), "utf8")).toBe(original);
    expect(readFileSync(tuiStorePath(), "utf8")).toBe(TEMPLATE);
    expect(await disableIntegrationCoordinated(owner)).toMatchObject({ ok: true, changed: true });
    expect(await applyIntegrationCoordinated(tuiInput())).toMatchObject({ ok: true, changed: true });
  });

  test("an interrupted legacy write reserves the file until its owner settles it", async () => {
    const io = store.io();
    const linked = join(home, "alternate-home");
    symlinkSync(dirname(settingsPath()), linked, "junction");
    const env = { DSH_HOME: linked };
    const interrupted = applyIntegration(input({ env, io: {
      ...io,
      writeText(path, text, expected) {
        io.writeText(path, text, expected);
        throw new Error("interrupted after write");
      },
    } }));
    expect(interrupted).toMatchObject({ ok: false, residual: true });
    expect(store.readRecordsStrict()).toEqual({});
    const managed = readFileSync(settingsPath(), "utf8");
    expect(overwriteIntegration(tuiInput())).toMatchObject({ ok: false, reason: "conflict" });
    expect((await overwriteIntegrationCoordinated(input())).ok).toBe(false);
    expect(store.readRecordsStrict()).toEqual({});
    await rm(linked, { recursive: true });
    expect(overwriteIntegration(tuiInput())).toMatchObject({ ok: false, reason: "conflict" });
    symlinkSync(dirname(settingsPath()), linked, "junction");
    const pending = store.listPendingOperations()[0]!.path;
    const original = readFileSync(pending, "utf8");
    writeFileSync(pending, JSON.stringify({ ...JSON.parse(original), version: 999 }));
    expect(store.listPendingOperations()[0]?.content.kind).toBe("newer");
    expect(previewIntegration(tuiInput(), { operation: "overwrite" })).toMatchObject({ canApply: false, refusalReason: "conflict" });
    expect(overwriteIntegration(tuiInput())).toMatchObject({ ok: false, reason: "conflict" });
    writeFileSync(pending, original);
    expect(readFileSync(settingsPath(), "utf8")).toBe(managed);
    expect(await disableIntegrationCoordinated(input({ env }))).toMatchObject({ ok: true, changed: true });
    expect(store.listPendingOperations()).toEqual([]);
    expect(applyIntegration(tuiInput())).toMatchObject({ ok: true, changed: true });
    expect(Object.keys(store.readRecordsStrict())).toEqual(["dsh-tui"]);
  });

  test("restoring a legacy operation after the TUI profile owns the integration is refused", () => {
    const legacy = applyIntegration(tuiInput());
    if (!legacy.ok || !legacy.opId) throw new Error("missing legacy apply operation");
    expect(disableIntegration(tuiInput()).ok).toBe(true);
    const path = tuiStorePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, TEMPLATE);
    expect(applyIntegration(tuiInput()).ok).toBe(true);
    const request = { operation: "restore", opId: legacy.opId, confirmDrift: true } as const;
    expect(previewIntegration(tuiInput(), request)).toMatchObject({ canApply: false, refusalReason: "conflict" });
    expect(restoreIntegration({ ...tuiInput(), ...request })).toMatchObject({ ok: false, reason: "conflict" });
    expect(store.readRecords()["dsh-tui"]?.configPath).toBe(path);
  });
});
