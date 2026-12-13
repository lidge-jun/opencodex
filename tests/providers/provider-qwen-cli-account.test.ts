import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { saveConfig } from "../../src/config";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { managedQwenCliEntry, QWENCLOUD_BIN_ENV } from "../../src/providers/quota/qwen-cli";
import {
  cancelQwenCliLogin,
  getQwenCliStatus,
  installQwenCli,
  loginQwenCli,
  logoutQwenCli,
  qwenVerificationUrl,
} from "../../src/providers/quota/qwen-cli-account";
import lock from "../../src/providers/quota/qwen-cli-lock.json";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { managementFetch } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousBin = process.env[QWENCLOUD_BIN_ENV];
const previousHome = process.env.OPENCODEX_HOME;
let home = "";
let codexHome: IsolatedCodexHome | null = null;

beforeEach(() => {
  codexHome = installIsolatedCodexHome("ocx-qwen-cli-codex-");
  home = mkdtempSync(join(tmpdir(), "ocx-qwen-cli-"));
  process.env.OPENCODEX_HOME = home;
  process.env[QWENCLOUD_BIN_ENV] = join(home, "qwencloud");
});

afterEach(() => {
  cancelQwenCliLogin();
  resetOptionalShutdownHooksForTests();
  if (previousBin === undefined) delete process.env[QWENCLOUD_BIN_ENV];
  else process.env[QWENCLOUD_BIN_ENV] = previousBin;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  codexHome?.restore();
  codexHome = null;
  removeTreeWithRetry(home);
});

const LINK = "https://account.qwencloud.com/sso/approve?code=synthetic";

/** A stand-in CLI: `--complete` waits for the `approve` file, and signing in creates `session`. */
function installStubCli(link = LINK): void {
  const bin = join(home, "qwencloud");
  writeFileSync(bin, `#!/bin/sh
case "$1 $2 $3" in
  "auth status --format")
    if [ -f '${home}/session' ]; then echo '{"authenticated":true}'; else echo '{"authenticated":false}'; exit 2; fi ;;
  "auth login --init-only")
    echo '{"events":[{"event":"device_code","verification_url":"${link}","expires_in":300}]}' ;;
  "auth login --complete")
    while [ ! -f '${home}/approve' ]; do sleep 0.05; done; : > '${home}/session' ;;
  "auth logout --format") rm -f '${home}/session' ;;
  *) exit 1 ;;
esac
`);
  chmodSync(bin, 0o755);
}

async function until(done: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!await done()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await Bun.sleep(20);
  }
}

describe("Qwen CLI verification link", () => {
  test("accepts only Qwen Cloud's own HTTPS pages", () => {
    expect(qwenVerificationUrl(LINK)).toBe(LINK);
    for (const bad of [
      "http://account.qwencloud.com/x",
      "https://account.qwencloud.com.evil.test/x",
      "https://evilqwencloud.com/x",
      `https://${"someone"}@account.qwencloud.com/x`,
      "javascript:alert(1)",
      undefined,
    ]) expect(qwenVerificationUrl(bad)).toBeUndefined();
  });
});

describe("Qwen CLI managed install", () => {
  test("installs from the pinned lockfile and only then counts as installed", async () => {
    const savedPath = process.env.PATH;
    process.env.PATH = home;
    delete process.env[QWENCLOUD_BIN_ENV];
    try {
      await installQwenCli(async cwd => {
        expect(readFileSync(join(cwd, "bun.lock"), "utf8")).toBe(lock.lockfile);
        expect(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).dependencies)
          .toEqual({ "@qwencloud/qwencloud-cli": lock.version });
        const entry = managedQwenCliEntry(cwd);
        mkdirSync(dirname(entry), { recursive: true });
        writeFileSync(entry, "console.log(JSON.stringify({ authenticated: false }))");
        return true;
      });
      expect(existsSync(managedQwenCliEntry())).toBe(true);
      expect(await getQwenCliStatus()).not.toHaveProperty("error");
    } finally {
      process.env.PATH = savedPath;
    }
  });

  test.skipIf(process.platform === "win32")("never replaces a CLI that already resolves", async () => {
    writeFileSync(join(home, "qwencloud"), "#!/bin/sh\n", { mode: 0o755 });
    let ran = false;
    await installQwenCli(async () => { ran = true; return true; });
    expect(ran).toBe(false);
  });

  test("a failed download leaves nothing behind", async () => {
    const savedPath = process.env.PATH;
    process.env.PATH = home;
    delete process.env[QWENCLOUD_BIN_ENV];
    try {
      await installQwenCli(async () => false);
      expect(existsSync(managedQwenCliEntry())).toBe(false);
      expect((await getQwenCliStatus()).error).toBe("install_failed");
    } finally {
      process.env.PATH = savedPath;
    }
  });

  test("an unusable override is reported and not replaced by a download", async () => {
    process.env[QWENCLOUD_BIN_ENV] = join(home, "missing");
    let ran = false;
    await installQwenCli(async () => { ran = true; return true; });
    expect(ran).toBe(false);
    expect((await getQwenCliStatus()).error).toBe("override_invalid");
    expect(existsSync(managedQwenCliEntry())).toBe(false);
  });
});

