import { workspaceToken } from "../helpers/native-workspace-token";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { checkAccountIdCollisionWithNativeMain as checkAccountIdCollision, CodexCollisionReadBusyError } from "../../src/codex/auth-api/login-collision";
import { saveConfig } from "../../src/config";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const TEST_DIR = join(import.meta.dir, ".tmp-codex-auth-collision-test");
const TEST_CODEX_HOME = join(TEST_DIR, "codex");
let previousOpencodexHome: string | undefined;
let previousCodexHome: string | undefined;

beforeEach(() => {
  previousOpencodexHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
  mkdirSync(TEST_CODEX_HOME, { recursive: true });
  process.env.OPENCODEX_HOME = TEST_DIR;
  process.env.CODEX_HOME = TEST_CODEX_HOME;
});

afterEach(() => {
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
});

function seedAccount(id: string, email: string, chatgptAccountId: string, plan?: string): OcxConfig {
  const config: OcxConfig = {
    port: 10100,
    providers: {},
    defaultProvider: "openai",
    codexAccounts: [{ id, email, plan, isMain: false }],
  };
  saveConfig(config);
  saveCodexAccountCredential(id, {
    accessToken: `access-${id}`,
    refreshToken: `refresh-${id}`,
    expiresAt: Date.now() + 5 * 60_000,
    chatgptAccountId,
  });
  return config;
}

describe("codex auth account collision", async () => {
  test("treats a non-string plan as an unknown personal plan", async () => {
    saveConfig({
      port: 10100,
      providers: {},
      defaultProvider: "openai",
      codexAccounts: [],
    } as OcxConfig);

    expect(await checkAccountIdCollision(
      "malformed-plan-account",
      "member@example.test",
      { toString: 1 },
    )).toEqual({ collision: false });
  });

  test("allows different team members that share a ChatGPT account id", async () => {
    seedAccount("team-member-a", "member-a@example.test", "shared-team-account");

    expect(await checkAccountIdCollision("shared-team-account", "member-b@example.test")).toEqual({
      collision: false,
    });
  });

  test("allows the same email and account id because personal and business subscriptions can coexist", async () => {
    seedAccount("team-member-a", "member-a@example.test", "shared-team-account");

    expect(await checkAccountIdCollision("shared-team-account", "MEMBER-A@example.test", "business")).toEqual({
      collision: false,
    });
  });

  test("rejects the same personal account within the personal bucket", async () => {
    seedAccount("team-member-a", "member-a@example.test", "shared-team-account");

    const result = await checkAccountIdCollision("shared-team-account", "MEMBER-A@example.test");
    expect(result.collision).toBe(true);
    if (result.collision) {
      expect(result.reason).toContain("Account is already in the pool");
    }
  });

  test("rejects the same workspace account within the workspace bucket", async () => {
    seedAccount("workspace-a", "member-a@example.test", "shared-team-account", "team");

    const result = await checkAccountIdCollision("shared-team-account", "MEMBER-A@example.test", "business");
    expect(result.collision).toBe(true);
    if (result.collision) {
      expect(result.reason).toContain("Account is already in the pool");
    }
  });

  test("allows pool registration matching the main Codex login account id", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: {
        access_token: "not-a-jwt",
        account_id: "main-chatgpt-account",
      },
    }));
    saveConfig({
      port: 10100,
      providers: {},
      defaultProvider: "openai",
      codexAccounts: [],
    } as OcxConfig);

    const result = await checkAccountIdCollision("main-chatgpt-account", "main@example.test", "business");
    expect(result).toEqual({ collision: false });
  });

  test("excludeAccountId skips self so reauth of the same pool row is not a collision", async () => {
    seedAccount("pool-reauth", "member-a@example.test", "chatgpt-reauth-acct");

    const withoutExclude = await checkAccountIdCollision("chatgpt-reauth-acct", "member-a@example.test");
    expect(withoutExclude.collision).toBe(true);
    if (withoutExclude.collision) {
      expect(withoutExclude.reason).toContain("Account is already in the pool");
    }

    expect(await checkAccountIdCollision(
      "chatgpt-reauth-acct",
      "member-a@example.test",
      undefined,
      "pool-reauth",
    )).toEqual({ collision: false });
  });

  test("rejects pool registration matching the main Codex login in the same plan bucket and email", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: {
        access_token: "not-a-jwt",
        account_id: "main-chatgpt-account",
      },
    }));
    saveConfig({
      port: 10100,
      providers: {},
      defaultProvider: "openai",
      codexAccounts: [],
    } as OcxConfig);

    const result = await checkAccountIdCollision("main-chatgpt-account", "main@example.test", undefined);
    expect(result.collision).toBe(true);
    if (result.collision) {
      expect(result.reason).toContain("native Codex main account");
    }
  });

  test("allows different workspace member sharing the main login chatgpt account id", async () => {
    const mainJwt = `header.${Buffer.from(JSON.stringify({
      "https://api.openai.com/profile": { email: "main@example.test" },
      "https://api.openai.com/auth": { chatgpt_plan_type: "team" },
    })).toString("base64url")}.sig`;

    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: {
        access_token: mainJwt,
        account_id: "shared-team-account",
      },
    }));
    saveConfig({
      port: 10100,
      providers: {},
      defaultProvider: "openai",
      codexAccounts: [],
    } as OcxConfig);

    const result = await checkAccountIdCollision("shared-team-account", "other-colleague@example.test", "team");
    expect(result).toEqual({ collision: false });

    const dupResult = await checkAccountIdCollision("shared-team-account", "main@example.test", "team");
    expect(dupResult.collision).toBe(true);
    if (dupResult.collision) {
      expect(dupResult.reason).toContain("native Codex main account");
    }
  });

  test("excludeAccountId skips main account collision when __main__ is excluded", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: {
        access_token: "not-a-jwt",
        account_id: "main-chatgpt-account",
      },
    }));
    saveConfig({
      port: 10100,
      providers: {},
      defaultProvider: "openai",
      codexAccounts: [],
    } as OcxConfig);

    expect(await checkAccountIdCollision(
      "main-chatgpt-account",
      "main@example.test",
      undefined,
      "__main__",
    )).toEqual({ collision: false });
  });
});

