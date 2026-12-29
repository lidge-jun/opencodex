/**
 * The shared half of tests/oauth/credential-protocol-kill*.test.ts: real processes, SIGKILL and a token server that
 * revokes the account when it sees one refresh token twice. Those files are separate because an older version waits
 * 30 seconds for a lock, and all of these waits in one file outlast a CI batch.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeAll, afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { CHATGPT_CREDENTIAL_ISSUER, credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { isCredentialGrantRetired } from "../../src/oauth/credential-protocol/retired";
import { readCredentialRecord } from "../../src/oauth/credential-protocol/wal";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { drainForDowngrade } from "../../src/update/credential-drain.mjs";
import { helperPath, repoRoot } from "./repo-root";

const ENV = ["HOME", "USERPROFILE", "OPENCODEX_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "KIMI_CODE_OAUTH_HOST", "KIMI_OAUTH_HOST",
  "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] as const;
export const PREVIOUS = "v2.100.38";
const jwt = (claims: Record<string, unknown>) => ["{}", JSON.stringify(claims), "s"].map(part => Buffer.from(part).toString("base64url")).join(".");
export const accessFor = (refresh: string) => jwt({ exp: Math.floor(Date.now() / 1000) + 3600, sub: "user-1", jti: "at-of-" + refresh,
  "https://api.openai.com/auth": { chatgpt_account_id: "org-1" } });

/** Hands out each refresh token once. A second use of one revokes the account, as real providers do. */
export class SingleUseIdp {
  readonly used: string[] = [];
  revoked = false;
  /** Answers a request whose token is spent, instead of the new token. */
  failWith: number | undefined;
  /** Answers a request without a refresh token. */
  other: (path: string) => Response | Promise<Response> = () => Response.json({ error: "not_found" }, { status: 404 });
  /** Changes the answer of a finished exchange. */
  shape: (answer: Record<string, unknown>) => Record<string, unknown> = answer => answer;
  /** Runs when a request has arrived and its token is spent, before the answer. */
  beforeAnswer: () => unknown = () => {};
  #arrived = Promise.withResolvers<void>();
  readonly server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 0,
    fetch: async request => {
      const body = await request.text();
      let token = new URLSearchParams(body).get("refresh_token");
      if (!token) { try { token = (JSON.parse(body) as { refresh_token?: string }).refresh_token ?? null; } catch { /* not a token request */ } }
      if (!token) return await this.other(new URL(request.url).pathname);
      if (this.used.includes(token)) this.revoked = true;
      this.used.push(token);
      // GitHub's single-use tokens have a prefix, and only those are refreshed.
      const next = (token.startsWith("ghr_") ? "ghr_" : "rt-") + this.used.length;
      const answer = this.revoked ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : Response.json(this.shape({ access_token: accessFor(next), refresh_token: next, expires_in: 3600, scope: "kimi-code", token_type: "Bearer" }));
      this.#arrived.resolve();
      await this.beforeAnswer();
      return this.failWith === undefined ? answer : Response.json({ error: "unavailable" }, { status: this.failWith });
    },
  });
  arrived(): Promise<void> { return this.#arrived.promise; }
  get url(): string { return "http://127.0.0.1:" + this.server.port; }
}

export let tmp = "", home = "", codexHome = "";
export let idp: SingleUseIdp;
const saved = new Map<string, string | undefined>();
export const children = new Set<Bun.Subprocess<"ignore", "pipe", "pipe">>();
/** What still keeps a store from being written. A test that fails first leaves these to the teardown. */
const blocks = new Set<() => void>();
function blocking(end: () => void): () => void {
  const release = () => { if (blocks.delete(release)) end(); };
  blocks.add(release);
  return release;
}

/** The published source of the last release without the protocol. Null when this checkout has no tag for it. */
export let previousRoot: string | null = null;
let previousTemp = "";
export const hasPrevious = spawnSync("git", ["rev-parse", "--verify", "--quiet", PREVIOUS + "^{commit}"], { cwd: repoRoot() }).status === 0;

/**
 * Every file that imports this calls it once. The module itself is loaded once for all files of a process. The caller
 * passes the removal of the home, because scripts/ci/windows-test-set.ts reads only the test file, and these files
 * belong to the Windows release set.
 */
