/**
 * omo (Codex / LazyCodex)'s per-role model setting, `"[codex]".agents.<role>.model` in `~/.omo/omo.jsonc`.
 * The section name carries its brackets: LazyCodex reads `[codex]`, and its strict loader drops a
 * bare `codex` key as unknown, so a pick written there never reaches a role.
 *
 * LazyCodex 5.1.1 and later reads it, and callers reach this only after `detectLazyCodex`
 * says LazyCodex is installed. The file is omo's, so this writes only on an explicit
 * dashboard or CLI pick, never creates the file, and refuses a file with comments: the write
 * re-serializes JSON, and a comment the user wrote would be lost without a word.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWriteFileNoFollowUnclaimed } from "../config/atomic-write";
import { assertIntegrationWriteOwnership } from "../integrations/config-io";
import { hasJsoncComments, parseJsonc } from "../lib/jsonc";

export type OmoRoleModelsState =
  | { readonly state: "absent" }
  | { readonly state: "comments" }
  | { readonly state: "invalid" }
  | { readonly state: "unreadable" }
  | { readonly state: "present"; readonly models: Readonly<Record<string, string>> };

export type OmoRoleModelWriteStatus = "written" | "unchanged" | "absent" | "skipped_comments" | "invalid";

/** What a role's entry holds; null for a key that is absent or not a string. */
export interface OmoRoleEntry {
  readonly model: string | null;
  readonly reasoning: string | null;
}

/** An edit of a role's entry: undefined leaves a key as it is, null removes it. */
export interface OmoRoleEdit {
  readonly model?: string | null | undefined;
  readonly reasoning?: string | null | undefined;
}

export type OmoRolesPlan =
  | { readonly status: Exclude<OmoRoleModelWriteStatus, "written"> }
  | { readonly status: "change"; readonly path: string; readonly before: string; readonly after: string };

/** omo resolves its home from HOME, then USERPROFILE, then the OS home; this follows it. */
export function omoJsoncPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const base = env.HOME?.trim() || env.USERPROFILE?.trim() || home;
  return join(base, ".omo", "omo.jsonc");
}

type JsonObject = Record<string, unknown>;

const CODEX_SECTION = "[codex]";

