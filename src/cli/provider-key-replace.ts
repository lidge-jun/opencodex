/** `ocx provider edit <name> --api-key-stdin`: replace the active API key of a running provider. */
import { isValidProviderName } from "../config/provider-name";
import { serializeManagementJson } from "./json-input";
import {
  CliUsageError, RuntimeApiError, printData, readSecretBytes, runtimeBaseUrl, runtimeRequest, takeFlag,
  type RuntimeApiDeps,
} from "./runtime-api";

export const API_KEY_STDIN_FLAG = "--api-key-stdin";
/** Room for a pasted Google service account document, which the key endpoint also accepts. */
const MAX_KEY_BYTES = 64 * 1024;
const KEYS_PATH = "/api/providers/keys";
/** Environment, keychain and stored-credential references, which the proxy resolves when it sends. */
const REFERENCE = /^(?:\$|keychain:|gcp-sa:)/;

interface KeyList { activeId: string | null; enabled: ReadonlySet<string>; paused: ReadonlySet<string>; labels: ReadonlyMap<string, string> }

/** Why a run exits 1. The text says what is saved now and what to do next. */
const PROBLEMS = {
  key_paused: "The same key is already stored and paused, so it was not activated and the previous key was kept.",
  not_active: "The target lists another key as active. It may be the same key under another id, or a change made at the same time.",
  active_unknown: "The new key is stored, but the target did not confirm which key is active.",
  previous_unknown: "The new key is active, but the target could not say which key was active before. An old key may still be stored.",
  previous_not_removed: "The new key is active, but the previous key is still stored.",
} as const;

/** True when any spelling of the option is present, so its arguments never reach an echoing parser. */
export function wantsProviderKeyReplacement(argv: readonly string[]): boolean {
  return argv.some(arg => arg === API_KEY_STDIN_FLAG || arg.startsWith(`${API_KEY_STDIN_FLAG}=`));
}

async function readKey(deps: RuntimeApiDeps): Promise<string> {
  const input = deps.stdinImpl ?? process.stdin;
  if (input.isTTY) throw new CliUsageError(`${API_KEY_STDIN_FLAG} requires the key on piped stdin`);
  let bytes: Uint8Array | undefined;
  try {
    try { bytes = await readSecretBytes({ ...deps, stdinTimeoutMs: deps.stdinTimeoutMs ?? 30_000 }, "API key", MAX_KEY_BYTES); }
    catch (error) {
      if (error instanceof CliUsageError) throw error;
      throw new CliUsageError("Unable to read the API key from stdin");
    }
    let key: string;
    try { key = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim(); }
    catch { throw new CliUsageError("API key input must be valid UTF-8"); }
    if (!key) throw new CliUsageError("API key input was empty");
    if (key.startsWith("{")) {
      // The endpoint splits several credential documents into several keys, and then "the" new key is ambiguous.
      try { JSON.parse(key); }
      catch { throw new CliUsageError("Credential JSON must be one complete document"); }
    } else if (/[\x00-\x1f\x7f]/.test(key)) {
      throw new CliUsageError("API key input must be a single line without control characters");
    } else if (REFERENCE.test(key)) {
      // A reference that does not resolve would be stored and activated, and then the working key deleted.
      throw new CliUsageError("API key input must be the key itself. Add a reference with ocx account add-key, which keeps the current key");
    }
    return key;
  } finally {
    bytes?.fill(0);
    input.pause();
  }
}

function field(value: unknown, name: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, name)
    ? (value as Record<string, unknown>)[name] : undefined;
}

/** Key ids reach the output, so an id that is malformed or carries the key itself is refused. */
function keyId(value: unknown, key: string): string {
  if (typeof value !== "string" || !value || value.length > 256 || value.includes(key)) throw new Error("Invalid API key response");
  return value;
}

function keyList(value: unknown, key: string): KeyList {
  const active = field(value, "activeId"), rows = field(value, "keys");
  if (!Array.isArray(rows)) throw new Error("Invalid API key response");
  const ids = (paused: boolean) => new Set(rows
    .filter(row => (field(row, "disabled") === true) === paused).map(row => keyId(field(row, "id"), key)));
  const labels = new Map(rows.flatMap(row => {
    const label = field(row, "label");
    return typeof label === "string" ? [[keyId(field(row, "id"), key), label] as const] : [];
  }));
  return { activeId: active === null ? null : keyId(active, key), enabled: ids(false), paused: ids(true), labels };
}