export function setUpKillTests(removeHome: (path: string) => Promise<void>): void {
  setDefaultTimeout(120_000);
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "ocp1-kill-"));
    home = join(tmp, "ocx");
    codexHome = join(tmp, "codex");
    for (const key of ENV) { saved.set(key, process.env[key]); delete process.env[key]; }
    Object.assign(process.env, { HOME: tmp, USERPROFILE: tmp, OPENCODEX_HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: join(tmp, ".claude") });
    for (const directory of [home, codexHome]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "config.json"), JSON.stringify({ port: 10100, defaultProvider: "openai", tokenGuardian: { enabled: true },
      providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", refreshPolicy: "proactive" } },
      codexAccounts: [{ id: "pool-1", email: "", isMain: false }] }));
    idp = new SingleUseIdp();
  });
  afterEach(async () => {
    for (const child of children) { child.kill("SIGKILL"); await child.exited; }
    children.clear();
    for (const release of blocks) release();
    await idp.server.stop(true);
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await removeHome(tmp);
  });
  beforeAll(() => {
    if (!hasPrevious) return;
    previousTemp = mkdtempSync(join(tmpdir(), "ocp1-previous-"));
    const archive = spawnSync("git", ["archive", "--format=tar", PREVIOUS, "src", "bin", "package.json", "tsconfig.json"], { cwd: repoRoot(), maxBuffer: 1 << 30 });
    expect(archive.status, archive.error?.message || archive.stderr?.toString().trim()).toBe(0);
    const unpacked = Bun.spawnSync(["tar", "-xf", "-"], { cwd: previousTemp, stdin: archive.stdout, stdout: "ignore", stderr: "pipe" });
    expect(unpacked.exitCode, unpacked.stderr.toString().trim()).toBe(0);
    symlinkSync(join(repoRoot(), "node_modules"), join(previousTemp, "node_modules"), "junction");
    previousRoot = previousTemp;
  });
  afterAll(() => { if (previousTemp) rmSync(previousTemp, { recursive: true, force: true }); });
}

