/** Gemini CLI as a client: two files, three values, and everything the person has in them. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupOwnedIntegrationsBeforeUninstall } from "../../src/cli/uninstall-integrations";
import { buildClientConfigText, EXPORT_CLIENTS } from "../../src/clients/config-export";
import { geminiCliSystemSettingsPaths } from "../../src/clients/config-export/gemini-cli";
import type { IntegrationIO } from "../../src/integrations/config-io";
import { parseDotenv, patchDotenvSource } from "../../src/integrations/dotenv-source";
import { previewIntegration } from "../../src/integrations/mutation-plan";
import { INTEGRATION_CLIENTS } from "../../src/integrations/registry";
import { readIntegrationState } from "../../src/integrations/state";
import { createIntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegrationCoordinated, disableIntegrationCoordinated, overwriteIntegrationCoordinated, restoreIntegrationCoordinated,
} from "../../src/integrations/writer";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
let geminiDir: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-gemini-cli-"));
  geminiDir = join(home, ".gemini");
  mkdirSync(join(geminiDir, "tmp"), { recursive: true });
});
afterEach(() => { removeTreeWithRetry(home); });

const config = {
  port: 10100, hostname: "127.0.0.1", defaultProvider: "mock",
  providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1" } },
} as OcxConfig;

/** The organisation's files are looked up in the test's own directory, never on this machine. */
const environment = () => ({ GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(home, "system", "settings.json") });
const input = (more: { port?: number; env?: NodeJS.ProcessEnv; io?: IntegrationIO } = {}) => ({
  clientId: "gemini-cli" as const, models: [], config, port: 10100, env: environment(), home,
  store: createIntegrationStateStore(join(home, "store", "integrations")), ...more,
});
const write = (name: ".env" | "settings.json", text: string) => writeFileSync(join(geminiDir, name), text);
const read = (name: ".env" | "settings.json") => existsSync(join(geminiDir, name)) ? readFileSync(join(geminiDir, name), "utf8") : null;
const both = () => ({ env: read(".env"), settings: read("settings.json") });
const status = () => readIntegrationState(input());
const LINES = "GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:10100\nGEMINI_API_KEY=opencodex-loopback\n";
const API_KEY_MODE = '{\n  "security": {\n    "auth": {\n      "selectedType": "gemini-api-key"\n    }\n  }\n}\n';

async function connect(): Promise<string> {
  const applied = await applyIntegrationCoordinated(input());
  if (!applied.ok) throw new Error(applied.message);
  return applied.opId!;
}