/**
 * The provider PATCH refuses keys, so this uses the key pool endpoints. Adding a key activates it, except
 * when the same key is stored and paused. The previous key is removed only after a read shows the new
 * one active, and a last read covers a change made in between. Other keys stay.
 */
export async function replaceProviderKey(argv: readonly string[], deps: RuntimeApiDeps): Promise<number> {
  const args = [...argv];
  // Fixed messages from here on: a key typed as an argument must not be echoed.
  if (args.some(arg => arg.startsWith(`${API_KEY_STDIN_FLAG}=`))) {
    throw new CliUsageError(`${API_KEY_STDIN_FLAG} takes no value. The key is read only from piped stdin`);
  }
  takeFlag(args, API_KEY_STDIN_FLAG);
  const wantsJson = takeFlag(args, "--json");
  const name = args.shift()?.trim();
  if (args.length) {
    throw new CliUsageError(`${API_KEY_STDIN_FLAG} cannot be combined with other options or arguments except --json. Save other edits separately`);
  }
  if (!name || !isValidProviderName(name)) throw new CliUsageError("A valid provider name is required");
  const key = await readKey(deps);
  const pinned = { ...deps, baseUrl: await runtimeBaseUrl(deps) };
  const send = (method: string, path: string, body?: unknown) => runtimeRequest(path, {
    method, redirect: "error", ...(body === undefined ? {} : { body: serializeManagementJson(body) }),
  }, pinned);
  const query = `?name=${encodeURIComponent(name)}`;
  const read = async () => keyList(await send("GET", `${KEYS_PATH}${query}`), key);
  /** After the first write, a failed read is a result to report instead of an error. */
  const readBack = () => read().catch(() => null);

  const before = await read();
  const remove = (id: string) => send("DELETE", `${KEYS_PATH}${query}&id=${encodeURIComponent(id)}`);
  let added: unknown;
  try {
    added = await send("POST", KEYS_PATH, { name, key });
  } catch (error) {
    if (!(error instanceof RuntimeApiError) || error.status !== 400) throw error;
    throw new CliUsageError(`The target refused this key. Check the key, and that the provider uses API-key authentication. Then check the stored keys with: ocx account list ${name}`);
  }
  const id = keyId(field(added, "id"), key);
  let now = await readBack();
  if (now && now.activeId === null && now.enabled.has(id)) {
    // The key was stored before as a keychain reference. The proxy now uses the piped key, but the row
    // still holds the reference, which may no longer resolve. Store the row again from the piped key,
    // which stays in use throughout. Activating the reference instead could lose a working key.
    const label = now.labels.get(id);
    try {
      await remove(id);
      await send("POST", KEYS_PATH, { name, key, ...(label ? { label } : {}) });
    } catch { /* The next read decides. */ }
    now = await readBack();
  }
  const previous = before.activeId === id ? null : before.activeId;
  let removed = false;
  if (now?.activeId === id && previous !== null) {
    try {
      await remove(previous);
      removed = true;
    } catch (error) {
      // Already gone is the outcome this step wants.
      removed = error instanceof RuntimeApiError && error.status === 404;
    }
    now = await readBack();
    // The list is better evidence than the reply, which can be lost after the removal is saved.
    if (now) removed = !now.enabled.has(previous) && !now.paused.has(previous);
  }

  const active = now === null || (now.activeId === null && !now.paused.has(id)) ? null : now.activeId === id;
  const problem: keyof typeof PROBLEMS | null = active === null ? "active_unknown"
    : !active ? (now!.paused.has(id) ? "key_paused" : "not_active")
      : before.activeId === null && [...before.enabled].some(other => other !== id) ? "previous_unknown"
        : previous !== null && !removed ? "previous_not_removed" : null;
  printData({
    success: problem === null, name, keyId: id, active, previousKeyId: previous, previousKeyRemoved: removed,
    ...(problem ? { problem } : {}),
  }, wantsJson, [
    active ? `${name}: API key ${id} is active.` : `${name}: API key ${id} is stored.`,
    ...(removed ? [`Removed the previous key ${previous}.`] : []),
    ...(problem ? [PROBLEMS[problem], `Check the stored keys with: ocx account list ${name}`] : []),
  ]);
  return problem === null ? 0 : 1;
}
