/**
 * Gemini CLI's `.env` and `settings.json` as one client file.
 *
 * The endpoint counts only in the API-key sign-in mode, and that is set in the other file, so both change together. The
 * writer, the planner and recovery see one text at the path of `.env`, whose lock covers both files.
 *
 * Each file is replaced in one step, the pair is not. A process can die in between, so recovery asks "settlePartialWrite"
 * first. Its table: structure/clients/integration-recovery.md.
 */
import { dirname, join } from "node:path";
import { GEMINI_CLI_SIGN_IN_MODE, geminiCliSystemSettingsPaths } from "../clients/config-export/gemini-cli";
import {
  IntegrationWriteSizeError, MAX_INTEGRATION_CONFIG_FILE_BYTES, PARSE_FAILED, parseConfig,
  type IntegrationIO, type IntegrationWriteRefusal, type ReadResult, type SettledPartialWrite, type StatKind,
} from "./config-io";
import { decodeGeminiCliFiles, encodeGeminiCliFiles, GEMINI_CLI_FILES, type GeminiCliFiles } from "./gemini-cli-document";
import { readPath } from "./merge";

type FileName = keyof GeminiCliFiles;

/** Both files together may be as large as one of another client, or recovery could not read the pending file (journal.ts). */
const isTooLarge = (text: string): boolean => Buffer.byteLength(text, "utf8") > MAX_INTEGRATION_CONFIG_FILE_BYTES;