/** The reasoning levels LazyCodex accepts for a role; it names Codex's `none` `off`. */
const LAZYCODEX_REASONING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** The `reasoning` value LazyCodex reads for a Codex effort, or null when it has no such level. */
export function omoReasoningFor(effort: string): string | null {
  const level = effort === "none" ? "off" : effort;
  return LAZYCODEX_REASONING.has(level) ? level : null;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Loaded =
  | { kind: "absent" | "comments" | "invalid" }
  | { kind: "document"; text: string; doc: JsonObject };

function load(path: string): Loaded {
  let text: string;
  let fd: number | undefined;
  try {
    // POSIX FIFOs must not block before fstat can reject them. Windows omits
    // these flags and retains the descriptor/path identity checks below.
    const flags = process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    fd = openSync(path, flags);
    const opened = fstatSync(fd, { bigint: true });
    const current = lstatSync(path, { bigint: true });
    if (!opened.isFile() || !current.isFile() || opened.dev !== current.dev || opened.ino !== current.ino) {
      return { kind: "invalid" };
    }
    text = readFileSync(fd, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return { kind: "invalid" };
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (hasJsoncComments(text)) return { kind: "comments" };
  try {
    const doc = parseJsonc(text);
    return isObject(doc) ? { kind: "document", text, doc } : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

function agentsOf(doc: JsonObject): JsonObject | null | undefined {
  const codex = doc[CODEX_SECTION];
  if (codex === undefined) return undefined;
  if (!isObject(codex)) return null;
  const agents = codex.agents;
  if (agents === undefined) return undefined;
  return isObject(agents) ? agents : null;
}

export function readOmoRoleModels(path: string = omoJsoncPath()): OmoRoleModelsState {
  let loaded: Loaded;
  try {
    loaded = load(path);
  } catch {
    return { state: "unreadable" };
  }
  if (loaded.kind !== "document") return { state: loaded.kind };
  const agents = agentsOf(loaded.doc);
  if (agents === null) return { state: "invalid" };
  const models: Record<string, string> = {};
  for (const [role, entry] of Object.entries(agents ?? {})) {
    if (isObject(entry) && typeof entry.model === "string") models[role] = entry.model;
  }
  return { state: "present", models };
}

function serialize(text: string, doc: JsonObject): string {
  const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? "  ";
  let out = JSON.stringify(doc, null, indent);
  if (/\r?\n$/.test(text)) out += "\n";
  if (text.includes("\r\n")) out = out.replace(/\n/g, "\r\n");
  return text.startsWith("\ufeff") ? `\ufeff${out}` : out;
}

/**
 * The one rewrite of omo.jsonc that every role edit goes through, checked and not yet written.
 * `edit` sees what a role's entry holds now and says what to change in it. An entry a removed model
 * leaves empty goes away, since only a write that added the model can have created it.
 */
export function planOmoRoles(
  roles: readonly string[],
  edit: (role: string, held: OmoRoleEntry) => OmoRoleEdit,
  path: string = omoJsoncPath(),
): OmoRolesPlan {
  const loaded = load(path);
  if (loaded.kind !== "document") return { status: loaded.kind === "comments" ? "skipped_comments" : loaded.kind };
  const { doc, text } = loaded;
  // Only an absent key is created; an explicit null is a value the reader calls invalid.
  const codex = doc[CODEX_SECTION] === undefined ? {} : doc[CODEX_SECTION];
  if (!isObject(codex)) return { status: "invalid" };
  const agents = codex.agents === undefined ? {} : codex.agents;
  if (!isObject(agents)) return { status: "invalid" };
  let changed = false;
  for (const role of roles) {
    const entry = agents[role] === undefined ? {} : agents[role];
    if (!isObject(entry)) return { status: "invalid" };
    const { model, reasoning } = edit(role, {
      model: typeof entry.model === "string" ? entry.model : null,
      reasoning: typeof entry.reasoning === "string" ? entry.reasoning : null,
    });
    const next: JsonObject = { ...entry };
    if (model === null) delete next.model;
    else if (model !== undefined) next.model = model;
    if (reasoning === null) delete next.reasoning;
    else if (reasoning !== undefined) next.reasoning = reasoning;
    if (entry.model === next.model && entry.reasoning === next.reasoning) continue;
    changed = true;
    if (model === null && Object.keys(next).length === 0) delete agents[role];
    else agents[role] = next;
  }
  if (!changed) return { status: "unchanged" };
  codex.agents = agents;
  doc[CODEX_SECTION] = codex;
  return { status: "change", path, before: text, after: serialize(text, doc) };
}

/**
 * `reasoning` left undefined keeps the entry's level; null removes it, so a level LazyCodex cannot
 * express does not leave a stale one behind for its next install to apply.
 * `model` left undefined keeps the entry's model, so an effort-only save of a role that inherits
 * its model never adds a pin here. LazyCodex declares both keys optional, so an entry may carry
 * `reasoning` alone; an absent entry is created only when there is a value to put in it.
 * `onReplace` receives the entry as it was, before anything is written, so the history can put it back.
 */
export function writeOmoRoleModel(
  role: string,
  model: string | undefined,
  path: string = omoJsoncPath(),
  reasoning?: string | null,
  onReplace?: (held: OmoRoleEntry) => void,
): OmoRoleModelWriteStatus {
  const plan = planOmoRoles([role], (_role, held) => {
    onReplace?.(held);
    return { model, reasoning };
  }, path);
  if (plan.status !== "change") return plan.status;
  assertIntegrationWriteOwnership(path);
  atomicWriteFileNoFollowUnclaimed(path, plan.after);
  return "written";
}
