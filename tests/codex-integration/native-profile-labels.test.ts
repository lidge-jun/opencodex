import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { handleNativeProfileAPI } from "../../src/codex/native-profile-api";
import { NativeProfileManager } from "../../src/codex/native-profile-manager";
import type { NativeProfileKey, NativeProfileKeyProvider } from "../../src/codex/native-profile-types";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/** Profiles added without a label, and the login address shown beside each one. */
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTreeWithRetry(root); });

class Keys implements NativeProfileKeyProvider {
  available = true;
  readonly issued: Buffer[] = [];
  private stored = false;
  private issue(homeId: string): NativeProfileKey {
    const key = Buffer.alloc(32, 7);
    this.issued.push(key);
    return { keyRef: `memory:${homeId}`, key };
  }
  async get(homeId: string): Promise<NativeProfileKey | null> {
    if (!this.available) throw new Error("credential store unavailable");
    return this.stored ? this.issue(homeId) : null;
  }
  async create(homeId: string): Promise<NativeProfileKey> { this.stored = true; return this.issue(homeId); }
}

const token = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
function login(accountId: string, email?: string): string {
  const jwt = token({ sub: accountId, ...(email ? { email } : {}), "https://api.openai.com/auth": { chatgpt_account_id: accountId } });
  return JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: jwt, access_token: jwt, refresh_token: "opaque", account_id: accountId } });
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ocx-native-label-"));
  roots.push(root);
  const codexHome = join(root, "codex"), configDir = join(root, "opencodex");
  mkdirSync(codexHome); mkdirSync(configDir);
  writeFileSync(join(codexHome, "config.toml"), 'cli_auth_credentials_store = "file"\n');
  writeFileSync(join(codexHome, "auth.json"), login("acct-one", "person.one@example.test"));
  const keys = new Keys();
  const manager = new NativeProfileManager({
    codexHome, configDir, keyProvider: keys, hardenPath: async () => {}, applyTransition: () => {},
    processProbe: async () => ({ status: "clear" as const, count: 0 as const }),
    atomicWrite: async (path, content) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.test.tmp`, content, { mode: 0o600 });
      renameSync(`${path}.test.tmp`, path);
    },
  });
  const add = async (accountId: string, email?: string, label?: string) => {
    const stage = await manager.prepareStage();
    writeFileSync(join(stage.stagingCodexHome, "auth.json"), login(accountId, email));
    return (await manager.finishStage(stage.stageId, stage.writerToken, label)).profile;
  };
  const call = async (method: string, path: string, body?: object, config: Partial<OcxConfig> = {}) => {
    const req = new Request(`http://localhost${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
    const response = await handleNativeProfileAPI(req, new URL(req.url), config as OcxConfig, { manager });
    return { status: response!.status, json: await response!.json() as Record<string, any> };
  };
  return { codexHome, keys, manager, add, call };
}

describe("native profiles without a label", () => {
  test("take the next free number and never repeat one", async () => {
    const f = fixture();
    expect((await f.manager.register()).profile.label).toBe("account-1");
    expect((await f.add("acct-two")).label).toBe("account-2");
    expect((await f.add("acct-three", undefined, "Account-4")).label).toBe("Account-4");
    expect((await f.add("acct-four", undefined, "  ")).label).toBe("account-5");
  });

  test("registering again without a label keeps the name the operator chose", async () => {
    const f = fixture();
    await f.manager.register("work");
    expect((await f.manager.register()).profile.label).toBe("work");
    expect((await f.add("acct-two")).label).toBe("account-2");
  });

  test("the routes accept an omitted label and refuse one that is not text", async () => {
    const f = fixture();
    expect((await f.call("POST", "/api/native-main-profiles/register", { label: 5 })).status).toBe(400);
    const registered = await f.call("POST", "/api/native-main-profiles/register", {});
    expect(registered.status).toBe(200);
    expect(registered.json.profile).toMatchObject({ label: "account-1", email: "p***e@example.test" });
    const stage = await f.manager.prepareStage();
    writeFileSync(join(stage.stagingCodexHome, "auth.json"), login("acct-two", "person.two@example.test"));
    const added = await f.call("POST", "/api/native-main-profiles/stage/finish", { stageId: stage.stageId, writerToken: stage.writerToken });
    expect(added.json.profile).toMatchObject({ label: "account-2", email: "p***o@example.test" });
  });
});

describe("the login address of a native profile", () => {
  test("follows privacy.maskEmails for active and inactive profiles, before and after a switch", async () => {
    const f = fixture();
    await f.manager.register();
    await f.add("acct-two", "person.two@example.test");
    const emails = async (config?: Partial<OcxConfig>) =>
      (await f.call("GET", "/api/native-main-profiles", undefined, config)).json.profiles.map((row: { email?: string }) => row.email);
    expect(await emails()).toEqual(["p***e@example.test", "p***o@example.test"]);
    expect(await emails({ privacy: { maskEmails: false } })).toEqual(["person.one@example.test", "person.two@example.test"]);
    const switched = await f.call("POST", "/api/native-main-profiles/switch", { target: "account-2", confirmedStopped: true });
    expect(switched.json.activeProfile).toMatchObject({ label: "account-2", email: "p***o@example.test" });
    expect(await emails()).toEqual(["p***e@example.test", "p***o@example.test"]);
  });

  test("is never written to the vault in plain text, and each issued key is wiped", async () => {
    const f = fixture();
    await f.manager.register();
    await f.add("acct-two", "person.two@example.test");
    await f.manager.list();
    expect(readFileSync(f.manager.context.vaultPath, "utf8")).not.toContain("example.test");
    expect(f.keys.issued.length).toBeGreaterThan(0);
    expect(f.keys.issued.every(key => key.every(byte => byte === 0))).toBe(true);
  });

  test("is left out, without failing the list, when it cannot be read or belongs to another login", async () => {
    const f = fixture();
    await f.manager.register();
    await f.add("acct-two", "person.two@example.test");
    writeFileSync(join(f.codexHome, "auth.json"), login("acct-other", "someone.else@example.test"));
    expect((await f.manager.list()).profiles.map(profile => profile.email)).toEqual([undefined, "person.two@example.test"]);
    f.keys.available = false;
    const { profiles } = await f.manager.list();
    expect(profiles.map(profile => profile.label)).toEqual(["account-1", "account-2"]);
    expect(profiles.some(profile => "email" in profile)).toBe(false);
  });
});
