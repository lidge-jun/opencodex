import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import * as ownership from "../../src/lib/config-ownership";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { observeActiveOAuthAccessToken, OAUTH_PROVIDERS, runLogin } from "../../src/oauth";
import {
  getAccountSet, loadAuthStore, mergeAccountCredential, rekeyProviderCredentials, removeAccount, removeCredential,
  replaceProviderAccountSet, saveAccountCredential, saveCredential, setAccountAlias, setActiveAccount, upsertCredentialByIdentity,
} from "../../src/oauth/store";
import { createTempHome, type TempHome } from "../helpers/temp-home";

let home: TempHome;
const path = () => home.path("auth.json");
const disk = () => JSON.parse(readFileSync(path(), "utf8"));
const backups = () => readdirSync(home.root).filter(name => name.startsWith("auth.json.invalid-"));
const token = { access: "fixture-access", refresh: "fixture-refresh", expires: 2_000_000_000_000 };
const opaque = { id: "later", credential: { future: [true, null] }, note: "untouched" };
beforeEach(() => { home = createTempHome("oauth-store-roundtrip-"); });
afterEach(async () => { await home.removeAfterBackgroundWork(); });

test("OAuth refresh, selection, settings and logout keep private extensions and opaque siblings", async () => {
  const future = { rows: [null, { v: 2 }] };
  const kept = { id: "b", alias: "clear", privateRow: future, credential: { ...token, privateToken: future } };
  const removed = { id: "a", privateRow: "removed-row", credential: {
    access: "removed-access", refresh: "removed-refresh", expires: 1, privateToken: "removed-token",
  } };
  const other = { futureProvider: future, ["__proto__"]: { untouched: true } };
  writeFileSync(path(), JSON.stringify({ ...other, kimi: {
    activeAccountId: "a", privateSet: future, accounts: [removed, opaque, kept],
  } }));
  const check = () => {
    const raw = disk();
    expect(raw.futureProvider).toEqual(other.futureProvider);
    expect(raw.__proto__).toEqual(other.__proto__);
    expect(raw.kimi.privateSet).toEqual(future);
    expect(raw.kimi.accounts).toContainEqual(opaque);
    const row = raw.kimi.accounts.find((item: { id: string }) => item.id === "b");
    expect(row.privateRow).toEqual(future);
    expect(row.credential.privateToken).toEqual(future);
    expect(row.credential.access).toBe("rotated");
  };
  expect(JSON.stringify(loadAuthStore())).not.toContain("private");
  expect(getAccountSet("kimi")?.accounts.map(a => a.id)).toEqual(["a", "b"]);
  await mergeAccountCredential("kimi", "b", { ...token, access: "rotated" }, { refreshedToken: true });
  check();
  expect(await setActiveAccount("kimi-responses", "b")).toBe(true);
  check();
  expect(await setAccountAlias("kimi", "b", undefined)).toBe(true);
  expect(disk().kimi.accounts[2].alias).toBeUndefined();
  check();
  const replacement = getAccountSet("kimi")!;
  await replaceProviderAccountSet("kimi", {
    ...replacement, accounts: replacement.accounts.map(account => ({ ...account, extraOnReplace: true })),
  });
  expect(disk().kimi.accounts[2].extraOnReplace).toBe(true);
  check();
  expect(await removeAccount("kimi", "a")).toBe(true);
  expect(readFileSync(path(), "utf8")).not.toContain("removed-");
  check();
  expect(await removeCredential("kimi")).toBe("removed");
  expect(disk().kimi.accounts).toEqual([opaque]);
  expect(readFileSync(path(), "utf8")).not.toContain("rotated");
  expect(getAccountSet("kimi")).toBeNull();
});

test("OAuth legacy extras follow the account through migration and rekey without seeding a second slot", async () => {
  writeFileSync(path(), JSON.stringify({ old: { ...token, futureSecret: "legacy-private" } }));
  expect(await rekeyProviderCredentials("old", "new")).toBe("moved");
  expect(disk().old).toBeUndefined();
  expect(disk().new.accounts[0].credential.futureSecret).toBe("legacy-private");
  await removeCredential("new");
  expect(readFileSync(path(), "utf8")).not.toContain("legacy-private");
  expect(existsSync(path() + ".pre-multiauth")).toBe(false);
});

