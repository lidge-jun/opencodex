/**
 * Installing the official `qwencloud` CLI and signing it in, driven from the dashboard.
 *
 * The CLI owns the whole sign-in: OpenCodex asks it for a verification link, the operator approves
 * it on Qwen Cloud's page, and a second CLI process stores the credential. OpenCodex sees neither
 * the credential nor the account behind it.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { didRunOptionalShutdownHooks, registerOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";
import lock from "./qwen-cli-lock.json";
import {
  killQwenCli,
  managedQwenCliEntry,
  managedQwenCliRoot,
  parseQwenCliJson,
  advanceQwenAccountEpoch,
  invalidQwenCliOverride,
  resolveQwenCli,
  runQwenCli,
  scopedQwenCliEnv,
  spawnQwenCli,
  type QwenCli,
} from "./qwen-cli";

const INSTALL_TIMEOUT_MS = 180_000;
const COMMAND_TIMEOUT_MS = 20_000;
/** Qwen Cloud issues five-minute device codes; used when the CLI omits the lifetime. */
const DEFAULT_LOGIN_SECONDS = 300;
const INSTALL_ENV_NAMES = ["BUN_CONFIG_REGISTRY", "NPM_CONFIG_REGISTRY", "npm_config_registry", "BUN_INSTALL_CACHE_DIR"];

export type QwenCliError = "install_failed" | "override_invalid" | "login_start_failed" | "login_failed" | "logout_failed";

export type QwenCliStatus = {
  installed: boolean;
  source?: QwenCli["source"];
  /** Version the dashboard install would download. */
  version: string;
  installing: boolean;
  /** A sign-in link has been requested and not yet received. */
  starting: boolean;
  /** null when the CLI could not say. */
  signedIn: boolean | null;
  pending?: { url: string; expiresAt: number };
  error?: QwenCliError;
};

export type QwenCliInstaller = (cwd: string) => Promise<boolean>;

type Pending = { url: string; expiresAt: number; stop: () => void };

let installing: Promise<void> | null = null;
let starting: Promise<void> | null = null;
let pending: Pending | null = null;
let lastError: QwenCliError | undefined;
/** Bumped by every cancel, so a sign-in still being started knows it was withdrawn. */
let generation = 0;
let installChild: ReturnType<typeof Bun.spawn> | null = null;
let checking: Promise<boolean | null> | null = null;

/** The sign-in poll and the download outlive a request, so a stopping proxy must end them. */
function stopOnShutdown(): void {
  registerOptionalShutdownHook("qwen-cli", () => {
    cancelQwenCliLogin();
    if (installChild) killQwenCli(installChild);
  });
}

