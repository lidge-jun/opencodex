/**
 * Emergency switches that turn one feature off without a new release.
 *
 * A feature is off when `feature-safety.json` in the OpenCodex home or `OCX_DISABLE_FEATURES` names it.
 * The file is separate from `config.json` and this module never imports the config loader, so the
 * switches still work when `config.json` is damaged. Nothing here uses the network.
 *
 * A switch can only turn a listed feature off. No authentication, admission or ownership check has an
 * id, and none of them reads this module, so no switch can loosen one.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config/config-dir";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { parseJsonc } from "../lib/jsonc";

export const FEATURE_SAFETY_FILE = "feature-safety.json";
export const DISABLE_FEATURES_ENV = "OCX_DISABLE_FEATURES";

export const FEATURE_IDS = [
  "parked-mcp", "acp-pool", "wasm-core", "codex-app-server", "claude-cli-sdk", "grok-acp", "link-ws", "client-writers",
] as const;
export type FeatureId = typeof FEATURE_IDS[number];
export type FeatureTakesEffect = "immediate" | "next-turn" | "next-reconnect" | "restart";

export interface FeatureKillSwitch {
  /** What the feature does. */
  readonly summary: string;
  /** What OpenCodex does instead while it is off. */
  readonly whenDisabled: string;
  readonly takesEffect: FeatureTakesEffect;
}

export const FEATURE_KILL_SWITCHES: Readonly<Record<FeatureId, FeatureKillSwitch>> = {
  "parked-mcp": {
    summary: "Keeps the tool calls of an ACP agent open across client requests",
    whenDisabled: "ACP agents use the capture MCP server",
    takesEffect: "next-turn",
  },
  "acp-pool": {
    summary: "Chooses and switches accounts of an ACP provider automatically",
    whenDisabled: "Turns run on the selected account and never switch",
    takesEffect: "next-turn",
  },
  "wasm-core": {
    summary: "Runs shared decisions in the WebAssembly core",
    whenDisabled: "The TypeScript implementation runs instead",
    takesEffect: "restart",
  },
  "codex-app-server": {
    summary: "Codex (App Server) provider",
    whenDisabled: "The provider is unavailable and no other provider takes over its turns",
    takesEffect: "next-turn",
  },
  "claude-cli-sdk": {
    summary: "Claude Code CLI provider",
    whenDisabled: "The provider is unavailable and no other provider takes over its turns",
    takesEffect: "next-turn",
  },
  "grok-acp": {
    summary: "Grok Build (ACP) provider",
    whenDisabled: "The provider is unavailable and no other provider takes over its turns",
    takesEffect: "next-turn",
  },
  "link-ws": {
    summary: "Responses WebSocket over a Remote Link",
    whenDisabled: "Codex uses HTTP over the link",
    takesEffect: "next-reconnect",
  },
  "client-writers": {
    summary: "Writes OpenCodex settings into the config files of other apps",
    whenDisabled: "New writes are refused. Disconnect, restore and uninstall still work",
    takesEffect: "immediate",
  },
};

const KNOWN: ReadonlySet<string> = new Set(FEATURE_IDS);
export const MAX_FILE_BYTES = 64 * 1024;

export const isFeatureId = (value: unknown): value is FeatureId => typeof value === "string" && KNOWN.has(value);

/** `invalid` still turns off every feature the text names. `unreadable` could not be read at all. */
export type FeatureSafetyFileStatus = "missing" | "ok" | "invalid" | "unreadable";

export interface FeatureSafetyFileState {
  readonly status: FeatureSafetyFileStatus;
  readonly disabled: ReadonlySet<FeatureId>;
  /** Entries this version does not know. They have no effect and are kept when the file is rewritten. */
  readonly unknown: readonly string[];
}

const NONE: ReadonlySet<FeatureId> = new Set();

