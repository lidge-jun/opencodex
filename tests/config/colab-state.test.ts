/** `colab.json`: which client files are accepted, what is kept, and when a change is refused. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withConfigMutationLockSync } from "../../src/config/mutation-lock";
import { getAccountSet, getCredential, removeAccount, saveCredential } from "../../src/oauth/store";
import { setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import {
  COLAB_CLIENT_FILE_MAX_BYTES, ColabSettingsError, importColabClient, parseColabClientFile, readColabClient, readColabState,
  readColabRenewalClient, removeColabClient, summarizeColabClient, updateColabSettings,
} from "../../src/colab/state";
import { clientFile, ColabFixture, FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, MARKER } from "../helpers/google-colab-fixture";

let google: ColabFixture;
const statePath = () => join(google.home, "colab.json");

function code(run: () => unknown): string {
  try { run(); } catch (error) {
    expect(error).toBeInstanceOf(ColabSettingsError);
    const { message, code: value } = error as ColabSettingsError;
    expect(message).not.toContain(MARKER);
    expect(message).not.toContain(google.home);
    return value;
  }
  return "accepted";
}

beforeEach(() => { google = new ColabFixture(); });
afterEach(async () => { await google.dispose(); });

describe("Google client file", () => {
  test("keeps the id and the secret of a Desktop client and nothing else", () => {
    expect(readColabState()).toEqual({ client: null, agentAccess: false, limits: {} });
    // Windows editors save JSON with a byte order mark.
    expect(importColabClient(`\uFEFF${clientFile()}`)).toBe(true);
    expect(JSON.parse(readFileSync(statePath(), "utf8"))).toEqual({
      version: 1, client: { client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET }, agentAccess: false, limits: {},
    });
    expect(readFileSync(statePath(), "utf8")).not.toContain("attacker.invalid");
    if (process.platform !== "win32") expect(statSync(statePath()).mode & 0o777).toBe(0o600);
    expect(summarizeColabClient(readColabClient())).toEqual({ source: "imported", projectNumber: "123456789012" });
    expect(importColabClient(clientFile())).toBe(false);
  });

  test("names what is wrong with any other file", () => {
    const cases: [string, string][] = [
      [`not json ${MARKER}`, "client_file_not_json"],
      ["[]", "client_file_not_desktop"],
      [JSON.stringify({ client_secret: MARKER }), "client_file_not_desktop"],
      [clientFile({}, "web"), "client_file_web"],
      [JSON.stringify({ type: "service_account", private_key: MARKER }), "client_file_wrong_kind"],
      [JSON.stringify({ type: "authorized_user", refresh_token: MARKER }), "client_file_wrong_kind"],
      [clientFile({ client_id: `${MARKER}.example.com` }), "client_id_invalid"],
      [clientFile({ client_id: undefined }), "client_id_invalid"],
      [clientFile({ client_secret: undefined }), "client_secret_missing"],
      [clientFile({ client_secret: `${MARKER}\r\nX-Header: 1` }), "client_secret_missing"],
      [clientFile({ padding: "x".repeat(COLAB_CLIENT_FILE_MAX_BYTES) }), "client_file_too_large"],
    ];
    for (const [text, expected] of cases) expect(code(() => parseColabClientFile(text))).toBe(expected);
    expect(code(() => importColabClient(clientFile({}, "web")))).toBe("client_file_web");
    expect(existsSync(statePath())).toBe(false);
  });

  test("cannot change or disappear while signed in", async () => {
    importColabClient(clientFile());
    await google.signIn();
    const before = readFileSync(statePath(), "utf8");
    expect(code(() => importColabClient(clientFile({ client_secret: "ANOTHER-FAKE-SECRET-MARKER" })))).toBe("signed_in");
    expect(code(() => removeColabClient())).toBe("signed_in");
    // The same client again is not a change.
    expect(importColabClient(clientFile())).toBe(false);
    expect(readFileSync(statePath(), "utf8")).toBe(before);
  });
});

describe("stored settings", () => {
  test("losing policy with a saved login blocks access and partial updates until explicit recovery", async () => {
    importColabClient(clientFile());
    const limits = { maxRuntimes: 2, maxRuntimeMinutes: 17 };
    updateColabSettings({ agentAccess: false, limits });
    await google.signIn();
    const policy = readFileSync(statePath(), "utf8");
    expect(readColabState()).toMatchObject({ agentAccess: false, limits });
    writeFileSync(statePath(), "{ broken");
    expect(code(readColabState)).toBe("settings_damaged");
    rmSync(statePath());
    expect(code(readColabState)).toBe("settings_missing");
    expect(() => readColabState()).toThrow("ocx logout google-colab");
    expect(code(() => updateColabSettings({ agentAccess: true }))).toBe("settings_missing");
    expect(code(() => updateColabSettings({ agentAccess: false }))).toBe("settings_missing");
    expect(existsSync(statePath())).toBe(false);
    writeFileSync(statePath(), policy);
    expect(readColabState()).toMatchObject({ agentAccess: false, limits });
    updateColabSettings({ agentAccess: false });
    expect(JSON.parse(readFileSync(statePath(), "utf8"))).toMatchObject({
      agentAccess: false, client: { client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET },
    });
    // A separate CLI without a cached client may also have recreated the file.
    writeFileSync(statePath(), JSON.stringify({ version: 1, agentAccess: false }));
    expect(readColabState().agentAccess).toBe(false);
    expect(readColabRenewalClient()).toEqual({ clientId: FAKE_CLIENT_ID, clientSecret: FAKE_CLIENT_SECRET });
  });

  test("a replacement grant for the same account cannot resurrect the previous client", async () => {
    importColabClient(clientFile());
    await google.signIn();
    const before = getAccountSet("google-colab")!;
    rmSync(statePath());
    // Another process signs in afresh without touching this process's cache.
    await saveCredential("google-colab", { ...getCredential("google-colab")!, refresh: "FAKE-REPLACEMENT-MARKER" });
    const after = getAccountSet("google-colab")!;
    expect(after.activeAccountId).toBe(before.activeAccountId);
    expect(after.accounts[0]!.loginId).not.toBe(before.accounts[0]!.loginId);
    expect(code(() => updateColabSettings({ agentAccess: false }))).toBe("settings_missing");
    expect(existsSync(statePath())).toBe(false);
    expect(readColabRenewalClient()).toBeNull();
  });

  test("a damaged file cannot fall back across an unrelated sign-out and sign-in", async () => {
    importColabClient(clientFile());
    await google.signIn();
    const grant = getCredential("google-colab")!;
    await removeAccount("google-colab", getAccountSet("google-colab")!.activeAccountId);
    await saveCredential("google-colab", { ...grant, accountId: "other", refresh: "FAKE-OTHER-MARKER" });
    writeFileSync(statePath(), "{ damaged");
    expect(code(readColabRenewalClient)).toBe("settings_damaged");
  });

  test("a client change keeps a switched-off agent access and the limits", () => {
    const stored = { version: 1, agentAccess: false, limits: { maxRuntimes: 2 } };
    writeFileSync(statePath(), JSON.stringify(stored));
    importColabClient(clientFile());
    expect(readColabState()).toMatchObject({ agentAccess: false, limits: { maxRuntimes: 2 } });
    expect(removeColabClient()).toBe(true);
    expect(JSON.parse(readFileSync(statePath(), "utf8"))).toEqual(stored);
    expect(removeColabClient()).toBe(false);
  });

  test("a damaged file is an error and is never replaced by the defaults", () => {
    for (const text of [
      `{ "client": "${MARKER}`, "null", JSON.stringify({ version: 2, agentAccess: true }), JSON.stringify({ version: 1 }),
      JSON.stringify({ version: 1, agentAccess: true, limits: { maxRuntimes: 0 } }),
      JSON.stringify({ version: 1, agentAccess: true, client: { client_id: FAKE_CLIENT_ID } }),
    ]) {
      writeFileSync(statePath(), text);
      expect(code(readColabState)).toBe("settings_damaged");
      expect(code(() => importColabClient(clientFile()))).toBe("settings_damaged");
      expect(readFileSync(statePath(), "utf8")).toBe(text);
    }
  });

  test("a file that cannot be opened is not called damaged", () => {
    // Stands in for a file that another program holds or that this account may not read.
    mkdirSync(statePath());
    expect(code(readColabState)).toBe("settings_unreadable");
    expect(code(() => importColabClient(clientFile()))).toBe("settings_unreadable");
    expect(new ColabSettingsError("settings_unreadable").message).not.toContain("Move it away");
  });

  test("a file that cannot be written is reported and stays as it was", () => {
    const before = JSON.stringify({ version: 1, agentAccess: false, limits: {} });
    // Only Windows refuses to replace a read-only file. Elsewhere a link to nowhere is refused.
    const windows = process.platform === "win32";
    if (windows) writeFileSync(statePath(), before, { mode: 0o444 });
    else symlinkSync(join(google.home, "absent", "colab.json"), statePath());
    try {
      expect(code(() => importColabClient(clientFile()))).toBe("settings_not_saved");
      if (windows) expect(readFileSync(statePath(), "utf8")).toBe(before);
    } finally {
      if (windows) chmodSync(statePath(), 0o600);
    }
  });

  test("a home that cannot take the settings lock is not called busy", () => {
    const lock = join(google.home, "config-mutation.sqlite");
    mkdirSync(lock);
    expect(code(() => importColabClient(clientFile()))).toBe("settings_not_saved");
    rmSync(lock, { recursive: true });
  });

  test("reading makes a copied or restored file private again", () => {
    writeFileSync(statePath(), JSON.stringify({ version: 1, agentAccess: true }), { mode: 0o644 });
    const hardened: string[] = [];
    setIcaclsRunnerForTests(args => { hardened.push(args[0]!); return { success: true, exitCode: 0, timedOut: false, stdout: "" }; });
    readColabState();
    if (process.platform === "win32") expect(hardened).toContain(statePath());
    else expect(statSync(statePath()).mode & 0o777).toBe(0o600);
  });

  test("a write waits for no one: a held settings lock is reported", async () => {
    // Another process holds the lock, as a second CLI or the proxy would.
    const ready = join(google.home, "ready");
    const holder = Bun.spawn([process.execPath, "-e", `
      const { withConfigMutationLockSync } = await import(${JSON.stringify(join(import.meta.dir, "../../src/config/mutation-lock.ts"))});
      withConfigMutationLockSync(() => { require("node:fs").writeFileSync(${JSON.stringify(ready)}, ""); Bun.sleepSync(20_000); });
    `], { env: { ...process.env, OPENCODEX_HOME: google.home }, stdout: "ignore", stderr: "ignore" });
    try {
      for (let attempt = 0; attempt < 400 && !existsSync(ready); attempt += 1) await Bun.sleep(25);
      expect(existsSync(ready)).toBe(true);
      expect(code(() => importColabClient(clientFile()))).toBe("settings_busy");
      expect(existsSync(statePath())).toBe(false);
    } finally {
      holder.kill();
      await holder.exited;
    }
    expect(withConfigMutationLockSync(() => importColabClient(clientFile()))).toBe(true);
  });
});
