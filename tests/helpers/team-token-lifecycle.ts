import { afterEach, beforeEach, setSystemTime, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as configModule from "../../src/config";
import { readCodexAccountRecord, recoverRejectedCodexBearer, saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { resetQuotaRecoveryForTests } from "../../src/codex/quota-401-recovery";
import { resetRefreshGrantStateForTests } from "../../src/codex/refresh-grant-state";
import { setCredentialCommitTimingForTests } from "../../src/codex/rotated-credential-commit";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { acquireCredentialLease } from "../../src/oauth/credential-protocol/lease";
import { CHATGPT_CREDENTIAL_ISSUER } from "../../src/oauth/credential-protocol/provider-class";
import { setCredentialWaitsForTests } from "../../src/oauth/credential-protocol/timing";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { __resetGuardianState } from "../../src/oauth/token-guardian";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import type { CodexAccountCredentialRecord } from "../../src/types/accounts";
import { watchdogMs } from "./ci-watchdog";
import { bindStoredCodexPoolRoutingForTests } from "./codex-pool-routing";
import { restorePool401Fetch } from "./pool-401-fetch";
import { removeTreeAfterBackgroundWork } from "./remove-tree";
import { repoPath, repoRoot } from "./repo-root";

/** Shared by the suites about a pool account's tokens: one account store per case, and a stubbed token endpoint. */

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export let home = "";
let children: ReturnType<typeof Bun.spawn>[] = [];
const previousHome = process.env.OPENCODEX_HOME;
const previousCodexHome = process.env.CODEX_HOME;
const originalFetch = globalThis.fetch;

type Stored = Record<string, CodexAccountCredentialRecord>;
export const storePath = () => join(home, "codex-accounts.json");
export const readStore = (): Stored => JSON.parse(readFileSync(storePath(), "utf8"));
export const record = (id: string): CodexAccountCredentialRecord => readStore()[id]!;
/** Change the file as another process would, without going through this process's writers. */
export function writeRecord(id: string, change: (current: CodexAccountCredentialRecord) => CodexAccountCredentialRecord): void {
  const store = readStore();
  store[id] = change(store[id]!);
  writeFileSync(storePath(), JSON.stringify(store, null, 2));
}

export function seed(id: string, shape: { access?: string; grant?: string; workspace?: string; expiresIn?: number } = {}): number {
  return saveCodexAccountCredential(id, {
    accessToken: shape.access ?? "bearer-x",
    refreshToken: shape.grant ?? "grant-1",
    expiresAt: Date.now() + (shape.expiresIn ?? HOUR),
    chatgptAccountId: shape.workspace ?? "workspace-a",
  });
}

/** Answers every token request through the callback and records the grant each one carried. */
export function tokenEndpoint(answer: (call: number, grant: string) => Response | Promise<Response>): string[] {
  const sent: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { refresh_token: grant } = JSON.parse(String(init?.body)) as { refresh_token: string };
    sent.push(grant);
    return answer(sent.length, grant);
  }) as typeof fetch;
  return sent;
}
export const refused = (code: string, status = 401) => Response.json({ error: { code } }, { status });
/** Upstream rotates only the grant and hands back the token it was asked to replace. */
export const sameBearer = (call: number, access = "bearer-x") =>
  Response.json({ access_token: access, refresh_token: "grant-" + (call + 1), expires_in: 3600 });

export const recover = (id = "a") => {
  const { credential, generation } = readCodexAccountRecord(id)!;
  return recoverRejectedCodexBearer(id, { rejectedGeneration: generation, rejectedAccessToken: credential!.accessToken });
};
export const failure = (work: Promise<unknown>) => work.then(() => undefined, (error: unknown) => error);

export async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + watchdogMs(10_000);
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("condition was not reached");
    await Bun.sleep(5);
  }
}