// Physical collision admission must fail closed on uncertainty and release every claim.
test("malformed native auth gives a retryable collision-read refusal", async () => {
  writeFileSync(join(TEST_CODEX_HOME, "auth.json"), "{");
  await expect(checkAccountIdCollision("candidate")).rejects.toBeInstanceOf(CodexCollisionReadBusyError);
  writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({ tokens: {
    access_token: "fake-native", account_id: "different",
  } }));
  expect(await checkAccountIdCollision("candidate")).toEqual({ collision: false });
});

test("valid API-key-only native login has no ChatGPT collision identity", async () => {
  writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({ auth_mode: "api_key", OPENAI_API_KEY: "fake-api-key" }));
  expect(await checkAccountIdCollision("candidate")).toEqual({ collision: false });
});

test("conflicting native account claims are retryable rather than collision evidence", async () => {
  const token = `header.${Buffer.from(JSON.stringify({ chatgpt_account_id: "token-account" })).toString("base64url")}.fake`;
  writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({ tokens: {
    access_token: token, account_id: "envelope-account",
  } }));
  await expect(checkAccountIdCollision("candidate")).rejects.toBeInstanceOf(CodexCollisionReadBusyError);
});

test("same-user workspace rollover admits independent pool logins and still rejects the current native duplicate without changing auth", async () => {
  saveConfig({ port: 10100, providers: {}, defaultProvider: "openai", codexAccounts: [] } as OcxConfig);
  const path = join(TEST_CODEX_HOME, "auth.json");
  const raw = JSON.stringify({ auth_mode: "chatgpt", tokens: {
    id_token: workspaceToken("old-personal", "plus"),
    access_token: workspaceToken("current-workspace", "team"), account_id: "current-workspace",
  } });
  writeFileSync(path, raw);
  expect(await checkAccountIdCollision("another-workspace", "new@example.test", "team")).toEqual({ collision: false });
  expect(await checkAccountIdCollision("old-personal", "main@example.test", "plus")).toEqual({ collision: false });
  expect(await checkAccountIdCollision("current-workspace", "other@example.test", "team")).toEqual({ collision: false });
  expect(await checkAccountIdCollision("current-workspace", "main@example.test", "team")).toMatchObject({ collision: true });
  expect(readFileSync(path, "utf8")).toBe(raw);
});