describe("gemini-cli", () => {
  test("connects over two files and gives both back byte for byte", async () => {
    const clientId = "gemini-cli";
    expect(readIntegrationState({ ...input(), clientId })).toMatchObject({ state: "absent", unifiedState: "off", installed: true });
    // No line break at the end, which our lines need and disconnect takes away again.
    write(".env", "# mine\nGOOGLE_CLOUD_PROJECT=p");
    write("settings.json", '// mine\n{\n  "ui": { "theme": "GitHub" }\n}\n');
    const before = both();
    await connect();
    expect(both()).toEqual({
      env: `# mine\nGOOGLE_CLOUD_PROJECT=p\n${LINES}`,
      settings: `// mine\n{\n  "ui": { "theme": "GitHub" },\n  ${API_KEY_MODE.trim().split("\n").slice(1, -1).join("\n").trim()}\n}\n`,
    });
    expect(status()).toMatchObject({ unifiedState: "on", configPath: join(geminiDir, ".env") });
    expect(await disableIntegrationCoordinated(input())).toMatchObject({ ok: true, state: "absent" });
    expect(both()).toEqual(before);
  });

  test("files we created are gone after disconnect, and undo brings them back", async () => {
    const opId = await connect();
    expect(both()).toEqual({ env: LINES, settings: API_KEY_MODE });
    const disabled = await disableIntegrationCoordinated(input());
    // An empty ~/.gemini/.env would keep Gemini CLI from reading ~/.env.
    expect(both()).toEqual({ env: null, settings: null });
    expect((await restoreIntegrationCoordinated({ ...input(), opId: disabled.ok ? disabled.opId! : "" })).ok).toBe(true);
    expect(both()).toEqual({ env: LINES, settings: API_KEY_MODE });
    expect(status().unifiedState).toBe("on");
    expect((await restoreIntegrationCoordinated({ ...input(), opId, confirmDrift: true })).ok).toBe(true);
    expect(both()).toEqual({ env: null, settings: null });
  });

  test("a file we created stays when the person wrote a comment in it", async () => {
    await connect();
    write(".env", `# note to myself\n${LINES}`);
    write("settings.json", API_KEY_MODE.replace("{\n", "{\n  // note\n"));
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    expect(both()).toEqual({ env: "# note to myself\n", settings: "{\n  // note\n}\n" });
  });

  test("a key and a sign-in mode of the person's own are used and never taken", async () => {
    write(".env", "GEMINI_API_KEY=their-key\n");
    write("settings.json", '{"security":{"auth":{"selectedType":"gemini-api-key"}}}');
    const before = both();
    await connect();
    expect(both()).toEqual({ ...before, env: "GEMINI_API_KEY=their-key\nGOOGLE_GEMINI_BASE_URL=http://127.0.0.1:10100\n" });
    expect(status().unifiedState).toBe("on");
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    expect(both()).toEqual(before);
  });

  test("another sign-in mode is a conflict, and only an explicit overwrite replaces it", async () => {
    write("settings.json", '{"security":{"auth":{"selectedType":"oauth-personal"}}}');
    const before = both();
    const refused = await applyIntegrationCoordinated(input());
    expect(refused).toMatchObject({ ok: false, reason: "conflict" });
    expect(refused.message).toContain("another sign-in mode");
    expect(both()).toEqual(before);
    expect(status()).toMatchObject({ unifiedState: "conflict", reason: "unowned-key" });
    const overwritten = await overwriteIntegrationCoordinated(input());
    expect(overwritten.ok).toBe(true);
    expect(both()).toEqual({ env: LINES, settings: '{"security":{"auth":{"selectedType":"gemini-api-key"}}}' });
    expect((await restoreIntegrationCoordinated({ ...input(), opId: overwritten.ok ? overwritten.opId! : "" })).ok).toBe(true);
    expect(both()).toEqual(before);
  });

  test("reads JSON with comments, and refuses settings that are not JSON", async () => {
    write("settings.json", "{ broken");
    expect(status()).toMatchObject({ state: "unsafe", unifiedState: "unavailable" });
    expect(await applyIntegrationCoordinated(input())).toMatchObject({ ok: false, reason: "unsafe" });
    expect(both()).toEqual({ env: null, settings: "{ broken" });
  });

  test.each([".env", "settings.json"] as const)("leaves a %s in another encoding alone and names it", async name => {
    await connect();
    // "원본" as a Korean Windows editor saves it. Decoded as UTF-8, it could not be written back.
    const comment = Buffer.concat([Buffer.from(name === ".env" ? "# " : "// "), Buffer.from([0xbf, 0xf8, 0xba, 0xbb]), Buffer.from("\n")]);
    const bytes = Buffer.concat([comment, readFileSync(join(geminiDir, name))]);
    writeFileSync(join(geminiDir, name), bytes);
    const message = expect.stringContaining(`${join(geminiDir, name)} is not UTF-8 text`);
    expect(status()).toMatchObject({ state: "unsafe", unifiedState: "unavailable" });
    for (const change of [applyIntegrationCoordinated, overwriteIntegrationCoordinated, disableIntegrationCoordinated]) {
      expect(await change({ ...input(), port: 10200 })).toMatchObject({ ok: false, reason: "unsafe", message });
    }
    expect(readFileSync(join(geminiDir, name)).equals(bytes)).toBe(true);
  });

  test("needs loopback and never writes a real key", async () => {
    const remote = { ...config, hostname: "0.0.0.0", apiKeys: [{ id: "k", key: "sk-real", name: "n" }] } as unknown as OcxConfig;
    expect(await applyIntegrationCoordinated({ ...input(), config: remote })).toMatchObject({ ok: false, reason: "non_loopback" });
    expect(both()).toEqual({ env: null, settings: null });
    expect(() => buildClientConfigText("gemini-cli", { baseUrl: "http://10.0.0.2:10100/v1", models: [] })).toThrow("loopback");
  });

  test("follows GEMINI_CLI_HOME and refuses a relative one", () => {
    const spec = INTEGRATION_CLIENTS["gemini-cli"];
    expect(spec.configPath({}, "/home/me")).toBe(join("/home/me", ".gemini", ".env"));
    expect(spec.detectDir({}, "/home/me")).toBe(join("/home/me", ".gemini", "tmp"));
    expect(spec.configPath({ GEMINI_CLI_HOME: "~/elsewhere" }, "/home/me")).toBe(join("/home/me", "elsewhere", ".gemini", ".env"));
    expect(() => spec.configPath({ GEMINI_CLI_HOME: "elsewhere" }, "/home/me")).toThrow("absolute");
  });

  test("exports the two lines for .env", () => {
    const built = buildClientConfigText("gemini-cli", { baseUrl: "http://127.0.0.1:10100/v1", models: [] });
    expect(built).toMatchObject({ text: LINES, format: "dotenv", mediaType: "text/plain" });
    expect(EXPORT_CLIENTS["gemini-cli"].exportHint).toContain("security.auth.selectedType");
  });
});