export function createGeminiCliIO(base: IntegrationIO, configPath: string, env: NodeJS.ProcessEnv = process.env): IntegrationIO {
  const paths = { env: configPath, settings: join(dirname(configPath), "settings.json") } as const;

  const readFile = (path: string): string | null => {
    const read = base.readText(path);
    if (read.kind === "failed") throw Object.assign(new Error(`${path} cannot be read`), { code: read.code, path });
    return read.kind === "text" ? read.text : null;
  };
  const readFiles = (): GeminiCliFiles => ({ env: readFile(paths.env), settings: readFile(paths.settings) });
  /** Replace one file, as long as it holds the text this change knows. "base" looks once more right before it does. */
  const replaceFile = (name: FileName, expected: string | null, text: string | null): void => {
    if (readFile(paths[name]) !== expected) throw new Error(`${paths[name]} changed meanwhile`);
    if (text === null) base.removeFile(paths[name], expected);
    else {
      base.mkdirp(dirname(paths[name]));
      base.writeText(paths[name], text, expected);
    }
  };
  /**
   * Write the files that differ, while the other one still holds the text this change knows. When a step fails, the file
   * written before it is put back, unless somebody changed it since.
   */
  const replaceFiles = (expected: GeminiCliFiles, next: GeminiCliFiles): void => {
    const written: FileName[] = [];
    try {
      for (const name of GEMINI_CLI_FILES) {
        // Nothing to change, or a roll back of a file that was never written.
        if (readFile(paths[name]) === next[name]) continue;
        replaceFile(name, expected[name], next[name]);
        written.push(name);
      }
    } catch (error) {
      for (const name of written) replaceFile(name, next[name], expected[name]);
      throw error;
    }
  };
  /** The kind of both together: one that is not a plain file decides, and missing means that neither exists. */
  const kindOf = (probe: (path: string) => StatKind): StatKind => {
    const kinds = GEMINI_CLI_FILES.map(name => probe(paths[name]));
    return kinds.find(kind => kind !== "file" && kind !== "missing") ?? (kinds.includes("file") ? "file" : "missing");
  };
  const { lstatKind } = base;

  return {
    ...base,
    ...(lstatKind ? { lstatKind: (path: string) => path === configPath ? kindOf(lstatKind) : lstatKind(path) } : {}),
    statKind: path => path === configPath ? kindOf(base.statKind) : base.statKind(path),
    readText: (path): ReadResult => {
      if (path !== configPath) return base.readText(path);
      try {
        const text = encodeGeminiCliFiles(readFiles());
        if (text === null) return { kind: "missing" };
        return isTooLarge(text) ? { kind: "failed" } : { kind: "text", text };
      } catch (error) {
        const { code, path: file } = error as { code?: string; path?: string };
        return { kind: "failed", ...(code ? { code, path: file } : {}) };
      }
    },
    writeText: (path, text, expected) => {
      if (path !== configPath) return base.writeText(path, text, expected);
      if (isTooLarge(text)) throw new IntegrationWriteSizeError(`${paths.env} and ${paths.settings} together are too large`);
      replaceFiles(expected === undefined ? readFiles() : decodeGeminiCliFiles(expected), decodeGeminiCliFiles(text));
    },
    removeFile: (path, expected) => {
      if (path !== configPath) base.removeFile(path, expected);
      else replaceFiles(expected === undefined ? readFiles() : decodeGeminiCliFiles(expected), { env: null, settings: null });
    },
    validateApply: before => applyRefusal(decodeGeminiCliFiles(before), readFile, configPath, env),
    physicalFiles: text => {
      const files = decodeGeminiCliFiles(text);
      return GEMINI_CLI_FILES.map(name => ({ path: paths[name], text: files[name] }));
    },
    settlePartialWrite: ({ entry, before, nextText, record, priorRecord }, recorded): SettledPartialWrite | null => {
      const old = decodeGeminiCliFiles(before);
      const wanted = decodeGeminiCliFiles(nextText);
      const changed = GEMINI_CLI_FILES.filter(name => old[name] !== wanted[name]);
      const current = readFiles();
      const is = (state: GeminiCliFiles, name: FileName): boolean => current[name] === state[name];
      // Nothing changed but the ownership, or both files hold one of the two texts. That needs no reading, and a restored
      // text may be none that can be read.
      if (changed.length === 0 || [old, wanted].some(state => GEMINI_CLI_FILES.every(name => is(state, name)))) return null;

      const managed = [record, priorRecord].flatMap(owner => owner?.fragmentPaths ?? []);
      const pathsIn = (name: FileName) => managed.filter(path => path[0] === name);
      const parse = (files: GeminiCliFiles, name: FileName): unknown =>
        parseConfig(encodeGeminiCliFiles({ env: null, settings: null, [name]: files[name] }), "dotenv+json");
      /** Null for a file that cannot be read. */
      const valuesIn = (files: GeminiCliFiles, name: FileName): unknown[] | null => {
        const document = parse(files, name);
        return document === PARSE_FAILED ? null : pathsIn(name).map(path => readPath(document, path));
      };
      const sameValues = (left: GeminiCliFiles, right: GeminiCliFiles, name: FileName): boolean => {
        const [one, other] = [valuesIn(left, name), valuesIn(right, name)];
        return one !== null && other !== null && Bun.deepEquals(one, other);
      };
      /** Whether the managed values tell the two texts apart. Without a managed path in the file they never do. */
      const valuesTell = (name: FileName): boolean => pathsIn(name).length > 0 && !sameValues(old, wanted, name);
      const stateOf = (name: FileName): GeminiCliFiles | null => {
        for (const state of [wanted, old]) if (is(state, name)) return state;
        return valuesTell(name) ? [wanted, old].find(state => sameValues(current, state, name)) ?? null : null;
      };
      /**
       * Whether the backup has nothing of this file that could be missing in it now. Only then may the change count as
       * undone, because that drops the backup. A restore replaces the whole text, so nothing but the old text says it.
       * The other changes only touch the managed values, and those can be compared.
       */
      const needsNoBackup = (name: FileName): boolean => {
        if (is(old, name)) return true;
        const [now, was] = [valuesIn(current, name), valuesIn(old, name)];
        return entry.kind !== "restore" && now !== null && was !== null
          && was.every((value, index) => value === undefined || Bun.deepEquals(value, now[index]));
      };
      const settled = (landed: boolean | null, released: SettledPartialWrite["released"]): SettledPartialWrite => ({
        landed, released,
        document: Object.assign({}, ...GEMINI_CLI_FILES.map(name => parse(current, name)).filter(part => part !== PARSE_FAILED)),
      });
      // A change to one file leaves nothing in between, and an edit to the other one says nothing about it.
      if (changed.length === 1) {
        const state = stateOf(changed[0]!);
        return settled(state === wanted ? true : state === old && needsNoBackup(changed[0]!) ? false : null, []);
      }

      // ".env" is also the first one to be put back when a later step fails, so the old one beside our exact
      // "settings.json" is a roll back that stopped halfway.
      if (is(wanted, "settings") && stateOf("env") === old) {
        replaceFile("settings", wanted.settings, old.settings);
        current.settings = old.settings;
      }
      // Otherwise that text proves that ".env" was written too.
      const written = is(wanted, "settings");
      if (!recorded && is(wanted, "env") && !is(old, "settings") && !written && pathsIn("settings").length > 0 && valuesIn(current, "settings") === null) {
        throw new Error(`${paths.settings} is not valid JSON`);
      }
      if (!recorded && !is(old, "env") && !is(wanted, "env") && !written) {
        const [now, was, ours] = [current, old, wanted].map(files => valuesIn(files, "env")!);
        // Only what the change brought. A value that was there before is the user's.
        const left = pathsIn("env").filter((_, index) => now![index] !== undefined && now![index] === ours![index] && now![index] !== was![index]);
        if (left.length > 0) {
          const names = [...new Set(left.map(path => path[1]))].join(" and ");
          throw new Error(`${paths.env} was edited since and still holds ${names}. Take ${left.length > 1 ? "those lines" : "that line"} out of it and try again`);
        }
      }
      const settings = stateOf("settings");
      const bothNew = stateOf("env") === wanted && settings === wanted;
      // Only the exact text can be put back. With the new ownership both files were written, and ".env" is right.
      if (!recorded && !written && !bothNew && is(wanted, "env") && (settings === old || valuesTell("settings"))) {
        replaceFile("env", wanted.env, old.env);
        current.env = old.env;
      }
      let landed: boolean | null = null;
      if (written || bothNew) landed = true;
      // An edited "settings.json" with the new values can still be the one the change wrote. This does not ask for the
      // ownership: a recovery that gave up all of it and died before the row could not tell any more that there was one.
      else if (stateOf("env") === old && settings !== wanted && GEMINI_CLI_FILES.every(needsNoBackup)) landed = false;
      else if (recorded) landed = true;
      const state = landed ? wanted : old;
      const [now, right] = [current, state].map(files => valuesIn(files, "env")!);
      return settled(landed, [
        ...pathsIn("env").filter((_, index) => !Bun.deepEquals(now![index], right![index])),
        // The sign-in mode is an ordinary word. In an edited file nothing tells who wrote it.
        ...(is(state, "settings") ? [] : pathsIn("settings")),
      ]);
    },
  };
}