test("OAuth opaque-only input stays unavailable to catalog reads and survives unrelated writes", async () => {
  const input = { kimi: { accounts: [opaque], activeAccountId: "later", info: 42 } };
  const bytes = Buffer.from(JSON.stringify(input));
  writeFileSync(path(), bytes);
  expect(observeActiveOAuthAccessToken("kimi", bytes).kind).toBe("malformed");
  await saveCredential("xai", token);
  expect(disk().kimi).toEqual(input.kimi);
  await saveCredential("kimi", token, { explicitLogin: true });
  expect(disk().kimi.accounts).toContainEqual(opaque);
  expect(backups()).toEqual([]);
});

test("OAuth corrupt bytes survive ordinary reads, refresh, settings, import and deletion without backup", async () => {
  const bytes = "{bad credentials";
  writeFileSync(path(), bytes);
  expect(loadAuthStore()).toEqual({});
  for (const write of [
    () => mergeAccountCredential("xai", "a", token, { refreshedToken: true }),
    () => setAccountAlias("xai", "a", "label"),
    () => saveAccountCredential("xai", "a", token),
    () => upsertCredentialByIdentity("xai", { ...token, accountId: "a" }),
    () => removeCredential("xai"),
    () => saveCredential("xai", token),
  ]) {
    await expect(write()).rejects.toThrow();
    expect(readFileSync(path(), "utf8")).toBe(bytes);
    expect(backups()).toEqual([]);
  }
});

test("OAuth publication refuses corruption that arrived while the mutation was awaiting work", async () => {
  await saveCredential("xai", token);
  const id = getAccountSet("xai")!.activeAccountId;
  await expect(mergeAccountCredential("xai", id, token, {
    afterPrePersistRead() { writeFileSync(path(), "{partial"); },
  })).rejects.toThrow();
  expect(readFileSync(path(), "utf8")).toBe("{partial");
  expect(backups()).toEqual([]);
});

test("only explicit OAuth login can salvage corrupt bytes and uninstall removes the private copy", async () => {
  const dir = home.path("owned");
  const file = home.path("owned", "auth.json");
  process.env.OPENCODEX_HOME = dir;
  expect(ownership.recordOwnedConfigPath(dir, file)).toBe(true);
  writeFileSync(file, "{partial");
  const login = spyOn(OAUTH_PROVIDERS.xai, "login").mockResolvedValue(token);
  try { await runLogin("xai", {}, undefined, {
    loadConfig: () => ({ port: 18087, defaultProvider: "xai", providers: {} }), saveConfig: () => {},
  }); } finally { login.mockRestore(); }
  expect(getAccountSet("xai")?.accounts[0]?.credential).toMatchObject(token);
  const copies = readdirSync(dir).filter(name => name.startsWith("auth.json.invalid-"));
  expect(copies).toHaveLength(1);
  const backup = home.path("owned", copies[0]!);
  expect(readFileSync(backup, "utf8")).toBe("{partial");
  if (process.platform !== "win32") expect(statSync(backup).mode & 0o777).toBe(0o600);
  await flushConfigDirHardeningForTests();
  expect(ownership.removeOwnedConfigState(dir).status).toBe("removed");
  expect(existsSync(backup)).toBe(false);
});

test("OAuth login cannot reset an unsupported root or proceed without backup ownership capacity", async () => {
  const register = ownership.registerOwnedConfigPath;
  const full = spyOn(ownership, "registerOwnedConfigPath").mockImplementation((dir, file) =>
    file.includes(".invalid-") ? "full" : register(dir, file));
  try {
    for (const input of ["[]", "{broken"]) {
      writeFileSync(path(), input);
      await expect(saveCredential("xai", token, { explicitLogin: true })).rejects.toThrow();
      expect(readFileSync(path(), "utf8")).toBe(input);
      expect(backups()).toEqual([]);
    }
  } finally { full.mockRestore(); }
});