/** Every write of the account store fails. Other files stay writable: without its recovery record no refresh token is sent. */
export function failStoreWrites(error: Error, code: string): { mockRestore(): void } {
  const { atomicWriteFile } = configModule;
  return spyOn(configModule, "atomicWriteFile").mockImplementation((...args) => {
    if (args[0] === storePath()) throw Object.assign(error, { code });
    return atomicWriteFile(...args);
  });
}

/** SQLite's own lock, held by another connection, is what another process would hold. */
export function holdConfigLock(): () => void {
  const other = new Database(join(home, "config-mutation.sqlite"));
  other.exec("BEGIN IMMEDIATE");
  return () => { other.exec("ROLLBACK"); other.close(); };
}
/** Work on a refresh token, as a refresh in another process would. Returns the function that ends it. */
export async function holdGrant(refreshToken: string): Promise<() => void> {
  const lease = await acquireCredentialLease(credentialGrant(CHATGPT_CREDENTIAL_ISSUER, refreshToken));
  return () => lease.release();
}
/** Hold back every retry of a write that met the busy lock. */
export function pauseRetries(): { waiting: () => boolean; resume: () => void } {
  const gate = Promise.withResolvers<void>();
  let waiting = false;
  setCredentialCommitTimingForTests({ sleep: () => { waiting = true; return gate.promise; } });
  return { waiting: () => waiting, resume: gate.resolve };
}

/** Run source in another process on this home. */
export function spawnOnHome(source: string): ReturnType<typeof Bun.spawn> {
  const child = Bun.spawn([process.execPath, "-e", source], {
    cwd: repoRoot(), env: { ...process.env, OPENCODEX_HOME: home }, stdin: "ignore", stdout: "ignore", stderr: "inherit",
  });
  children.push(child);
  return child;
}
export const moduleUrl = (path: string) => JSON.stringify(pathToFileURL(repoPath(path)).href);

/** Give every case of the calling file its own home, and undo what it changed in this process. */
export function useLifecycleHome(): void {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-team-token-lifecycle-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = join(home, "codex");
    bindStoredCodexPoolRoutingForTests();
    resetRefreshGrantStateForTests();
  });

  afterEach(async () => {
    for (const child of children.splice(0)) { child.kill("SIGKILL"); await child.exited; }
    restorePool401Fetch();
    globalThis.fetch = originalFetch;
    setSystemTime();
    setCredentialCommitTimingForTests(null);
    setCredentialWaitsForTests(null);
    resetRefreshGrantStateForTests();
    resetQuotaQueryBackoffForTests();
    resetQuotaRecoveryForTests();
    __resetGuardianState();
    for (const id of ["a", "b", "c"]) clearAccountNeedsReauth(id);
    clearCodexUpstreamHealth();
    clearThreadAccountMap();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    // A save that is still repeated ends once this home is no longer the active one, and closes its files.
    await removeTreeAfterBackgroundWork(home);
  });
}

export function poolConfig(accounts = ["a"]): OcxConfig {
  return {
    port: 10100, defaultProvider: "openai", activeCodexAccountId: "a", autoSwitchThreshold: 0,
    providers: { openai: {
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward",
      codexAccountMode: "pool", upstreamWebsocket: false,
    } },
    codexAccounts: accounts.map(id => ({ id, email: id + "@example.test", isMain: false })),
  } as unknown as OcxConfig;
}

/** Send one request through the real handler of a route. */
export const sendTo = (path: string, accounts?: string[], provider: Partial<OcxConfig["providers"][string]> = {}) => {
  const compact = path.endsWith("compact");
  const request = new Request("http://localhost" + path, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(compact ? { model: "gpt-5.5", input: [] } : { model: "gpt-5.5", input: "hello", stream: false }),
  });
  const log = { model: "", provider: "" } as RequestLogContext;
  const config = poolConfig(accounts);
  Object.assign(config.providers.openai!, provider);
  return compact ? handleResponsesCompact(request, config, log) : handleResponses(request, config, log);
};
