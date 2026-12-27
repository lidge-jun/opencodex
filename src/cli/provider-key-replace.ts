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
    // Only a credential document may span lines. Anything else would be two values pasted together.
    if (!key.startsWith("{") && /[\x00-\x1f\x7f]/.test(key)) {
      throw new CliUsageError("API key input must be a single line without control characters");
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

/**
 * The provider PATCH refuses keys, so this uses the key pool endpoints. Adding a key activates it,
 * except when the same key is already stored and paused. The previous key is therefore removed only
 * after a second read shows the new one active. Other keys in the pool are left alone.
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
  const query = `?name=${encodeURIComponent(name)}`;
  const activeKey = async (): Promise<string | null> => {
    const active = field(await runtimeRequest(`${KEYS_PATH}${query}`, { redirect: "error" }, pinned), "activeId");
    return active === null ? null : keyId(active, key);
  };

  const previous = await activeKey();
  let added: unknown;
  try {
    added = await runtimeRequest(KEYS_PATH, { method: "POST", redirect: "error", body: serializeManagementJson({ name, key }) }, pinned);
  } catch (error) {
    if (!(error instanceof RuntimeApiError) || error.status !== 400) throw error;
    throw new CliUsageError("The target refused this key and saved nothing. Check the key, and that the provider uses API-key authentication");
  }
  const id = keyId(field(added, "id"), key);
  const active = await activeKey() === id;
  const replaced = previous !== null && previous !== id ? previous : null;
  let removed = false;
  if (active && replaced !== null) {
    try {
      await runtimeRequest(`${KEYS_PATH}${query}&id=${encodeURIComponent(replaced)}`, { method: "DELETE", redirect: "error" }, pinned);
      removed = true;
    } catch (error) {
      // Already gone is the outcome this step wants. Anything else is reported as a partial result.
      removed = error instanceof RuntimeApiError && error.status === 404;
    }
  }
  const complete = active && (replaced === null || removed);
  printData({ success: complete, name, keyId: id, active, previousKeyId: replaced, previousKeyRemoved: removed }, wantsJson, [
    active ? `${name}: API key ${id} is active.` : `${name}: API key ${id} is stored but not active, so the previous key was kept. It may be paused.`,
    ...(removed ? [`Removed the previous key ${replaced}.`] : []),
    ...(active && !complete ? [`The previous key ${replaced} is still stored. Remove it with: ocx account remove ${name} ${replaced} --yes`] : []),
  ]);
  return complete ? 0 : 1;
}