test("OAuth explicit deletion can remove an opaque account by ID without losing unrelated siblings", async () => {
  const secret = { id: "removed", later: "removed-private" };
  writeFileSync(path(), JSON.stringify({ xai: { accounts: [opaque, secret], activeAccountId: "removed" } }));
  expect(await removeAccount("xai", "removed")).toBe(true);
  expect(readFileSync(path(), "utf8")).not.toContain("removed");
  expect(disk().xai.accounts).toEqual([opaque]);
  expect(disk().xai.selectionRevision).toBeString();
  await replaceProviderAccountSet("xai", null);
  expect(disk()).toEqual({});
});

test("OAuth duplicate IDs retain their own extensions until the ID is removed", async () => {
  const accounts = ["first", "second"].map(name => ({ id: "shared", credential: { ...token, extension: name } }));
  writeFileSync(path(), JSON.stringify({ xai: { accounts, activeAccountId: "shared" } }));
  await setAccountAlias("xai", "shared", "label");
  expect(disk().xai.accounts.map((a: typeof accounts[number]) => a.credential.extension)).toEqual(["first", "second"]);
  expect(await removeAccount("xai", "shared")).toBe(true);
  expect(disk()).toEqual({});
});

test("a newer client's opaque active selection survives unrelated writes until an explicit switch", async () => {
  const revision = "21a004fa-d190-4d60-b3b0-37866989ebe6";
  const selection = {
    activeAccountId: opaque.id, selectionRevision: revision, manualSelectionRevision: revision, priorityRevision: revision,
  };
  const a = { id: "a", credential: token };
  const b = { id: "b", credential: { ...token, access: "other" } };
  writeFileSync(path(), JSON.stringify({ kimi: { ...selection, accounts: [a, opaque, b] } }));
  expect(getAccountSet("kimi")?.activeAccountId).toBe("a");
  await saveCredential("xai", token);
  expect(disk().kimi).toMatchObject(selection);
  await mergeAccountCredential("kimi", "a", { ...token, access: "rotated" });
  expect(disk().kimi).toMatchObject(selection);
  await setAccountAlias("kimi", "a", "label");
  expect(disk().kimi).toMatchObject(selection);
  await removeAccount("kimi", "b");
  const current = disk().kimi.selectionRevision;
  expect(current).toBeString();
  expect(current).not.toBe(revision);
  expect(disk().kimi).toMatchObject({ activeAccountId: opaque.id, manualSelectionRevision: current, priorityRevision: current });
  expect(getAccountSet("kimi")?.selectionRevision).toBe(current);
  expect(await setActiveAccount("kimi", "a")).toBe(true);
  expect(disk().kimi.activeAccountId).toBe("a");
  expect(disk().kimi.selectionRevision).not.toBe(revision);
  expect(disk().kimi.manualSelectionRevision).toBeUndefined();
  expect(disk().kimi.priorityRevision).toBeUndefined();
  expect(disk().kimi.accounts).toContainEqual(opaque);
});

test("deleting a different opaque account keeps the selected row and advances its revision", async () => {
  const revision = "21a004fa-d190-4d60-b3b0-37866989ebe6";
  const selection = { activeAccountId: opaque.id, selectionRevision: revision, manualSelectionRevision: revision };
  writeFileSync(path(), JSON.stringify({ xai: { ...selection, accounts: [opaque, { id: "other", v: 2 }] } }));
  expect(await removeAccount("xai", "other")).toBe(true);
  const updated = disk().xai.selectionRevision;
  expect(updated).toBeString();
  expect(updated).not.toBe(revision);
  expect(disk().xai).toEqual({ activeAccountId: opaque.id, selectionRevision: updated, manualSelectionRevision: updated, accounts: [opaque] });
});

test("pausing a readable fallback publishes the next choice and fences stale selections", async () => {
  const { setAccountPaused, captureOAuthAccountSelection, commitOAuthAccountSelection } = await import("../../src/oauth/store");
  writeFileSync(path(), JSON.stringify({ kimi: {
    activeAccountId: opaque.id, selectionRevision: "future-choice",
    accounts: [opaque, { id: "a", credential: token }, { id: "b", credential: { ...token, access: "b" } }],
  } }));
  const expectedSelection = captureOAuthAccountSelection("kimi")!;
  expect(await setAccountPaused("kimi", "a", true)).toMatchObject({ activeAccountId: "b", activeAccountChanged: true });
  expect(getAccountSet("kimi")?.activeAccountId).toBe("b");
  expect(captureOAuthAccountSelection("kimi")?.revision).toBeString();
  expect(await commitOAuthAccountSelection("kimi", "b", { expectedSelection })).toBeNull();
  expect(disk().kimi.accounts).toContainEqual(opaque);
});