// The stand-in CLI is a shell script, which Windows cannot execute.
describe.skipIf(process.platform === "win32")("Qwen CLI sign-in", () => {
  test("hands out the link, finishes after approval, and signs out", async () => {
    installStubCli();
    expect(await getQwenCliStatus()).toMatchObject({ installed: true, signedIn: false });
    await loginQwenCli();
    expect((await getQwenCliStatus()).pending?.url).toBe(LINK);
    writeFileSync(join(home, "approve"), "");
    await until(async () => (await getQwenCliStatus()).signedIn === true);
    expect(await getQwenCliStatus()).not.toHaveProperty("pending");
    await logoutQwenCli();
    expect((await getQwenCliStatus()).signedIn).toBe(false);
  });

  test("cancelling drops the link without reporting a failure", async () => {
    installStubCli();
    await loginQwenCli();
    cancelQwenCliLogin();
    await Bun.sleep(50);
    expect(await getQwenCliStatus()).not.toHaveProperty("pending");
    expect(await getQwenCliStatus()).not.toHaveProperty("error");
  });

  test("a shutdown during the first sign-in does not start approval", async () => {
    const bin = join(home, "qwencloud");
    writeFileSync(bin, `#!/bin/sh
case "$1 $2 $3" in
  "auth login --init-only")
    : > '${home}/started'
    while [ ! -f '${home}/go' ]; do sleep 0.05; done
    echo '{"events":[{"event":"device_code","verification_url":"${LINK}","expires_in":300}]}' ;;
  *) exit 1 ;;
esac
`);
    chmodSync(bin, 0o755);
    const pending = loginQwenCli();
    await until(async () => existsSync(join(home, "started")));
    await runOptionalShutdownHooks();
    writeFileSync(join(home, "go"), "");
    await pending;
    expect(await getQwenCliStatus()).not.toHaveProperty("pending");
  });

  test("a sign-out while the link is still being fetched wins", async () => {
    installStubCli();
    const starting = loginQwenCli();
    await logoutQwenCli();
    await starting;
    expect(await getQwenCliStatus()).not.toHaveProperty("pending");
  });

  test("never shows a link that leaves Qwen Cloud", async () => {
    installStubCli("https://evil.test/approve");
    await loginQwenCli();
    expect(await getQwenCliStatus()).toMatchObject({ error: "login_start_failed" });
    expect(await getQwenCliStatus()).not.toHaveProperty("pending");
  });

  test("the management route drives the same flow and rejects unknown actions", async () => {
    installStubCli();
    saveConfig({ port: 0, hostname: "127.0.0.1", providers: {} } as unknown as OcxConfig);
    const server = startServer(0);
    try {
      const endpoint = new URL("/api/qwen-cloud/cli", server.url);
      const post = (action: string) => managementFetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }),
      });
      const started = await post("login");
      expect(started.status).toBe(202);
      expect(await started.json()).toMatchObject({ starting: true });
      await until(async () => (await (await managementFetch(endpoint)).json() as { pending?: unknown }).pending !== undefined);
      expect(await (await post("cancel")).json()).not.toHaveProperty("pending");
      expect((await post("shell")).status).toBe(400);
      expect((await fetch(endpoint)).status).toBe(401);
    } finally {
      await server.stop(true);
    }
  });
});
