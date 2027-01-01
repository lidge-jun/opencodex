import { refreshRecordState } from "../helpers/credential-records";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getValidAccessTokenForAccount,
  getValidAccessSnapshotForAccount,
  MAX_OAUTH_TOKEN_REFRESH_WAITERS,
  OAuthLoginRequiredError,
  OAuthTokenRefreshBusyError,
  OAuthTokenRefreshStaleError,
  OAUTH_PROVIDERS,
} from "../../src/oauth";
import { createOAuthRefreshIntentLock, getAccountCredential, getAccountSet, saveCredential } from "../../src/oauth/store";
import { AnthropicTokenError } from "../../src/oauth/anthropic";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const original = { home: process.env.HOME, ocx: process.env.OPENCODEX_HOME,
  claude: process.env.CLAUDE_CONFIG_DIR, fetch: globalThis.fetch,
  anthropic: OAUTH_PROVIDERS.anthropic!.refresh, kimi: OAUTH_PROVIDERS.kimi!.refresh };
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "oauth-stale-capacity-"));
  process.env.HOME = home;
  process.env.OPENCODEX_HOME = join(home, "ocx");
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR);
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"), "{}");
  globalThis.fetch = (async () => Response.json({ account: { uuid: "synthetic-stale-account" } })) as unknown as typeof fetch;
});
afterEach(() => {
  OAUTH_PROVIDERS.anthropic!.refresh = original.anthropic;
  OAUTH_PROVIDERS.kimi!.refresh = original.kimi;
  globalThis.fetch = original.fetch;
  for (const [key, value] of [["HOME", original.home], ["OPENCODEX_HOME", original.ocx], ["CLAUDE_CONFIG_DIR", original.claude]]) {
    if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
  }
  removeTreeWithRetry(home);
});
async function seed(provider: "anthropic" | "kimi") {
  await saveCredential(provider, { access: "fixture-old", refresh: "fixture-refresh", expires: 1, accountId: "fixture-account" });
  return getAccountSet(provider)!.activeAccountId;
}

test("an independent resolver does not retry an unknown stale refresh outcome", async () => {
  const id = await seed("kimi");
  const unknown = new OAuthTokenRefreshStaleError();
  let calls = 0;
  OAUTH_PROVIDERS.kimi!.refresh = async () => { calls++; throw unknown; };
  await expect(getValidAccessSnapshotForAccount("kimi", id)).rejects.toBe(unknown);
  expect(calls).toBe(1);
  expect(getAccountCredential("kimi", id)?.access).toBe("fixture-old");
  expect(getAccountSet("kimi")!.accounts.find(a => a.id === id)?.needsReauth).not.toBe(true);
});

test("saturated independent waiters release admission before replacing a cancelled discovery owner", async () => {
  const id = await seed("kimi");
  const guard = await createOAuthRefreshIntentLock("kimi", id).acquire();
  let current = true, calls = 0;
  OAUTH_PROVIDERS.kimi!.refresh = async () => {
    calls++;
    return { access: "fixture-independent-new", refresh: "fixture-independent-next", expires: Date.now() + 3_600_000 };
  };
  const owner = getValidAccessSnapshotForAccount("kimi", id, { authorityCurrent: () => current }).catch(error => error);
  const waiters = Array.from({ length: MAX_OAUTH_TOKEN_REFRESH_WAITERS - 1 }, () =>
    getValidAccessSnapshotForAccount("kimi", id).catch(error => error));
  try {
    await expect(getValidAccessSnapshotForAccount("kimi", id)).rejects.toBeInstanceOf(OAuthTokenRefreshBusyError);
    current = false; guard.release();
    expect(await owner).toBeInstanceOf(OAuthTokenRefreshStaleError);
    const snapshots = await Promise.all(waiters);
    expect(snapshots.every(row => row.accessToken === "fixture-independent-new" && row.accountId === id)).toBe(true);
    expect(calls).toBe(1);
    expect(getAccountCredential("kimi", id)?.refresh).toBe("fixture-independent-next");
  } finally { guard.release(); await Promise.allSettled([owner, ...waiters]); }
});

for (const saturated of [true, false]) for (const outcome of ["rotated", "unavailable"] as const) {
  test((saturated ? "saturated" : "unsaturated") + " callers of a stale refresh follow the sent token to its end: " + outcome, async () => {
    const id = await seed("anthropic");
    const entered = Promise.withResolvers<void>(), blocked = Promise.withResolvers<void>();
    let calls = 0, aborted = false;
    OAUTH_PROVIDERS.anthropic!.refresh = async (_token, signal) => {
      calls++;
      signal!.addEventListener("abort", () => { aborted = true; }, { once: true });
      entered.resolve();
      await blocked.promise;
      if (outcome === "unavailable") throw new AnthropicTokenError("fixture unavailable", 503, undefined);
      return { access: "fixture-new", refresh: "fixture-next", expires: Date.now() + 3_600_000 };
    };
    const call = () => getValidAccessTokenForAccount("anthropic", id).catch(error => error);
    const waiting = Array.from({ length: saturated ? MAX_OAUTH_TOKEN_REFRESH_WAITERS : 1 }, call);
    await entered.promise;
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 120_001);
    try {
      // This caller finds the flight stale. It may end the wait for a lock, never the token request.
      const later = Array.from({ length: saturated ? 1 : 8 }, call);
      if (saturated) expect(await later[0]).toBeInstanceOf(OAuthTokenRefreshBusyError);
      await Bun.sleep(5);
      expect(aborted).toBe(false);
      expect(refreshRecordState("anthropic", "fixture-refresh")).toBe("dispatched");
      blocked.resolve();
      const first = await Promise.all(waiting);
      const next = [...await Promise.all(saturated ? [] : later), await call()];
      if (outcome === "rotated") {
        expect(new Set([...first, ...next])).toEqual(new Set(["fixture-new"]));
        expect(getAccountCredential("anthropic", id)?.refresh).toBe("fixture-next");
      } else {
        expect(first.every(error => error instanceof OAuthTokenRefreshStaleError)).toBe(true);
        expect(next.every(error => error instanceof OAuthLoginRequiredError)).toBe(true);
        expect(getAccountSet("anthropic")!.accounts[0]!.needsReauth).toBe(true);
      }
      expect(calls).toBe(1);
    } finally { clock.mockRestore(); blocked.resolve(); await Promise.all(waiting); }
  });
}