test("a policy revision survives reload when the previous selection was unreadable", async () => {
  const { setAnthropicAccountPriorityForInstance } = await import("../../src/oauth/store");
  writeFileSync(path(), JSON.stringify({ anthropic: {
    activeAccountId: opaque.id, accounts: [opaque, { id: "a", credential: token }],
  } }));
  expect(await setAnthropicAccountPriorityForInstance("anthropic", "a", 2)).toBe(true);
  const set = getAccountSet("anthropic")!;
  expect(set.selectionRevision).toBeString();
  expect(set.priorityRevision).toBe(set.selectionRevision);
});

test("OAuth nested metadata keeps extensions private across refresh and logout", async () => {
  const kiro = { profileArn: "fixture", future: { nested: ["private-value"] }, clientId: "invalid\npart" };
  writeFileSync(path(), JSON.stringify({ kiro: {
    activeAccountId: "a", accounts: [{ id: "a", credential: { ...token, kiro } }],
  } }));
  await saveCredential("xai", token);
  const stored = () => disk().kiro.accounts[0].credential.kiro;
  expect(stored().future).toEqual(kiro.future);
  expect(stored().clientId).toBeUndefined();
  expect(JSON.stringify(getAccountSet("kiro"))).not.toContain("private-value");
  await mergeAccountCredential("kiro", "a", { ...token, kiro: { profileArn: "fixture", apiRegion: "new" } });
  expect(stored()).toEqual({ profileArn: "fixture", apiRegion: "new", future: kiro.future });
  await removeCredential("kiro");
  expect(readFileSync(path(), "utf8")).not.toContain("private-value");
});

test.each(["later", "b", "other"])("removing %s from a mixed OAuth bundle fences prior selection proposals", async removed => {
  const { captureOAuthAccountSelection, commitOAuthAccountSelection } = await import("../../src/oauth/store");
  writeFileSync(path(), JSON.stringify({ kimi: {
    activeAccountId: opaque.id,
    accounts: [opaque, { id: "a", credential: token }, { id: "b", credential: token },
      { id: "c", credential: token }, { id: "other", v: 2 }],
  } }));
  const expectedSelection = captureOAuthAccountSelection("kimi")!;
  expect(await removeAccount("kimi", removed)).toBe(true);
  const updated = captureOAuthAccountSelection("kimi")!;
  expect(updated.revision).toBeString();
  expect(updated.revision).not.toBe(expectedSelection.revision);
  expect(disk().kimi.activeAccountId).toBe(removed === opaque.id ? "a" : opaque.id);
  expect(await commitOAuthAccountSelection("kimi", "c", { expectedSelection })).toBeNull();
  expect(await commitOAuthAccountSelection("kimi", "c", { expectedSelection: updated })).toMatchObject({ accountId: "c" });
});

test("removing the readable fallback keeps the opaque choice and promotes a usable survivor", async () => {
  writeFileSync(path(), JSON.stringify({ kimi: {
    activeAccountId: opaque.id,
    accounts: [opaque, { id: "a", credential: token }, { id: "b", credential: token, paused: true }, { id: "c", credential: token }],
  } }));
  expect(await removeCredential("kimi")).toBe("removed");
  expect(disk().kimi.activeAccountId).toBe(opaque.id);
  expect(getAccountSet("kimi")?.activeAccountId).toBe("c");
});