test.each([
  ["different user", workspaceToken("old", "plus", "different-user")],
  ["missing user", workspaceToken("old", "plus", "")],
  ["blank user", workspaceToken("old", "plus", "   ")],
  ["different subject", workspaceToken("old", "plus", "same-user", "different-subject")],
  ["missing subject", workspaceToken("old", "plus", "same-user", "")],
  ["different email", workspaceToken("old", "plus", "same-user", "same-subject", "different@example.test")],
  ["missing email", workspaceToken("old", "plus", "same-user", "same-subject", "")],
  ["no identity evidence", `header.${Buffer.from(JSON.stringify({ chatgpt_account_id: "old" })).toString("base64url")}.fake`],
])("workspace rollover rejects %s evidence", async (_name, idToken) => {
  const path = join(TEST_CODEX_HOME, "auth.json");
  const raw = JSON.stringify({ tokens: { id_token: idToken,
    access_token: workspaceToken("current", "team"), account_id: "current" } });
  writeFileSync(path, raw);
  await expect(checkAccountIdCollision("candidate")).rejects.toBeInstanceOf(CodexCollisionReadBusyError);
  expect(readFileSync(path, "utf8")).toBe(raw);
});

test("same-user rollover cannot override an explicit workspace/access mismatch or an internally conflicting claim", async () => {
  const path = join(TEST_CODEX_HOME, "auth.json");
  const token = workspaceToken("current", "team");
  writeFileSync(path, JSON.stringify({ tokens: { id_token: workspaceToken("old", "plus"), access_token: token, account_id: "other" } }));
  await expect(checkAccountIdCollision("candidate")).rejects.toBeInstanceOf(CodexCollisionReadBusyError);
  const payload = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
  payload.chatgpt_account_id = "conflicting";
  writeFileSync(path, JSON.stringify({ tokens: { id_token: workspaceToken("old", "plus"),
    access_token: `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fake`, account_id: "current" } }));
  await expect(checkAccountIdCollision("candidate")).rejects.toBeInstanceOf(CodexCollisionReadBusyError);
  delete payload.chatgpt_account_id;
  payload["https://api.openai.com/auth"].user_id = "conflicting-user";
  writeFileSync(path, JSON.stringify({ tokens: { id_token: workspaceToken("old", "plus"),
    access_token: `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fake`, account_id: "current" } }));
  await expect(checkAccountIdCollision("candidate")).rejects.toBeInstanceOf(CodexCollisionReadBusyError);
  writeFileSync(path, JSON.stringify({ tokens: { id_token: workspaceToken("old", "plus"), access_token: token, account_id: "" } }));
  await expect(checkAccountIdCollision("candidate")).rejects.toBeInstanceOf(CodexCollisionReadBusyError);
});

test.each(["", "   "])("workspace rollover refuses an unproved current plan bucket (%j)", async plan => {
  const path = join(TEST_CODEX_HOME, "auth.json");
  const raw = JSON.stringify({ tokens: { id_token: workspaceToken("old-personal", "plus"),
    access_token: workspaceToken("current-workspace", plan), account_id: "current-workspace" } });
  writeFileSync(path, raw);
  await expect(checkAccountIdCollision("current-workspace", "main@example.test", "team")).rejects.toBeInstanceOf(CodexCollisionReadBusyError);
  expect(readFileSync(path, "utf8")).toBe(raw);
});

test("trims account claims and treats a whitespace-only ID workspace as absent", async () => {
  const path = join(TEST_CODEX_HOME, "auth.json");
  const access = workspaceToken("  current  ", "team");
  for (const id of [workspaceToken("   ", "team", "id-only-user"), workspaceToken("  old  ", "plus")]) {
    writeFileSync(path, JSON.stringify({ tokens: { id_token: id, access_token: access, account_id: "current" } }));
    expect(await checkAccountIdCollision("current", "main@example.test", "team")).toMatchObject({ collision: true });
  }
});

test("an organization membership alone does not identify a rollover workspace", async () => {
  const encoded = workspaceToken("current", "pro");
  const payload = JSON.parse(Buffer.from(encoded.split(".")[1]!, "base64url").toString());
  delete payload["https://api.openai.com/auth"].chatgpt_account_id;
  payload.organizations = [{ id: "current" }];
  const access = `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fake`;
  writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({ tokens: {
    id_token: workspaceToken("old", "team"), access_token: access, account_id: "current",
  } }));
  await expect(checkAccountIdCollision("candidate")).rejects.toBeInstanceOf(CodexCollisionReadBusyError);
});
