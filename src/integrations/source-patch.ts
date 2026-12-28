/**
 * Change the managed entries of a client file in its own text.
 *
 * One entry for every format that is patched in place without a declared leaf. Whatever a patcher does, its result is
 * parsed again and has to equal the semantic merge the writer computed. Null means the layout cannot be edited, and the
 * writer refuses the change.
 */
import { parseConfig } from "./config-io";
import { patchDotenvSource } from "./dotenv-source";
import { decodeGeminiCliFiles, encodeGeminiCliFiles } from "./gemini-cli-document";
import { patchJsonMembers } from "./json-source";
import { readPath, setPath } from "./merge";
import { fingerprint } from "./ownership";
import { serializeDocument, type TargetFormat } from "./serialize";
import { patchTomlTablesSource } from "./toml-source";

type Path = readonly string[];

export interface SourcePatch {
  format: TargetFormat;
  jsonc?: boolean;
  /** Null when the file does not exist. */
  before: string | null;
  remove: readonly Path[];
  upsert: readonly { path: Path; value: unknown }[];
  /** The document the file has to hold afterwards. */
  expected: unknown;
  /** From {@link missingLineEndFingerprint}, when our entries come out again. */
  missingLineEnd?: string;
}

/** The new text, null for a file that is not needed any more. No result when the text cannot be edited. */
export function patchSource(patch: SourcePatch): { text: string | null } | null {
  const { format, before, remove, upsert, expected } = patch;
  if (format === "dotenv+json") return patchGeminiCliFiles(patch);
  if (before === null) return { text: serializeDocument(expected, format) };
  if (format === "toml") {
    const text = patchTomlTablesSource(before, remove, upsert, expected,
      patch.missingLineEnd === undefined ? {} : { restoreAbsentTrailingNewlineFingerprint: patch.missingLineEnd });
    return text === null ? null : { text };
  }
  if (format !== "json" && format !== "json5") return null;
  // An empty file parses as an empty document, and there is no text to keep in it.
  if (before.trim() === "") return { text: serializeDocument(expected, format) };
  const patched = patchJsonMembers(before, remove, upsert, path => readPath(expected, path) !== undefined);
  if (patched === null) return null;
  const wanted = patched.retained.reduce<unknown>((document, path) => setPath(document, path, {}), expected);
  const result = parseConfig(patched.text, format, patch.jsonc ? { jsonc: true } : undefined);
  return Bun.deepEquals(result, wanted) ? { text: patched.text } : null;
}

function patchGeminiCliFiles({ before, remove, upsert, expected, missingLineEnd }: SourcePatch): { text: string | null } | null {
  let { env, settings } = decodeGeminiCliFiles(before);
  const wanted = expected as { env?: Record<string, string>; settings?: unknown };
  const removeIn = (name: string) => remove.filter(path => path[0] === name).map(path => path.slice(1));
  const upsertIn = (name: string) => upsert.filter(({ path }) => path[0] === name).map(({ path, value }) => ({ path: path.slice(1), value }));

  const variables = Object.fromEntries(upsertIn("env").map(({ path, value }) => [path[0]!, value]));
  if (env !== null || Object.keys(variables).length > 0) {
    env = patchDotenvSource(env ?? "", removeIn("env").map(path => path[0]!), variables);
    if (env === null || !Bun.deepEquals(parseConfig(env, "dotenv"), wanted.env ?? {})) return null;
    const withoutLineEnd = env.replace(/\r?\n$/, "");
    if (missingLineEnd !== undefined && fingerprint(withoutLineEnd) === missingLineEnd) env = withoutLineEnd;
    // Ours alone, and empty again. A comment somebody wrote in it keeps it.
    if (wanted.env === undefined && env.trim() === "") env = null;
  }
  const settingsUpsert = upsertIn("settings");
  if (settings !== null || settingsUpsert.length > 0) {
    const patched = patchSource({
      format: "json", jsonc: true, before: settings, remove: removeIn("settings"), upsert: settingsUpsert, expected: wanted.settings ?? {},
    });
    if (patched === null) return null;
    settings = wanted.settings === undefined && /^\s*\{\s*\}\s*$/.test(patched.text ?? "") ? null : patched.text;
  }
  return { text: encodeGeminiCliFiles({ env, settings }) };
}

/**
 * Identifies a text without a line break at its end. Adding our entries has to add one, and taking them out may only
 * remove it again from this very text.
 */
export function missingLineEndFingerprint(format: TargetFormat, before: string | null): string | undefined {
  const text = format === "toml" ? before : format === "dotenv+json" ? decodeGeminiCliFiles(before).env : null;
  return text === null || text === "" || text.endsWith("\n") ? undefined : fingerprint(text);
}