/** What makes a connection useless or harmful although both files could be written. */
function applyRefusal(
  files: GeminiCliFiles,
  readFile: (path: string) => string | null,
  configPath: string,
  env: NodeJS.ProcessEnv,
): IntegrationWriteRefusal | null {
  const refuse = (message: string): IntegrationWriteRefusal => ({ reason: "unsafe", message });
  const signIn = (text: string | null): { selectedType?: unknown; enforcedType?: unknown } => {
    const document = parseConfig(text, "json", { jsonc: true });
    if (document === PARSE_FAILED) throw new Error("not valid JSON");
    return (readPath(document, ["security", "auth"]) ?? {}) as { selectedType?: unknown; enforcedType?: unknown };
  };
  // An organisation's files. The first one wins over the user's settings, the second one is below them.
  const system: { selectedType?: unknown; enforcedType?: unknown }[] = [];
  for (const path of geminiCliSystemSettingsPaths(env)) {
    try { system.push(signIn(readFile(path))); }
    catch { return refuse(`${path} can set the sign-in mode of Gemini CLI and cannot be read, so nothing was changed`); }
  }
  const [overrides, defaults] = system;
  // Two settings of their own: a mode somebody enforces does not take back the one the organisation selects.
  const enforced = overrides?.enforcedType ?? signIn(files.settings).enforcedType ?? defaults?.enforcedType;
  const other = [enforced, overrides?.selectedType].find(mode => mode !== undefined && mode !== GEMINI_CLI_SIGN_IN_MODE);
  if (other !== undefined) {
    return refuse(`Gemini CLI is set to require the sign-in mode "${String(other)}", and it only uses OpenCodex with "${GEMINI_CLI_SIGN_IN_MODE}"`);
  }
  if (files.env === null) {
    // Gemini CLI reads the first of these two files it finds, and only that one.
    const homeEnv = join(dirname(dirname(configPath)), ".env");
    let variables: string[];
    try { variables = Object.keys(parseConfig(readFile(homeEnv), "dotenv") as object); }
    catch { return refuse(`${homeEnv} cannot be read, and creating ${configPath} would hide it from Gemini CLI`); }
    if (variables.length > 0) {
      return refuse(`Gemini CLI would stop reading ${homeEnv} once ${configPath} exists. Create ${configPath} with the variables Gemini CLI needs, and enable again`);
    }
  }
  return null;
}
