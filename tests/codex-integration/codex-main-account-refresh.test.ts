import { samePath } from "../helpers/same-path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commitNativeMainExchange,
  getValidMainAccountToken,
  MainAuthJsonChangedDuringRefreshError,
  readNativeMainExchangeLogin,
  isMainAccountRefreshGrantRejected,
  setMainAuthJsonBeforeRenameHookForTests,
} from "../../src/codex/main-account";
import { codexCredentialMutationEpoch } from "../../src/codex/credential-mutation-epoch";
import { settleBackgroundWork } from "../../src/lib/background-work";
import { REMOVE_RETRY_BUDGET_MS } from "../../scripts/test-temp";
import { removeTreeAfterBackgroundWork, removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
let ocxHome: string;
let previousCodexHome: string | undefined;
let previousOcxHome: string | undefined;

function expiredJwt(): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 60 })).toString("base64url");
  return `header.${payload}.signature`;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-main-refresh-"));
  previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  ocxHome = mkdtempSync(join(tmpdir(), "ocx-main-refresh-home-"));
  previousOcxHome = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = ocxHome;
});

afterEach(async () => {
  setMainAuthJsonBeforeRenameHookForTests(null);
  // A save that was refused is repeated in the background and keeps files in both homes open. It can only end while
  // these are the homes of this process.
  await settleBackgroundWork({ timeoutMs: REMOVE_RETRY_BUDGET_MS });
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousOcxHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOcxHome;
  await removeTreeAfterBackgroundWork(home);
  await removeTreeAfterBackgroundWork(ocxHome);
});

