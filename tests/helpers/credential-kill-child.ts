/**
 * One OpenCodex process for the kill tests of the credential protocol.
 *
 * Started as a program it runs one login operation from the source tree in `root`, which can be this
 * checkout or an older release. As a preload it only redirects requests, for a complete proxy process.
 * Every request goes to the token server of the test. OCP1_KILL=before-send ends the process with
 * SIGKILL at the moment the request would leave. The file OCP1_KILL_MARKER then says "reached", because Windows
 * reports no signal. It also says "survived" if the process went on.
 *
 * The file OCP1_WAITING appears once the process has found a refresh lock taken: every version then pauses before it
 * looks again, in one of the files named below.
 */
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input as RequestInfo, init);
  if (process.env.OCP1_KILL === "before-send") {
    appendFileSync(process.env.OCP1_KILL_MARKER!, "reached");
    process.kill(process.pid, "SIGKILL");
    appendFileSync(process.env.OCP1_KILL_MARKER!, " survived");
    await new Promise(() => {});
  }
  const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
  headers.set("x-fake-idp-url", url.origin + url.pathname);
  const body = input instanceof Request ? await input.text() : init?.body;
  return realFetch(process.env.OCP1_IDP + url.pathname, {
    method: init?.method ?? (input instanceof Request ? input.method : "GET"), headers, ...(body ? { body } : {}), signal: init?.signal, redirect: "manual",
  });
}) as typeof fetch;

const LOCK_CODE = /(?:refresh-intent|account-store|credential-protocol[\\/]lease)\.ts/;
const waiting = process.env.OCP1_WAITING;
if (waiting) {
  const notice = (): void => { if (!existsSync(waiting) && LOCK_CODE.test(new Error().stack ?? "")) writeFileSync(waiting, ""); };
  const { sleep } = Bun, { setTimeout } = globalThis;
  Bun.sleep = ms => { notice(); return sleep(ms); };
  globalThis.setTimeout = Object.assign((...args: Parameters<typeof setTimeout>) => { notice(); return setTimeout(...args); }, setTimeout);
}

async function run(root: string, operation: string, args: string[]): Promise<unknown> {
  const load = (path: string) => import(join(root, "src", path));
  switch (operation) {
    case "auth": return await (await load("oauth/index.ts")).getValidAccessTokenForAccount(args[0], args[1]);
    // The callers that never ask for a usable account, such as quota probes and web search.
    case "auth-active": return await (await load("oauth/index.ts")).getValidAccessToken(args[0]);
    case "native": return (await (await load("codex/main-account.ts")).getValidMainAccountToken())?.accessToken ?? null;
    case "codex": {
      const { restoreCodexAccountEgressBinding } = await load("codex/account-egress-runtime.ts");
      const { getConfigPath, loadConfig } = await load("config.ts");
      restoreCodexAccountEgressBinding({ config: loadConfig(), configPath: getConfigPath(), degraded: false });
      return (await (await load("codex/account-store.ts")).getValidCodexToken(args[0])).accessToken;
    }
    case "guardian": return await (await load("oauth/token-guardian.ts")).guardianSweep();
    case "recover": return await (await load("oauth/credential-stores.ts")).recoverStoredCredentials();
    // A new login whose access token has expired already.
    case "login": {
      const { saveCredential } = await load("oauth/store.ts");
      return void await saveCredential(args[0], { access: args[2], refresh: args[1], expires: 1, accountId: "user-1" });
    }
    // The refresh from where it takes its lock, for a process that decided earlier to refresh.
    case "locked-refresh": {
      const { OAUTH_PROVIDERS } = await load("oauth/index.ts");
      const { getAccountSet } = await load("oauth/store.ts");
      const account = getAccountSet(args[0]).accounts[0];
      return await (await load("oauth/refresh-lock.ts")).refreshGenericAccountWithLock(args[0], account.id, OAUTH_PROVIDERS[args[0]], account.credential);
    }
    case "codex-login": {
      const { saveCodexAccountCredential } = await load("codex/account-store.ts");
      return void saveCodexAccountCredential("pool-1", { accessToken: args[1], refreshToken: args[0], expiresAt: 1, chatgptAccountId: "org-1" });
    }
    // What its login looks at before it lifts a pause.
    case "codex-pause": return (await load("config.ts")).loadConfig().codexAccountPauseState?.["pool-1"]?.details ?? null;
    default: throw new Error("unknown operation " + operation);
  }
}

if (import.meta.main) {
  const [root, operation, ...args] = process.argv.slice(2);
  let answer: Record<string, unknown>;
  try { answer = { value: await run(root!, operation!, args) }; }
  catch (error) { answer = { error: error instanceof Error ? error.name + ": " + error.message : String(error) }; }
  process.stdout.write("\nRESULT " + JSON.stringify(answer) + "\n", () => process.exit(0));
}