describe("gemini-cli settings the person changes while connected", () => {
  const googleSignIn = () => write("settings.json", API_KEY_MODE.replace("gemini-api-key", "oauth-personal"));

  test("disconnect leaves a changed value and takes the others out", async () => {
    await connect();
    googleSignIn();
    const settings = read("settings.json");
    expect(status()).toMatchObject({ unifiedState: "conflict", canDisconnect: true });
    // Only an explicit overwrite may replace the person's choice.
    expect(await applyIntegrationCoordinated(input())).toMatchObject({ ok: false, reason: "conflict" });
    const plan = previewIntegration(input(), { operation: "disable" });
    expect(plan).toMatchObject({ canApply: true, willChange: true });
    expect(plan.changes.filter(({ kind }) => kind === "remove").map(({ path }) => path)).toEqual(["env.GEMINI_API_KEY", "env.GOOGLE_GEMINI_BASE_URL"]);
    const disabled = await disableIntegrationCoordinated(input());
    expect(disabled.ok).toBe(true);
    expect(both()).toEqual({ env: null, settings });
    expect(status().canDisconnect).toBeUndefined();

    // After an undo the sign-in mode is still theirs, whatever they choose next.
    expect((await restoreIntegrationCoordinated({ ...input(), opId: disabled.ok ? disabled.opId! : "" })).ok).toBe(true);
    write("settings.json", API_KEY_MODE);
    expect(status().unifiedState).toBe("on");
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    expect(both()).toEqual({ env: null, settings: API_KEY_MODE });
  });

  test("an overwrite leaves a key the person entered, and so does the disconnect after it", async () => {
    await connect();
    googleSignIn();
    write(".env", "GOOGLE_GEMINI_BASE_URL=https://mine\nGEMINI_API_KEY=their-key\n");
    expect(previewIntegration(input(), { operation: "overwrite" }).changes.filter(({ kind }) => kind === "replace").map(({ path }) => path))
      .toEqual(["env.GOOGLE_GEMINI_BASE_URL", "settings.security.auth.selectedType"]);
    expect(await overwriteIntegrationCoordinated(input())).toMatchObject({ ok: true });
    expect(both()).toEqual({ env: "GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:10100\nGEMINI_API_KEY=their-key\n", settings: API_KEY_MODE });
    expect(status().unifiedState).toBe("on");
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    expect(read(".env")).toBe("GEMINI_API_KEY=their-key\n");
  });

  test("an overwrite takes back its own key, and the disconnect after it leaves no empty file", async () => {
    await connect();
    write(".env", LINES.replace("http://127.0.0.1:10100", "https://mine"));
    expect(await overwriteIntegrationCoordinated(input())).toMatchObject({ ok: true });
    expect(both()).toEqual({ env: LINES, settings: API_KEY_MODE });
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    expect(both()).toEqual({ env: null, settings: null });
  });

  test.each(['"[v2:bad"', "null", "1"])("a damaged path in the ownership record is reported, not thrown: %s", async damaged => {
    await connect();
    const file = join(home, "store", "integrations", "records.json"), before = both();
    writeFileSync(file, readFileSync(file, "utf8").replace('"GEMINI_API_KEY"', damaged));
    expect(status()).toMatchObject({ state: "unsafe", reason: "unparseable" });
    for (const change of [applyIntegrationCoordinated, overwriteIntegrationCoordinated, disableIntegrationCoordinated]) {
      expect(await change(input())).toMatchObject({ ok: false });
    }
    expect(both()).toEqual(before);
  });

  test("a value the person deleted does not block disconnect", async () => {
    await connect();
    write(".env", LINES.split("\n")[0]! + "\n");
    expect(status().unifiedState).toBe("conflict");
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    expect(both()).toEqual({ env: null, settings: null });
  });

  test("with every value changed, disconnect gives up the ownership and writes neither file", async () => {
    await connect();
    googleSignIn();
    write(".env", "GOOGLE_GEMINI_BASE_URL=https://mine\nGEMINI_API_KEY=mine\n");
    const before = both();
    const store = input().store;
    const writes: string[] = [];
    const io = { ...store.io(), writeText: (path: string) => { writes.push(path); }, removeFile: (path: string) => { writes.push(path); } };
    expect(previewIntegration(input(), { operation: "disable" })).toMatchObject({ canApply: true, willChange: true, changes: [
      { kind: "snapshot" }, { kind: "ownership" }, { kind: "journal" },
    ] });
    const disabled = await disableIntegrationCoordinated(input({ io }));
    expect(disabled).toMatchObject({ ok: true, changed: true });
    expect({ writes, files: both(), record: store.readRecordsStrict()["gemini-cli"] }).toEqual({ writes: [], files: before, record: undefined });
    expect(store.listOperations("gemini-cli").map(({ kind, priorRecord }) => ({ kind, priorRecord }))[0]).toEqual({ kind: "disable", priorRecord: null });
  });
});