describe("native main token refresh", () => {
  test("rejects adjacent large file identities before publication", async () => {
    const path = join(home, "auth.json");
    const original = JSON.stringify({ auth_mode: "chatgpt", tokens: { refresh_token: "old-refresh", account_id: "account-main" } });
    writeFileSync(path, original);
    const realStat = fs.statSync;
    const id = 2n ** 53n;
    let replaced = false;
    const spy = spyOn(fs, "statSync").mockImplementation(((target, options) => {
      const value = options?.bigint ? realStat(target, { bigint: true }) : realStat(target);
      const ino = replaced ? id + 1n : id;
      return samePath(target, path) ? Object.assign(Object.create(Object.getPrototypeOf(value)), value, { ino: options?.bigint ? ino : Number(ino) }) : value;
    }) as typeof fs.statSync);
    setMainAuthJsonBeforeRenameHookForTests(() => { replaced = true; });
    try {
      expect(Number(id)).toBe(Number(id + 1n));
      const { generation } = readNativeMainExchangeLogin()!;
      expect(() => commitNativeMainExchange(generation, { accessToken: "new-access", refreshToken: "new-refresh", expiresAt: Date.now() + 3600000 }))
        .toThrow(MainAuthJsonChangedDuringRefreshError);
      expect(readFileSync(path, "utf8")).toBe(original);
    } finally { spy.mockRestore(); }
  });
  test("refreshes a refresh-only auth file and atomically preserves unrelated fields", async () => {
    const authPath = join(home, "auth.json");
    const original = {
      auth_mode: "chatgpt",
      tokens: {
        refresh_token: "old-refresh",
        account_id: "account-main",
        future_token_field: "preserve-token",
      },
      future_root_field: { preserve: true },
    };
    writeFileSync(authPath, JSON.stringify(original));
    let targetDuringPublish = "";
    setMainAuthJsonBeforeRenameHookForTests(() => {
      targetDuringPublish = readFileSync(authPath, "utf8");
    });

    const epochBefore = codexCredentialMutationEpoch();
    const token = await getValidMainAccountToken({
      refreshToken: async refreshToken => {
        expect(refreshToken).toBe("old-refresh");
        return {
          access: "new-access",
          refresh: "rotated-refresh",
          expires: Date.now() + 3_600_000,
          accountId: "account-main",
        };
      },
    });

    expect(token).toEqual({ accessToken: "new-access", chatgptAccountId: "account-main" });
    expect(targetDuringPublish).toBe(JSON.stringify(original));
    expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual({
      ...original,
      tokens: {
        ...original.tokens,
        access_token: "new-access",
        refresh_token: "rotated-refresh",
        account_id: "account-main",
      },
    });
    expect(readdirSync(home).filter(name => name.includes(".tmp"))).toEqual([]);
    expect(codexCredentialMutationEpoch()).toBe(epochBefore + 1);
  });

  test("refuses to overwrite an external auth writer after refresh but serves the request", async () => {
    const authPath = join(home, "auth.json");
    writeFileSync(authPath, JSON.stringify({
      tokens: {
        access_token: expiredJwt(),
        refresh_token: "old-refresh",
        account_id: "account-main",
      },
    }));
    const external = JSON.stringify({
      tokens: {
        access_token: "external-access",
        refresh_token: "external-refresh",
        account_id: "account-external",
      },
    });
    setMainAuthJsonBeforeRenameHookForTests(() => writeFileSync(authPath, external));

    const epochBefore = codexCredentialMutationEpoch();
    const token = await getValidMainAccountToken({
      refreshToken: async () => ({
        access: "new-access",
        refresh: "rotated-refresh",
        expires: Date.now() + 3_600_000,
        accountId: "account-main",
      }),
    });

    // The exchange already succeeded, so this request runs on its own new bearer and
    // account; the file stays exactly as the external writer left it.
    expect(token).toEqual({ accessToken: "new-access", chatgptAccountId: "account-main" });
    expect(readFileSync(authPath, "utf8")).toBe(external);
    expect(readdirSync(home).filter(name => name.includes(".tmp"))).toEqual([]);
    expect(codexCredentialMutationEpoch()).toBe(epochBefore);
    expect(isMainAccountRefreshGrantRejected()).toBe(false);
  });

  test("refresh failure leaves the original auth file byte-identical", async () => {
    const authPath = join(home, "auth.json");
    const original = Buffer.from(`{\n  "tokens": {\n    "access_token": "${expiredJwt()}",\n    "refresh_token": "old-refresh",\n    "account_id": "account-main"\n  },\n  "preserve": "spacing"\n}\n`);
    writeFileSync(authPath, original);

    await expect(getValidMainAccountToken({
      refreshToken: async () => {
        throw new Error("simulated refresh transport failure");
      },
    })).rejects.toThrow("did not complete");

    expect(readFileSync(authPath)).toEqual(original);
    expect(readdirSync(home).filter(name => name.includes(".tmp"))).toEqual([]);
  });

  /**
   * #2999: the refresh lock is keyed on the grant fingerprint and lives under
   * OPENCODEX_HOME, but the file it protects is `auth.json` under CODEX_HOME, which
   * every install on the machine shares. Two proxies with different OPENCODEX_HOMEs
   * therefore took two unrelated locks and refreshed the one credential at once, so
   * the loser's rotated grant was published over the winner's and then rejected by
   * the provider.
   *
   * The claim this now takes lives in CODEX_HOME, so it is the same lock for both.
   * Driven through the real `getValidMainAccountToken` with OPENCODEX_HOME actually
   * swapped between the two calls: asserting on the claim primitive directly would
   * pass even if `main-account.ts` never took it.
   */
  test("two OPENCODEX_HOMEs serialize on the one CODEX_HOME credential", async () => {
    const authPath = join(home, "auth.json");
    writeFileSync(authPath, JSON.stringify({
      tokens: { access_token: expiredJwt(), refresh_token: "old-refresh", account_id: "account-main" },
    }));

    const homeA = mkdtempSync(join(tmpdir(), "ocx-home-a-"));
    const homeB = mkdtempSync(join(tmpdir(), "ocx-home-b-"));
    const previousOcxHome = process.env.OPENCODEX_HOME;
    // The first refresh records its entry and exit. A concurrent second refresh would
    // add enter:b before the first release; the serialized follower instead rereads
    // fresh credentials and does not refresh the now-rotated grant itself.
    const order: string[] = [];
    let release: (() => void) | undefined;
    const firstEntered = Promise.withResolvers<void>();

    const refreshFor = (label: string, gate: boolean) => async () => {
      order.push(`enter:${label}`);
      if (gate) {
        firstEntered.resolve();
        await new Promise<void>(resolve => { release = resolve; });
      }
      order.push(`leave:${label}`);
      return {
        access: `fresh-${label}`,
        refresh: `rotated-${label}`,
        expires: Date.now() + 3_600_000,
        accountId: "account-main",
      };
    };

    try {
      process.env.OPENCODEX_HOME = homeA;
      const first = getValidMainAccountToken({ refreshToken: refreshFor("a", true) });
      await firstEntered.promise;

      // Second install, different OPENCODEX_HOME, same CODEX_HOME. Before the fix
      // this entered immediately; now it waits on the shared claim.
      process.env.OPENCODEX_HOME = homeB;
      const second = getValidMainAccountToken({ refreshToken: refreshFor("b", false) });
      expect(order).toEqual(["enter:a"]);

      release?.();
      await first;
      await second;
      expect(order).toEqual(["enter:a", "leave:a"]);
    } finally {
      release?.();
      if (previousOcxHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousOcxHome;
      removeTreeWithRetry(homeA);
      removeTreeWithRetry(homeB);
    }
  });

  test("aborts a contended native-main refresh before it retries", async () => {
    const authPath = join(home, "auth.json");
    writeFileSync(authPath, JSON.stringify({
      tokens: { access_token: expiredJwt(), refresh_token: "old-refresh", account_id: "account-main" },
    }));

    const homeA = mkdtempSync(join(tmpdir(), "ocx-home-a-"));
    const homeB = mkdtempSync(join(tmpdir(), "ocx-home-b-"));
    const previousOcxHome = process.env.OPENCODEX_HOME;
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const abort = new AbortController();
    const abortReason = new Error("refresh cancelled while native-main claim was busy");
    let secondRefreshStarted = false;

    try {
      process.env.OPENCODEX_HOME = homeA;
      const first = getValidMainAccountToken({
        refreshToken: async () => {
          firstEntered.resolve();
          await releaseFirst.promise;
          return {
            access: "fresh-a",
            refresh: "rotated-a",
            expires: Date.now() + 3_600_000,
            accountId: "account-main",
          };
        },
      });
      await firstEntered.promise;

      // The first refresh holds the CODEX_HOME claim. Cancellation must release the
      // second caller from that wait instead of letting it refresh after the holder exits.
      process.env.OPENCODEX_HOME = homeB;
      const second = getValidMainAccountToken({
        signal: abort.signal,
        refreshToken: async () => {
          secondRefreshStarted = true;
          throw new Error("must not refresh after cancellation");
        },
      });
      abort.abort(abortReason);
      releaseFirst.resolve();

      await expect(second).rejects.toBe(abortReason);
      await expect(first).resolves.toEqual({ accessToken: "fresh-a", chatgptAccountId: "account-main" });
      expect(secondRefreshStarted).toBe(false);
    } finally {
      releaseFirst.resolve();
      if (previousOcxHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousOcxHome;
      removeTreeWithRetry(homeA);
      removeTreeWithRetry(homeB);
    }
  });
});

describe("publication never overwrites an external Codex writer (#2999)", () => {
  const refreshOk = async () => ({
    access: "ocx-staged-access",
    refresh: "ocx-staged-refresh",
    expires: Date.now() + 3_600_000,
    accountId: "account-main",
  });

  function seedExpired(authPath: string): void {
    writeFileSync(authPath, JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: expiredJwt(), refresh_token: "old-refresh", account_id: "account-main" },
    }));
  }

  test("a writer landing at the rename boundary is preserved byte-for-byte", async () => {
    // Issue reproduction step 5: replace auth.json from a simulated Codex writer at the
    // final pre-rename hook, then let the publisher resume. Before this guard the staged
    // credential won and the user's own `codex login` result was silently replaced.
    const authPath = join(home, "auth.json");
    seedExpired(authPath);
    const external = JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "codex-cli-wrote-this", refresh_token: "codex-refresh", account_id: "account-main" },
    });
    setMainAuthJsonBeforeRenameHookForTests(() => { writeFileSync(authPath, external); });

    // The save is refused, and the request that paid for the exchange still gets its token.
    const token = await getValidMainAccountToken({ refreshToken: refreshOk });
    expect(token).toEqual({ accessToken: "ocx-staged-access", chatgptAccountId: "account-main" });

    expect(readFileSync(authPath, "utf8")).toBe(external);
    expect(readFileSync(authPath, "utf8")).not.toContain("ocx-staged-access");
  });

  test("a same-bytes replacement with a new inode is refused once, then receives the new login", async () => {
    // The case a content hash cannot see. rename(2) replaces unconditionally, so the
    // question that matters at the boundary is "is this the same FILE", not "does it hash
    // the same" - an external writer that rewrote identical bytes still owns the target.
    const authPath = join(home, "auth.json");
    seedExpired(authPath);
    const identical = readFileSync(authPath, "utf8");
    let replaced = 0;
    setMainAuthJsonBeforeRenameHookForTests(() => {
      replaced += 1;
      // Replace via a distinct file so the inode changes while the bytes do not.
      const swap = join(home, "swap.json");
      writeFileSync(swap, identical);
      renameSync(swap, authPath);
    });

    const token = await getValidMainAccountToken({ refreshToken: refreshOk });

    expect(token?.accessToken).toBe("ocx-staged-access");
    // The replacement still names the used refresh token, so leaving it would end the login.
    expect(replaced).toBe(1);
    expect(readFileSync(authPath, "utf8")).toContain("ocx-staged-access");
  });

  test("the canonical target survives a refused publication", async () => {
    // A refusal must never leave the credential missing: losing auth.json is worse than
    // losing the refresh, because Codex CLI then has nothing to authenticate with.
    const authPath = join(home, "auth.json");
    seedExpired(authPath);
    setMainAuthJsonBeforeRenameHookForTests(() => {
      writeFileSync(authPath, JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "other" } }));
    });

    await getValidMainAccountToken({ refreshToken: refreshOk });

    expect(existsSync(authPath)).toBe(true);
    expect(readdirSync(home).filter(name => name.startsWith("auth.json.")).length).toBe(0);
  });

  test("a torn in-place rewrite is left alone and the next read sees the writer's file", async () => {
    // Codex rewrites auth.json in place (truncate, then write). A refresh that lands while the
    // file is empty must not publish over it, must not mark the old grant rejected, and must
    // not keep the rotated grant anywhere: the next read follows whatever Codex finished.
    const authPath = join(home, "auth.json");
    seedExpired(authPath);
    const epochBefore = codexCredentialMutationEpoch();
    setMainAuthJsonBeforeRenameHookForTests(() => { writeFileSync(authPath, ""); });

    const token = await getValidMainAccountToken({ refreshToken: refreshOk });

    expect(token).toEqual({ accessToken: "ocx-staged-access", chatgptAccountId: "account-main" });
    expect(readFileSync(authPath, "utf8")).toBe("");
    expect(codexCredentialMutationEpoch()).toBe(epochBefore);
    expect(readdirSync(home).filter(name => name.includes(".tmp"))).toEqual([]);

    const codexFinished = JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "codex-finished-access", refresh_token: "codex-refresh", account_id: "account-main" },
    });
    writeFileSync(authPath, codexFinished);
    expect(isMainAccountRefreshGrantRejected()).toBe(false);
    const next = await getValidMainAccountToken({
      refreshToken: async () => { throw new Error("must not refresh a fresh Codex token"); },
    });
    expect(next).toEqual({ accessToken: "codex-finished-access", chatgptAccountId: "account-main" });
  });

  test("an uncontested publication still succeeds", async () => {
    // The guard must not make the ordinary path fail closed.
    const authPath = join(home, "auth.json");
    seedExpired(authPath);
    const token = await getValidMainAccountToken({ refreshToken: refreshOk });
    expect(token?.accessToken).toBe("ocx-staged-access");
    expect(readFileSync(authPath, "utf8")).toContain("ocx-staged-access");
  });

  test("a caller cancelled during the refresh commits the rotated grant before rejecting", async () => {
    // A successful exchange retires the old refresh token. Even after a client
    // disconnect, publication must save the only live grant before reporting cancellation.
    const authPath = join(home, "auth.json");
    seedExpired(authPath);
    const controller = new AbortController();
    const abortReason = new Error("client disconnected");
    const epochBefore = codexCredentialMutationEpoch();

    await expect(getValidMainAccountToken({
      signal: controller.signal,
      refreshToken: async () => {
        controller.abort(abortReason);
        return refreshOk();
      },
    })).rejects.toBe(abortReason);

    expect(JSON.parse(readFileSync(authPath, "utf8")).tokens).toMatchObject({
      access_token: "ocx-staged-access",
      refresh_token: "ocx-staged-refresh",
      account_id: "account-main",
    });
    expect(codexCredentialMutationEpoch()).toBe(epochBefore + 1);
  });

  test("caller cancellation does not abort the token exchange signal", async () => {
    const authPath = join(home, "auth.json");
    seedExpired(authPath);
    const controller = new AbortController();
    const abortReason = new Error("client disconnected during exchange");
    const epochBefore = codexCredentialMutationEpoch();
    let exchangeAborted: boolean | undefined;

    await expect(getValidMainAccountToken({
      signal: controller.signal,
      refreshToken: async (_refreshToken, options) => {
        controller.abort(abortReason);
        // Recorded rather than asserted here: a throw inside the seam would be masked by the
        // caller's abort reason on the way out.
        exchangeAborted = options.signal.aborted;
        return refreshOk();
      },
    })).rejects.toBe(abortReason);

    expect(exchangeAborted).toBe(false);
    expect(JSON.parse(readFileSync(authPath, "utf8")).tokens).toMatchObject({
      access_token: "ocx-staged-access",
      refresh_token: "ocx-staged-refresh",
      account_id: "account-main",
    });
    expect(codexCredentialMutationEpoch()).toBe(epochBefore + 1);
  });

  test("an external writer during a cancelled exchange still refuses publication", async () => {
    const authPath = join(home, "auth.json");
    seedExpired(authPath);
    const external = JSON.stringify({
      tokens: { access_token: "external-access", refresh_token: "external-refresh", account_id: "account-external" },
    });
    const controller = new AbortController();
    const abortReason = new Error("client disconnected after external replacement");
    const epochBefore = codexCredentialMutationEpoch();

    await expect(getValidMainAccountToken({
      signal: controller.signal,
      refreshToken: async () => {
        const swapPath = join(home, "external-auth.json");
        writeFileSync(swapPath, external);
        renameSync(swapPath, authPath);
        controller.abort(abortReason);
        return refreshOk();
      },
    })).rejects.toBe(abortReason);

    expect(readFileSync(authPath, "utf8")).toBe(external);
    expect(readdirSync(home).filter(name => name.includes(".tmp"))).toEqual([]);
    expect(codexCredentialMutationEpoch()).toBe(epochBefore);
  });
});