test("deleting accounts preserves the relative order of readable and opaque survivors", async () => {
  const live = (id: string) => ({ id, credential: { ...token, accountId: id } });
  const future = { id: "future", version: 2 };
  const b = live("b"), c = live("c");
  writeFileSync(path(), JSON.stringify({ xai: {
    activeAccountId: "a", accounts: [live("a"), opaque, b, future, c],
  } }));
  expect(await removeAccount("xai", "a")).toBe(true);
  expect(disk().xai.accounts).toEqual([opaque, b, future, c]);
  expect(await removeAccount("xai", opaque.id)).toBe(true);
  expect(disk().xai.accounts).toEqual([b, future, c]);
  expect(await removeCredential("xai")).toBe("removed");
  expect(disk().xai.accounts).toEqual([future, c]);
  await saveCredential("xai", { ...token, accountId: "new" });
  expect(disk().xai.accounts.slice(0, 2)).toEqual([future, c]);
});

test("Microsoft 365 roster extensions follow validated model IDs and stay private through logout", async () => {
  const guid = "21a004fa-d190-4d60-b3b0-37866989ebe6";
  const accountId = guid + "@" + guid;
  const session = { cookie: "OhpAuth=fixture", accountId };
  const roster = [
    { id: "One", name: "One", future: { label: "one-private" } },
    { id: "Two", name: "Two", future: { label: "two-private" } },
  ];
  const credential = { ...token, accountId, m365: { ...session, roster } };
  const provider = "m365-copilot";
  writeFileSync(path(), JSON.stringify({ [provider]: { activeAccountId: "a", accounts: [{ id: "a", credential }] } }));
  const stored = () => disk()[provider].accounts[0].credential.m365.roster;
  await saveCredential("xai", token);
  expect(stored()[0].future).toEqual(roster[0].future);
  expect(JSON.stringify(getAccountSet(provider))).not.toContain("private");
  await mergeAccountCredential(provider, "a", {
    ...credential, access: "rotated", m365: { ...session, roster: [{ id: "Two", name: "Updated" }, { id: "New", name: "Added" }] },
  });
  expect(stored()[0]).toMatchObject({ id: "Two", name: "Updated", future: roster[1].future });
  expect(stored()[1].future).toBeUndefined();
  expect(readFileSync(path(), "utf8")).not.toContain("one-private");
  expect(await removeCredential(provider)).toBe("removed");
  expect(readFileSync(path(), "utf8")).not.toContain("two-private");
});

test("account metadata extensions remain bound to the original pause and credential revision", async () => {
  const { setAccountPaused } = await import("../../src/oauth/store");
  const id = "21a004fa-d190-4d60-b3b0-37866989ebe6";
  const row = {
    id: "a", credential: token, paused: true, pauseRevision: id,
    pauseDetails: { reason: "account_permission_denied", pausedAt: 12 },
    pauseEvidence: { statusCode: 403, future: "pause-private" },
    credentialRevision: { id, sequence: 1, future: "proof-private" },
  };
  writeFileSync(path(), JSON.stringify({ xai: { activeAccountId: "a", accounts: [row] } }));
  await setAccountAlias("xai", "a", "label");
  expect(disk().xai.accounts[0]).toMatchObject(row);
  expect(JSON.stringify(getAccountSet("xai"))).not.toContain("private");
  await setAccountPaused("xai", "a", false);
  expect(disk().xai.accounts[0].pauseEvidence).toBeUndefined();
  await removeCredential("xai");
  expect(readFileSync(path(), "utf8")).not.toContain("private");
});

test("a newer OAuth format is unavailable even to explicit login and buffer observation", async () => {
  const kimi = { activeAccountId: "a", accounts: [{ id: "a", credential: token }] };
  for (const input of [
    JSON.stringify({ version: 2, kimi }), JSON.stringify({ kimi, minReader: 2 }),
    '{"version":2,"kimi":', '{"kimi":{},"minReader":2',
  ]) {
    writeFileSync(path(), input);
    expect(loadAuthStore()).toEqual({});
    expect(observeActiveOAuthAccessToken("kimi", Buffer.from(input)).kind).toBe("malformed");
    await expect(setAccountAlias("kimi", "a", "changed")).rejects.toMatchObject({ code: "STATE_STORE_FORWARD_FORMAT" });
    await expect(saveCredential("kimi", token, { explicitLogin: true })).rejects.toMatchObject({ code: "STATE_STORE_FORWARD_FORMAT" });
    expect(readFileSync(path(), "utf8")).toBe(input);
    expect(backups()).toEqual([]);
  }
});