describe("gemini-cli settings the person deletes while connected", () => {
  test("with none of the three left, disconnect gives up the ownership and an uninstall can finish", async () => {
    write(".env", "MINE=1\n");
    write("settings.json", '{"mine":1}');
    const before = both();
    await connect();
    write(".env", before.env!);
    write("settings.json", before.settings!);
    expect(status()).toMatchObject({ state: "absent", unifiedState: "off" });
    expect(previewIntegration(input(), { operation: "disable" })).toMatchObject({ canApply: true, willChange: true });
    expect(await cleanupOwnedIntegrationsBeforeUninstall({
      createStore: () => input().store, loadConfig: () => config, loadModels: async () => [], disable: disableIntegrationCoordinated,
      env: environment(), home,
    })).toEqual({ attempted: 1, changed: 1 });
    expect({ files: both(), records: input().store.readRecordsStrict() }).toEqual({ files: before, records: {} });
  });
});

describe("gemini-cli files beside the two", () => {
  const system = (name: string, document: unknown) => {
    mkdirSync(join(home, "system"), { recursive: true });
    writeFileSync(join(home, "system", name), typeof document === "string" ? document : JSON.stringify(document));
  };

  test.each([
    ["an enforced mode in the system file", "settings.json", { security: { auth: { enforcedType: "oauth-personal" } } }],
    ["a selected mode in the system file", "settings.json", { security: { auth: { selectedType: "vertex-ai" } } }],
    ["an enforced mode in the system defaults", "system-defaults.json", { security: { auth: { enforcedType: "oauth-personal" } } }],
    ["a system file that is not JSON", "settings.json", "{ broken"],
  ])("%s refuses the connection, and disconnect still works", async (_name, file, document) => {
    await connect();
    system(file, document);
    const moved = input({ port: 10999 });
    expect(previewIntegration(moved, { operation: "apply" })).toMatchObject({ canApply: false, refusalReason: "unsafe" });
    expect(await applyIntegrationCoordinated(moved)).toMatchObject({ ok: false, reason: "unsafe" });
    expect(both()).toEqual({ env: LINES, settings: API_KEY_MODE });
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
  });

  test("a mode the user enforces does not hide another one the system file selects", async () => {
    const enforced = '{"security":{"auth":{"enforcedType":"gemini-api-key"}}}';
    write("settings.json", enforced);
    system("settings.json", { security: { auth: { selectedType: "oauth-personal" } } });
    const refused = await applyIntegrationCoordinated(input());
    expect(refused).toMatchObject({ ok: false, reason: "unsafe" });
    expect(refused.message).toContain("oauth-personal");
    expect(both()).toEqual({ env: null, settings: enforced });
    system("settings.json", { security: { auth: { selectedType: "gemini-api-key" } } });
    expect((await applyIntegrationCoordinated(input())).ok).toBe(true);
  });

  test("a selected mode in the system defaults is below the person's and does not count", async () => {
    system("system-defaults.json", { security: { auth: { selectedType: "vertex-ai" } } });
    expect((await applyIntegrationCoordinated(input())).ok).toBe(true);
  });

  test("names the system files as Gemini CLI finds them", () => {
    expect(geminiCliSystemSettingsPaths({}, "linux")[0]).toBe("/etc/gemini-cli/settings.json");
    expect(geminiCliSystemSettingsPaths({}, "darwin")[0]).toBe("/Library/Application Support/GeminiCli/settings.json");
    expect(geminiCliSystemSettingsPaths({}, "win32")[0]).toBe("C:\\ProgramData\\gemini-cli\\settings.json");
    expect(geminiCliSystemSettingsPaths({ GEMINI_CLI_SYSTEM_DEFAULTS_PATH: "/d.json" }, "linux")[1]).toBe("/d.json");
  });

  test("never hides variables in ~/.env", async () => {
    writeFileSync(join(home, ".env"), "GOOGLE_CLOUD_PROJECT=mine\n");
    const refused = await applyIntegrationCoordinated(input());
    expect(refused).toMatchObject({ ok: false, reason: "unsafe" });
    expect(refused.message).toContain(join(home, ".env"));
    expect(both()).toEqual({ env: null, settings: null });
    // The way out the message names.
    write(".env", "GOOGLE_CLOUD_PROJECT=mine\n");
    expect((await applyIntegrationCoordinated(input())).ok).toBe(true);
  });
});

