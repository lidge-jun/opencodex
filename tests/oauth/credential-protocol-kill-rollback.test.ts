/** The kill table of the credential protocol: the drain, and what 2.100.38 does after it. */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readCodexAccountRecord } from "../../src/codex/account-store";
import { trustedWindowsSystemDirectory } from "../../src/service/desktop-supervision.mjs";
import { drainForDowngrade } from "../../src/update/credential-drain.mjs";
import { helperPath, repoPath } from "../helpers/repo-root";
import { accessFor, authRow, blockDatabase, children, codexHome, expired, hasPrevious, home, idp, killAfter, kimi, type Login, nativeAuth, operate, pool, PREVIOUS, previousRoot, recordOf, setUpKillTests, start, storedAuth, tmp, until } from "../helpers/credential-kill-harness";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

setUpKillTests(removeTreeAfterBackgroundWork);

// Here and not in the helper, where the case roster cannot count the rows.
const LOGINS = [["an auth.json login", kimi], ["a Codex pool login", pool]] as const;

describe("going back to an older version after a kill", () => {
  const drain = () => {
    const lines: string[] = [];
    return { refused: drainForDowngrade({ home, codexHome, bun: () => process.execPath, say: line => lines.push(line) }), output: lines.join("\n") };
  };
  const config = () => JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { pausedCodexAccountIds?: string[] };
  /** The older version asks for the token of an auth.json login, with and without naming the account. */
  async function olderVersionTries(): Promise<{ value?: unknown; error?: string }[]> {
    if (!hasPrevious) return [];
    const results = [];
    for (const operation of [["auth-active", "kimi"], ["auth", "kimi", authRow("kimi")!.id]]) results.push(await operate(operation, previousRoot!));
    return results;
  }
  /** What the older version does with a Codex pool account by itself: its background refresh, requests and quota reads. */
  async function olderProxyRuns(): Promise<void> {
    await operate(["guardian"], previousRoot!);
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const { port } = probe;
    await probe.stop(true);
    const proxy = Bun.spawn([process.execPath, "--no-env-file", "--preload", helperPath("credential-kill-child.ts"),
      join(previousRoot!, "src", "cli", "index.ts"), "start", "--port", String(port)], {
      cwd: tmp, env: { ...process.env, OCP1_IDP: idp.url }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    children.add(proxy);
    const output = Promise.all([new Response(proxy.stdout).text(), new Response(proxy.stderr).text()]);
    const base = "http://127.0.0.1:" + port;
    for (const deadline = Date.now() + 40_000; ; await Bun.sleep(100)) {
      if (await fetch(base + "/healthz", { signal: AbortSignal.timeout(5_000) }).then(response => response.ok, () => false)) break;
      if (Date.now() <= deadline && proxy.exitCode === null) continue;
      proxy.kill("SIGKILL");
      throw new Error("the older proxy did not start: " + (await output).join("\n").slice(-4_000));
    }
    const headers = { "content-type": "application/json", "x-opencodex-api-key": readFileSync(join(home, "admin-api-token"), "utf8").trim() };
    const accounts = await fetch(base + "/api/codex-auth/accounts?refresh=1", { headers });
    expect(accounts.status).toBe(200);
    await fetch(base + "/v1/responses", { method: "POST", headers, body: JSON.stringify({ model: "gpt-5.5", input: "hi", stream: false }) });
    await Bun.sleep(1_000);
    proxy.kill("SIGKILL");
    await proxy.exited;
  }

  test.each([[5, 0], [6, 1]] as const)("after step %i an auth.json login is blocked", async (step, sends) => {
    await kimi.seed();
    await killAfter(step, kimi);
    const { refused, output } = drain();
    expect(refused).toBeNull();
    expect(output).toContain("kimi");
    expect(output).not.toContain("rt-a");
    expect(storedAuth("kimi")).toMatchObject({ needsReauth: true, paused: true, credential: { refresh: "rt-a" } });
    expect(recordOf(kimi)).toBe("unknown");
    for (const result of await olderVersionTries()) expect(result.error).toBeDefined();
    expect(idp.used).toHaveLength(sends);
    expect(idp.revoked).toBe(false);
  });

  test.each([[5, 0], [6, 1]] as const)("after step %i a Codex pool login is blocked", async (step, sends) => {
    await pool.seed();
    await killAfter(step, pool);
    expect(drain().refused).toBeNull();
    expect(readCodexAccountRecord("pool-1")).toMatchObject({ lastCodexValidationStatus: "failed", lastCodexValidationTerminal: true });
    expect(config().pausedCodexAccountIds).toEqual(["pool-1"]);
    if (hasPrevious) {
      await olderProxyRuns();
      // Straight to the function that sends the token, for the callers that look at no mark. It waits for the
      // lock of this token until its own limit of 30 seconds and gives up.
      const started = Date.now();
      expect((await operate(["codex", "pool-1"], previousRoot!)).error).toBeDefined();
      expect(Date.now() - started).toBeGreaterThan(25_000);
    }
    expect(idp.used).toHaveLength(sends);
    expect(idp.revoked).toBe(false);
  });

  test.skipIf(!hasPrevious)("without the drain the same use of " + PREVIOUS + " sends both tokens", async () => {
    await kimi.seed();
    await pool.seed();
    await olderVersionTries();
    expect(idp.used).toEqual(["rt-a"]);
    idp.used.length = 0;
    await olderProxyRuns();
    expect(idp.used).toContain("rt-a");
  });

  test.each(LOGINS)("after step 7 %s has the new token", async (_name, login) => {
    await login.seed();
    await killAfter(7, login);
    expect(drain()).toEqual({ refused: null, output: "opencodex: finished 1 interrupted login refresh before the version change." });
    expect(login.stored()).toBe("rt-1");
    expect(login.asksForLogin()).toBe(false);
    expect(recordOf(login)).toBe("absent");
    expect(existsSync(join(home, "credential-drain-journal.json"))).toBe(false);
    if (login === kimi) for (const result of await olderVersionTries()) expect(result.error).toBeUndefined();
    expect(idp.used).toEqual(["rt-a"]);
  });

  const nativeText = (refresh: string) => JSON.stringify({ auth_mode: "chatgpt",
    tokens: { id_token: accessFor("id"), access_token: expired.access, refresh_token: refresh, account_id: "org-1" }, last_refresh: "2026-01-01T00:00:00Z" });
  const native: Login = { ...pool, refresh: ["native"], stored: () => nativeAuth().tokens.refresh_token,
    // The native login is written under its own fence, so stop the process where it retires the token instead.
    block: () => blockDatabase("local-credential-publication.sqlite", "BEGIN EXCLUSIVE") };

  const initial = nativeText("rt-a").replace("{", '{"note":"\uFFFD",');
  const recoded = Buffer.from(initial.replace("\uFFFD", "\xff"), "latin1");
  async function drainDuringEdit(hook: string) {
    const path = join(codexHome, "auth.json");
    writeFileSync(path, initial);
    await killAfter(7, native);
    const preload = join(tmp, "codex-writes.mjs");
    writeFileSync(preload, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
      const path = ${JSON.stringify(path)};
      ${hook}
      syncBuiltinESMExports();`);
    const run = Bun.spawnSync([process.execPath, "--no-env-file", "--preload", preload, repoPath("src/oauth/credential-protocol/drain.mjs"), home, codexHome,
      ...(process.platform === "win32" ? [trustedWindowsSystemDirectory()] : [])], { cwd: tmp, stdout: "pipe", stderr: "pipe" });
    return JSON.parse(run.stdout.toString());
  }

  test("a temporary edit between native login reads is never copied into the recovered login", async () => {
    const result = await drainDuringEdit(`
      const read = fs.readFileSync;
      let original;
      fs.readFileSync = (file, ...args) => {
        const value = read(file, ...args);
        if (file === path && original === undefined && fs.existsSync(${JSON.stringify(join(home, "auth.store.lock"))})) {
          original = value;
          fs.writeFileSync(path, value.toString().replace("\uFFFD", "temporary"));
        } else if (original && file === ${JSON.stringify(join(home, "config.json"))}) {
          fs.writeFileSync(path, original);
          original = null;
        }
        return value;
      };`);
    expect(result.status).toBe("drained");
    expect(nativeAuth()).toMatchObject({ note: "\uFFFD", tokens: { refresh_token: "rt-1" } });
  });

  test.each([
    ["signs in", Buffer.from(nativeText("rt-login"))], ["signs out", null], ["changes the encoding", recoded],
  ] as const)("a Codex that %s while the files are written keeps its own result", async (_name, written) => {
    const path = join(codexHome, "auth.json"), now = () => existsSync(path) ? readFileSync(path) : null;
    const result = await drainDuringEdit(`
      const real = fs.closeSync, bytes = ${JSON.stringify(written?.toString("base64") ?? null)};
      let done = false;
      fs.closeSync = fd => {
        real(fd);
        if (done || !fs.readdirSync(${JSON.stringify(codexHome)}).some(name => name.endsWith(".tmp"))) return;
        done = true;
        if (bytes === null) fs.unlinkSync(path); else fs.writeFileSync(path, Buffer.from(bytes, "base64"));
      };`);
    expect(now()).toEqual(written);
    expect(result).toMatchObject({ status: "recovery_required", reason: "login-busy" });
    expect(recordOf(native)).toBe("rotated");
    if (written === recoded) return;
    expect(drain().refused).toBeNull();
    expect(now()).toEqual(written);
  });

  test.each([[5, "refused"], [6, "refused"], [7, "saved"]] as const)("after step %i the native login is %s", async (step, outcome) => {
    writeFileSync(join(codexHome, "auth.json"), nativeText("rt-a"));
    const before = readFileSync(join(codexHome, "auth.json"), "utf8");
    await killAfter(step, native);
    const { refused } = drain();
    if (outcome === "refused") {
      expect(refused).toContain("recovery_required");
      expect(refused).toContain("codex login");
      expect(readFileSync(join(codexHome, "auth.json"), "utf8")).toBe(before);
      expect(recordOf(native)).toBe("dispatched");
    } else {
      expect(refused).toBeNull();
      expect(nativeAuth().tokens.refresh_token).toBe("rt-1");
      expect(recordOf(native)).toBe("absent");
    }
    expect(idp.used).toEqual(step === 5 ? [] : ["rt-a"]);
  });

  test("the records of the kill are the only files that hold a token besides the stores", async () => {
    await kimi.seed();
    await killAfter(7, kimi);
    drain();
    const holding = readdirSync(home).filter(name => { try { return readFileSync(join(home, name), "utf8").includes("rt-1"); } catch { return false; } });
    expect(holding).toEqual(["auth.json"]);
    expect(readdirSync(join(home, "credential-wal"))).toEqual([]);
  });
});