export function start(args: string[], options: { root?: string; env?: Record<string, string> } = {}) {
  const waiting = join(tmp, "waiting-" + crypto.randomUUID());
  const child = Bun.spawn([process.execPath, "--no-env-file", helperPath("credential-kill-child.ts"), options.root ?? repoRoot(), ...args], {
    cwd: tmp, env: { ...process.env, OCP1_IDP: idp.url, OCP1_WAITING: waiting, ...options.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  children.add(child);
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return {
    child,
    async result(): Promise<{ value?: unknown; error?: string }> {
      const [stdout, stderr] = await output;
      await child.exited;
      const line = stdout.split("\n").find(entry => entry.startsWith("RESULT "));
      if (!line) throw new Error("the child gave no result: " + stderr.slice(-2_000));
      return JSON.parse(line.slice(7));
    },
    /** Until the process has found a refresh lock taken. It is still running then. */
    async waits(): Promise<void> {
      await until(() => existsSync(waiting) || child.exitCode !== null, "the process waits for a refresh lock");
      expect([existsSync(waiting), child.exitCode]).toEqual([true, null]);
    },
    async kill(): Promise<void> { child.kill("SIGKILL"); await child.exited; },
  };
}
export const operate = (args: string[], root?: string) => start(args, { root }).result();

export async function until(condition: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + 30_000; !condition(); await Bun.sleep(10)) {
    if (Date.now() > deadline) throw new Error("timed out waiting until " + what);
  }
}

export interface Login {
  issuer: string;
  /** Refresh this login in a process. */
  refresh: string[];
  seed(): Promise<void>;
  stored(): string | undefined;
  asksForLogin(): boolean;
  /** Keep the store from being written, and return the release. */
  block(): () => void;
}

export function blockAuthStore(): () => void {
  const path = join(home, "auth.store.lock");
  writeFileSync(path, JSON.stringify({ version: 1, ownerId: "test", pid: process.pid, createdAt: Date.now() }) + "\n", { flag: "wx" });
  // Another process takes this lock over when it looks 30 seconds old.
  const beat = setInterval(() => utimesSync(path, new Date(), new Date()), 1_000);
  return blocking(() => { clearInterval(beat); rmSync(path, { force: true }); });
}
export function blockDatabase(name: string, begin: string): () => void {
  const database = new Database(join(home, name), { create: true });
  database.exec("PRAGMA busy_timeout=5000; " + begin);
  return blocking(() => { try { database.exec("ROLLBACK"); } finally { database.close(); } });
}
export const expired = { access: jwt({ exp: 1 }), refresh: "rt-a", expires: 1 };
/** The account as an older version reads it. */
export const storedAuth = (provider: string) => JSON.parse(readFileSync(join(home, "auth.json"), "utf8"))[provider].accounts[0];
export const authRow = (provider: string) => getAccountSet(provider)?.accounts[0];
export const codexCredential = { accessToken: expired.access, refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" };

export const kimi: Login = {
  issuer: credentialProviderPolicy("kimi").issuer,
  refresh: ["auth-active", "kimi"],
  async seed() { await saveCredential("kimi", { ...expired, accountId: "user-1" }); },
  stored: () => authRow("kimi")?.credential.refresh,
  asksForLogin: () => authRow("kimi")?.needsReauth === true,
  block: blockAuthStore,
};
export const pool: Login = {
  issuer: CHATGPT_CREDENTIAL_ISSUER,
  refresh: ["codex", "pool-1"],
  async seed() { saveCodexAccountCredential("pool-1", codexCredential); },
  stored: () => readCodexAccountRecord("pool-1")?.credential?.refreshToken,
  asksForLogin: () => { const record = readCodexAccountRecord("pool-1"); return record?.lastCodexValidationStatus === "failed" && record.lastCodexValidationTerminal === true; },
  block: () => blockDatabase("config-mutation.sqlite", "BEGIN IMMEDIATE"),
};
export const nativeAuth = () => JSON.parse(readFileSync(join(codexHome, "auth.json"), "utf8")) as { tokens: Record<string, string> };
export const recordOf = (login: Login) => {
  const read = readCredentialRecord(credentialGrant(login.issuer, "rt-a"));
  return read.kind === "record" ? read.record.state : read.kind;
};
export const retired = (login: Login) => isCredentialGrantRetired(credentialGrant(login.issuer, "rt-a"));

/** Kill one refresh right after a step of the protocol. */
export async function killAfter(step: 5 | 6 | 7, login: Login): Promise<void> {
  if (step === 5) {
    const marker = join(tmp, "killed-before-send");
    const run = start(login.refresh, { env: { OCP1_KILL: "before-send", OCP1_KILL_MARKER: marker } });
    await expect(run.result()).rejects.toThrow("the child gave no result");
    // A child that failed earlier or went on would show here, also on Windows, which has no signals to report.
    expect(readFileSync(marker, "utf8")).toBe("reached");
    if (process.platform === "win32") expect(run.child.exitCode).not.toBe(0);
    else expect(run.child.signalCode).toBe("SIGKILL");
    expect(recordOf(login)).toBe("dispatched");
    expect(idp.used).toEqual([]);
    return;
  }
  if (step === 6) {
    idp.beforeAnswer = () => new Promise(() => {});
    const run = start(login.refresh);
    await idp.arrived();
    await run.kill();
    expect(recordOf(login)).toBe("dispatched");
    expect(idp.used).toEqual(["rt-a"]);
    return;
  }
  let release: (() => void) | undefined;
  idp.beforeAnswer = () => { release ??= login.block(); };
  const run = start(login.refresh);
  // The refresh token is recorded first and the complete answer right after it. A kill in between has its own test.
  await until(() => {
    const read = readCredentialRecord(credentialGrant(login.issuer, "rt-a"));
    return read.kind === "record" && read.record.next?.partial === false;
  }, "the complete answer is recorded");
  await run.kill();
  release!();
  idp.beforeAnswer = () => {};
  expect(login.stored()).toBe("rt-a");
  expect(idp.used).toEqual(["rt-a"]);
}

/** End a killed refresh by the drain, or by the next start. */
export const end = async (withDrain: boolean) => {
  if (withDrain) expect(drainForDowngrade({ home, codexHome, bun: () => process.execPath, say: () => {} })).toBeNull();
  else expect((await operate(["recover"])).error).toBeUndefined();
};
export const recordFor = (provider: string, token: string) => readCredentialRecord(credentialGrant(credentialProviderPolicy(provider).issuer, token));