describe("gemini-cli writes that fail between the two files", () => {
  /** Runs "act" when settings.json is about to be written, and fails that write. */
  const failing = (act: () => void) => {
    const base = input().store.io();
    return input({ io: { ...base, writeText: (path, text, expected) => {
      if (path.endsWith("settings.json")) { act(); throw new Error("disk full"); }
      base.writeText(path, text, expected);
    } } });
  };

  test("the first file is put back", async () => {
    write(".env", "MINE=1\n");
    const failed = await applyIntegrationCoordinated(failing(() => {}));
    expect(failed).toMatchObject({ ok: false, reason: "write_failed" });
    expect(failed.ok ? null : failed.residual).toBeUndefined();
    expect(both()).toEqual({ env: "MINE=1\n", settings: null });
    expect(status().unifiedState).toBe("off");
  });

  test("a file the change leaves alone still has to be the one it knows", async () => {
    await connect();
    const base = input().store.io();
    const settings = '{"security":{"auth":{"selectedType":"oauth-personal"}}}';
    // The refresh only moves the endpoint. The person signs in with Google meanwhile.
    const failed = await applyIntegrationCoordinated(input({ port: 10999, io: { ...base, writeText: (path, text, expected) => {
      base.writeText(path, text, expected);
      if (path.endsWith(".env") && text.includes("10999")) write("settings.json", settings);
    } } }));
    expect(failed).toMatchObject({ ok: false, reason: "write_failed" });
    // The endpoint is back. The next change finds that nothing of this one is left.
    expect(both()).toEqual({ env: LINES, settings });
    expect(status().unifiedState).toBe("recovering");
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    expect(both()).toEqual({ env: null, settings });
    expect(input().store.listOperations("gemini-cli").map(({ kind }) => kind)).toEqual(["disable", "apply"]);
  });

  test("an edit made in between is never lost, and the state says that something is left", async () => {
    write(".env", "MINE=1\n");
    const failed = await applyIntegrationCoordinated(failing(() => write(".env", `MINE=2\n${LINES}`)));
    expect(failed).toMatchObject({ ok: false, reason: "write_failed", residual: true });
    expect(read(".env")).toBe(`MINE=2\n${LINES}`);
    expect(status().unifiedState).toBe("recovering");
  });

  test("a save after the last comparison is not overwritten or removed", async () => {
    for (const operation of ["connect", "disconnect"] as const) {
      for (const name of [".env", "settings.json"] as const) {
        for (const file of [".env", "settings.json"]) rmSync(join(geminiDir, file), { force: true });
        // Without a file before, connecting creates it and disconnecting removes it.
        if (operation === "disconnect") await connect();
        const before = both();
        const mine = name === ".env" ? "MINE=1\n" : '{"mine":1}';
        const base = input().store.io();
        const save = (path: string) => { if (path.endsWith(name)) write(name, mine); };
        const racing = input({ io: {
          ...base,
          writeText: (path, text, expected) => { save(path); base.writeText(path, text, expected); },
          removeFile: (path, expected) => { save(path); base.removeFile(path, expected); },
        } });
        const failed = await (operation === "connect" ? applyIntegrationCoordinated : disableIntegrationCoordinated)(racing);
        expect({ operation, name, ok: failed.ok, message: failed.message }).toEqual({ operation, name, ok: false, message: expect.stringContaining("changed meanwhile") });
        expect({ operation, name, ...both() }).toEqual({ operation, name, ...before, [name === ".env" ? "env" : "settings"]: mine });
        expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
        expect({ operation, name, ...both() }).toEqual({ operation, name, env: null, settings: null, [name === ".env" ? "env" : "settings"]: mine });
      }
    }
  });
});