/** `bun install` from the shipped lockfile: exact versions, checked integrity, no package scripts. */
const bunInstall: QwenCliInstaller = async cwd => {
  const env = scopedQwenCliEnv();
  for (const name of INSTALL_ENV_NAMES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  env.BUN_BE_BUN = "1";
  const child = Bun.spawn([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  });
  installChild = child;
  stopOnShutdown();
  const timer = setTimeout(() => killQwenCli(child), INSTALL_TIMEOUT_MS);
  try {
    return await child.exited === 0;
  } finally {
    clearTimeout(timer);
    installChild = null;
  }
};

async function install(run: QwenCliInstaller): Promise<void> {
  const root = managedQwenCliRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // A killed proxy leaves its half-built directory behind.
  for (const name of readdirSync(root)) {
    if (name.startsWith("staging-")) rmSync(join(root, name), { recursive: true, force: true });
  }
  // Built aside and swapped in, so an interrupted download never looks installed.
  const staging = mkdtempSync(join(root, "staging-"));
  try {
    writeFileSync(join(staging, "package.json"), lock.manifest);
    writeFileSync(join(staging, "bun.lock"), lock.lockfile);
    if (!await run(staging) || !existsSync(managedQwenCliEntry(staging))) throw new Error("install failed");
    const target = join(root, "cli");
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Starts the managed install in the background; a second call joins the running one. Does nothing
 * when a CLI already resolves, so a working copy is never replaced under a running sign-in.
 */
export function installQwenCli(run: QwenCliInstaller = bunInstall): Promise<void> {
  if (invalidQwenCliOverride()) {
    lastError = "override_invalid";
    return Promise.resolve();
  }
  if (installing) return installing;
  if (resolveQwenCli()) return Promise.resolve();
  lastError = undefined;
  installing = install(run)
    .catch(() => { lastError = "install_failed"; })
    .finally(() => { installing = null; });
  return installing;
}

async function readSignIn(cli: QwenCli): Promise<boolean | null> {
  const result = await runQwenCli(cli, ["auth", "status", "--format", "json"], COMMAND_TIMEOUT_MS).catch(() => null);
  const authenticated = result && parseQwenCliJson(result.stdout)?.authenticated;
  return typeof authenticated === "boolean" ? authenticated : null;
}

/** Several tabs poll at once; they share the CLI process already answering. */
function signedIn(cli: QwenCli): Promise<boolean | null> {
  checking ??= readSignIn(cli).finally(() => { checking = null; });
  return checking;
}

export async function getQwenCliStatus(): Promise<QwenCliStatus> {
  const cli = resolveQwenCli();
  const base = {
    installed: cli !== undefined,
    ...(cli ? { source: cli.source } : {}),
    version: lock.version,
    installing: installing !== null,
    starting: starting !== null,
  };
  const error = lastError ? { error: lastError } : {};
  if (pending) return { ...base, signedIn: false, pending: { url: pending.url, expiresAt: pending.expiresAt }, ...error };
  return { ...base, signedIn: cli && !installing && !starting ? await signedIn(cli) : null, ...error };
}

/** Only Qwen Cloud's own HTTPS pages are ever handed to the dashboard as a link. */
export function qwenVerificationUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    const host = url.hostname;
    return url.protocol === "https:" && !url.username && !url.password
      && (host === "qwencloud.com" || host.endsWith(".qwencloud.com")) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function awaitApproval(cli: QwenCli, url: string, seconds: number): void {
  const { child, dispose } = spawnQwenCli(cli, ["auth", "login", "--complete", "--timeout", String(seconds), "--format", "json"]);
  let cancelled = false;
  const stop = () => { cancelled = true; killQwenCli(child); };
  const current: Pending = { url, expiresAt: Date.now() + seconds * 1000, stop };
  pending = current;
  stopOnShutdown();
  const timer = setTimeout(() => killQwenCli(child), (seconds + 15) * 1000);
  // Read and dropped, so a chatty poll can neither block the CLI on a full pipe nor pile up here.
  void (async () => { for await (const _ of child.stdout) { /* discard */ } })().catch(() => undefined);
  void child.exited.then(code => {
    if (cancelled) return;
    if (code === 0) advanceQwenAccountEpoch();
    else lastError = "login_failed";
  }).finally(() => {
    clearTimeout(timer);
    dispose();
    if (pending === current) pending = null;
  });
}

async function startLogin(requested: number): Promise<void> {
  // Register before `--init-only`. A hook added after init returns is not applied to a sweep
  // that already ran, and that sweep would otherwise still launch `--complete`.
  stopOnShutdown();
  if (didRunOptionalShutdownHooks() || requested !== generation) return;
  const cli = resolveQwenCli();
  if (!cli) { lastError = "login_start_failed"; return; }
  const result = await runQwenCli(cli, ["auth", "login", "--init-only", "--format", "json"], COMMAND_TIMEOUT_MS)
    .catch(() => null);
  const body = result?.exitCode === 0 ? parseQwenCliJson(result.stdout) : null;
  const events = Array.isArray(body?.events) ? body.events as Array<Record<string, unknown> | null> : [];
  const code = events.find(event => event?.event === "device_code");
  const url = qwenVerificationUrl(code?.verification_url);
  if (requested !== generation || didRunOptionalShutdownHooks()) return;
  if (url) {
    const seconds = typeof code?.expires_in === "number" && code.expires_in > 0 ? Math.ceil(code.expires_in) : DEFAULT_LOGIN_SECONDS;
    awaitApproval(cli, url, Math.min(seconds, 900));
  } else if (await signedIn(cli) !== true) {
    lastError = "login_start_failed";
  }
}

/** Obtains a verification link. A link already waiting for approval is kept. */
export async function loginQwenCli(): Promise<void> {
  if (pending) return;
  lastError = undefined;
  starting ??= startLogin(generation)
    .catch(() => { lastError = "login_start_failed"; })
    .finally(() => { starting = null; });
  await starting;
}

export function cancelQwenCliLogin(): void {
  generation += 1;
  pending?.stop();
  pending = null;
  lastError = undefined;
}

export async function logoutQwenCli(): Promise<void> {
  cancelQwenCliLogin();
  // A link still being fetched must finish first, or it could land after the sign-out.
  await starting;
  const cli = resolveQwenCli();
  if (!cli) return;
  const result = await runQwenCli(cli, ["auth", "logout", "--format", "json"], COMMAND_TIMEOUT_MS).catch(() => null);
  if (result?.exitCode !== 0) lastError = "logout_failed";
  else advanceQwenAccountEpoch();
}