const warned = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[opencodex] ${message}`);
}

/** An id for a log line or a response. The source is free text, so it is shortened and stripped. */
const printable = (id: string): string => id.slice(0, 64).replace(/[^\w.-]/g, "?");

function split(entries: readonly string[]): { disabled: ReadonlySet<FeatureId>; unknown: string[] } {
  const disabled = new Set<FeatureId>();
  const unknown = new Set<string>();
  for (const entry of entries) {
    const id = entry.trim().toLowerCase();
    if (isFeatureId(id)) disabled.add(id);
    else if (id) unknown.add(entry.trim());
  }
  return { disabled, unknown: [...unknown] };
}

function warnUnknown(source: string, unknown: readonly string[]): void {
  for (const id of unknown) {
    warnOnce(`unknown:${source}:${id}`, `${source} names an unknown feature "${printable(id)}". It is ignored.`);
  }
}

export function parseFeatureSafetyFile(text: string): FeatureSafetyFileState {
  try {
    const parsed = JSON.parse(text) as { disabled?: unknown } | null;
    const entries = parsed !== null && typeof parsed === "object" ? parsed.disabled : undefined;
    if (Array.isArray(entries) && entries.every(entry => typeof entry === "string")) return { status: "ok", ...split(entries) };
  } catch { /* handled below */ }
  // Someone edited this file to turn a feature off. A stray comma must not turn it back on.
  const disabled = new Set((text.match(/[\w-]+/g) ?? []).map(word => word.toLowerCase()).filter(isFeatureId));
  // Every unescaped quote can start another string, even if a missing quote shifted the pairs.
  let quote = -1;
  for (const match of text.matchAll(/\\.|"/gs)) {
    if (match[0] !== '"') continue;
    const start = quote;
    quote = match.index;
    if (start < 0) continue;
    const token = text.slice(start, quote + 1);
    if (!token.includes("\\u")) continue;
    try {
      const id = (JSON.parse(token) as string).trim().toLowerCase();
      if (isFeatureId(id)) disabled.add(id);
    } catch { /* A broken escape must not prevent recovery of later strings. */ }
  }
  // Preserve future ids only when we can still identify the disabled array, never from arbitrary text.
  try {
    const entries = (parseJsonc(text) as { disabled?: unknown } | null)?.disabled;
    if (Array.isArray(entries)) {
      const recovered = split(entries.filter(entry => typeof entry === "string"));
      for (const id of recovered.disabled) disabled.add(id);
      return { status: "invalid", disabled, unknown: recovered.unknown };
    }
  } catch { /* Only the known names can be recovered from unstructured text. */ }
  return { status: "invalid", disabled, unknown: [] };
}

export const featureSafetyPath = (dir: string = getConfigDir()): string => join(dir, FEATURE_SAFETY_FILE);

let cached: { path: string; signature: string; state: FeatureSafetyFileState } | undefined;

function safetyFileSignature(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > BigInt(MAX_FILE_BYTES)) throw new Error("Expected a bounded regular file");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode, stat.uid, stat.gid].join(":");
}

/** An atomic edit can replace the file even on the first read, before there is a cached policy. */
function readStableSafetyFile(path: string, signature: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let bytes: Buffer | undefined;
    try { bytes = readBoundedRegularFileSync(path, MAX_FILE_BYTES); }
    catch { /* The bounded reader can itself reject a replacement. Retry only if the path changed. */ }
    const after = safetyFileSignature(path);
    if (after === signature && bytes) return { bytes, signature };
    if (after === undefined || after === signature) break;
    signature = after;
  }
  throw new Error("Cannot read a stable safety file");
}

/** The file as it is now. Another process may write it, so every read checks it, and parses it only after a change. */
export function readFeatureSafetyFile(): FeatureSafetyFileState {
  const path = featureSafetyPath();
  try {
    const initial = safetyFileSignature(path);
    if (initial === undefined) {
      cached = undefined;
      return { status: "missing", disabled: NONE, unknown: [] };
    }
    if (cached?.path === path && cached.signature === initial) return cached.state;
    const { bytes, signature } = readStableSafetyFile(path, initial);
    const state = parseFeatureSafetyFile(bytes.toString("utf8"));
    if (state.status === "invalid") {
      warnOnce(`invalid:${signature}`, `${FEATURE_SAFETY_FILE} is not valid. Every feature it names stays off: ${[...state.disabled].join(", ") || "none"}.`);
    }
    warnUnknown(FEATURE_SAFETY_FILE, state.unknown);
    cached = { path, signature, state };
    return state;
  } catch {
    // Keep what was last read: losing access to the file must not turn a feature back on.
    const last = cached?.path === path ? cached.state : undefined;
    warnOnce(`unreadable:${path}`, `${FEATURE_SAFETY_FILE} cannot be read. ${last ? "The last known switches stay in effect." : "Only " + DISABLE_FEATURES_ENV + " applies."}`);
    return { status: "unreadable", disabled: last?.disabled ?? NONE, unknown: last?.unknown ?? [] };
  }
}

export function readDisableFeaturesEnv(raw: string | undefined = process.env[DISABLE_FEATURES_ENV]): Pick<FeatureSafetyFileState, "disabled" | "unknown"> {
  if (!raw) return { disabled: NONE, unknown: [] };
  const parsed = split(raw.split(/[\s,]+/));
  warnUnknown(DISABLE_FEATURES_ENV, parsed.unknown);
  return parsed;
}

/** Everything that is off now. The variable adds to the file and cannot turn a feature on. */
export function disabledFeatures(): ReadonlySet<FeatureId> {
  const env = readDisableFeaturesEnv().disabled;
  const file = readFeatureSafetyFile().disabled;
  return env.size === 0 ? file : file.size === 0 ? env : new Set([...env, ...file]);
}

const turn = new AsyncLocalStorage<ReadonlySet<FeatureId>>();

/**
 * Run one HTTP request or one WebSocket frame with the switches as they are now. `next-turn` features
 * read this snapshot, so a turn finishes on the path it started with.
 */
export function runWithFeatureSnapshot<T>(run: () => T): T {
  return turn.run(disabledFeatures(), run);
}

const atStart = new Map<FeatureId, boolean>();

/** Whether a feature is off for the work at hand, by the rule in its `takesEffect`. */
export function featureDisabled(id: FeatureId): boolean {
  switch (FEATURE_KILL_SWITCHES[id].takesEffect) {
    case "restart": {
      const known = atStart.get(id);
      if (known !== undefined) return known;
      const disabled = disabledFeatures().has(id);
      atStart.set(id, disabled);
      return disabled;
    }
    case "next-turn": return (turn.getStore() ?? disabledFeatures()).has(id);
    default: return disabledFeatures().has(id);
  }
}

/** How to turn a feature on again, for refusals. */
export function featureDisabledHint(id: FeatureId): string {
  return readDisableFeaturesEnv().disabled.has(id)
    ? `Remove ${id} from ${DISABLE_FEATURES_ENV} and restart OpenCodex to turn it on.`
    : `Run "ocx safety enable ${id}" to turn it on.`;
}

/** Why a new write to another app's config is refused, or null when it may go ahead. */
export function clientWriteRefusal(): string | null {
  return featureDisabled("client-writers")
    ? `Writing client configs is turned off (client-writers), so nothing was changed. ${featureDisabledHint("client-writers")}`
    : null;
}

/**
 * For a Claude Desktop write that client-writers stopped after the on/off setting may have been saved. That setting is
 * not taken back: ON is stored as an absent key, so an undo could cancel an enable another process made meanwhile.
 * A route receipt carries this text without the picker part, and it rejects a message over 256 characters.
 * `pickerOff` is what turning picker mode off reported, for a switch to gateway mode that had come that far.
 */
export function desktopApplyStoppedMessage(pickerOff?: { residual?: readonly string[] }): string {
  const message = "Writing client configs is turned off (client-writers), so the requested Claude Desktop change was not made. "
    + `The saved Claude Desktop on/off setting was left as it is. ${featureDisabledHint("client-writers")}`;
  if (!pickerOff) return message;
  return pickerOff.residual?.length
    ? `${message} Picker mode was being turned off for this change and its cleanup is incomplete (${pickerOff.residual.join(", ")}). Finish it with: ocx claude desktop picker off`
    : `${message} If picker mode was on, it is off now. Turn it back on with: ocx claude desktop picker on`;
}

export class ClientWritersDisabledError extends Error {
  readonly code = "client_writers_disabled";
}

export function assertClientWritesAllowed(): void {
  const refusal = clientWriteRefusal();
  if (refusal) throw new ClientWritersDisabledError(refusal);
}

export interface FeatureSafetyStatus {
  file: { status: FeatureSafetyFileStatus; unknown: string[] };
  env: { variable: typeof DISABLE_FEATURES_ENV; unknown: string[] };
  features: ({ id: FeatureId; disabled: boolean; disabledBy: ("env" | "file")[]; restartRequired: boolean } & FeatureKillSwitch)[];
}

/** What is off and why, as seen by this process. */
export function featureSafetyStatus(): FeatureSafetyStatus {
  const file = readFeatureSafetyFile();
  const env = readDisableFeaturesEnv();
  return {
    file: { status: file.status, unknown: file.unknown.map(printable) },
    env: { variable: DISABLE_FEATURES_ENV, unknown: env.unknown.map(printable) },
    features: FEATURE_IDS.map(id => {
      const disabledBy = [...(env.disabled.has(id) ? ["env" as const] : []), ...(file.disabled.has(id) ? ["file" as const] : [])];
      const disabled = disabledBy.length > 0;
      return { id, disabled, disabledBy, restartRequired: (atStart.get(id) ?? disabled) !== disabled, ...FEATURE_KILL_SWITCHES[id] };
    }),
  };
}

export function resetFeatureKillSwitchesForTests(): void {
  cached = undefined;
  warned.clear();
  atStart.clear();
}