describe("gemini-cli and a byte order mark in front of our lines", () => {
  test("connects to empty settings behind one and gives them back", async () => {
    for (const settings of ["\uFEFF{  }\n", "\uFEFF{}", '\uFEFF{\r\n  "ui": {}\r\n}\r\n']) {
      write("settings.json", settings);
      await connect();
      expect(read("settings.json")!.lastIndexOf("\uFEFF")).toBe(0);
      expect(status().unifiedState).toBe("on");
      expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
      expect(read("settings.json")).toBe(settings);
    }
  });

  test("refresh and disconnect leave it", async () => {
    await connect();
    write(".env", `\uFEFF${LINES}# mine\r\n`);
    expect((await applyIntegrationCoordinated(input({ port: 10999 }))).ok).toBe(true);
    expect(read(".env")).toBe(`\uFEFF${LINES.replace("10100", "10999")}# mine\r\n`);
    expect((await disableIntegrationCoordinated(input({ port: 10999 }))).ok).toBe(true);
    expect(read(".env")).toBe("\uFEFF# mine\r\n");
  });
});

describe("dotenv source", () => {
  test("a long run of empty lines is read in one pass", () => {
    // Scanning the rest of the run again from every line would take minutes here.
    for (const space of ["\n", "\r\n", " \n", "\u2028"]) {
      expect(parseDotenv(space.repeat(400_000) + "# end\n")).toEqual({});
      expect(parseDotenv(space.repeat(1_000) + "A='1\n\n2'\n")).toEqual({ A: "1\n\n2" });
    }
  });

  test.each([
    ["A=1", { A: "1" }], ["export A = 'x y' # c", { A: "x y" }], ['A="l1\\nl2"', { A: "l1\nl2" }], ['A="l1\nl2"\nB=2', { A: "l1\nl2", B: "2" }],
    ["A: yaml", { A: "yaml" }], ["A=\nB=", { A: "", B: "" }], ["A=1\nA=2", { A: "2" }], ["not a variable\n#A=1", {}], ["export = 1", { export: "1" }],
    ["A=a#b", { A: "a" }], ["A=`q'\"`", { A: "q'\"" }],
  ])("reads %j as dotenv does", (text, variables) => {
    expect(parseDotenv(text)).toEqual(variables);
  });

  test("changes single lines and leaves the rest of the text", () => {
    const text = "# top\n\nexport U=old # mine\nA='1\n2'\n\nK=k\n";
    expect(patchDotenvSource(text, ["U", "K"], {})).toBe("# top\n\n# mine\nA='1\n2'\n\n");
    expect(patchDotenvSource(text, [], { U: "new", N: "n" })).toBe("# top\n\nU=new # mine\nA='1\n2'\n\nK=k\nN=n\n");
    expect(patchDotenvSource("U=1\nU=2\n", ["U"], {})).toBeNull();
    expect(patchDotenvSource("", [], { U: "needs quotes" })).toBeNull();
  });
});
