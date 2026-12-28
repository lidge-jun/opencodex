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
    if (read.kind === "failed") throw new Error(`${path} cannot be read`);
    return read.kind === "text" ? read.text : null;
  };
  const readFiles = (): GeminiCliFiles => ({ env: readFile(paths.env), settings: readFile(paths.settings) });
  /** Replace one file, as long as it holds the text this change knows. */
  const replaceFile = (name: FileName, expected: string | null, text: string | null): void => {
    if (readFile(paths[name]) !== expected) throw new Error(`${paths[name]} changed meanwhile`);
    if (text === null) base.removeFile(paths[name]);
    else {
      base.mkdirp(dirname(paths[name]));
      base.writeText(paths[name], text, expected);
    }
  };
  /** Write the files that differ. When one fails, the one before it is put back, unless somebody changed it since. */
  const replaceFiles = (expected: GeminiCliFiles, next: GeminiCliFiles): void => {
    const written: FileName[] = [];
    try {
      for (const name of GEMINI_CLI_FILES) {
        // A roll back can find a file that was never written.
        if (expected[name] === next[name] || readFile(paths[name]) === next[name]) continue;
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
      } catch {
        return { kind: "failed" };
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
    settlePartialWrite: ({ before, nextText, record, priorRecord }): SettledPartialWrite | null => {
      const old = decodeGeminiCliFiles(before);
      const wanted = decodeGeminiCliFiles(nextText);
      // A change to one file leaves nothing in between.
      if (old.env === wanted.env || old.settings === wanted.settings) return null;
      const managed = [record, priorRecord].flatMap(owner => owner?.fragmentPaths ?? []);
      const pathsIn = (name: FileName) => managed.filter(path => path[0] === name);
      const current = readFiles();
      if (parseConfig(encodeGeminiCliFiles(current), "dotenv+json") === PARSE_FAILED) throw new Error(`${paths.settings} is not valid JSON`);
      const valuesIn = (files: GeminiCliFiles, name: FileName): unknown[] => {
        const document = parseConfig(encodeGeminiCliFiles({ env: null, settings: null, [name]: files[name] }), "dotenv+json");
        return pathsIn(name).map(path => document === PARSE_FAILED ? PARSE_FAILED : readPath(document, path));
      };
      const holds = (state: GeminiCliFiles, name: FileName): boolean =>
        current[name] === state[name] || Bun.deepEquals(valuesIn(current, name), valuesIn(state, name));

      // ".env" is written first, so a "settings.json" with our exact text proves that it was written too.
      const written = current.settings === wanted.settings;
      if (current.env !== old.env && current.env !== wanted.env && !written) {
        const [now, ...ours] = [current, old, wanted].map(files => valuesIn(files, "env"));
        const left = pathsIn("env").filter((_, index) => now![index] !== undefined && ours.some(values => values[index] === now![index]));
        if (left.length > 0) {
          const names = [...new Set(left.map(path => path[1]))].join(" and ");
          throw new Error(`${paths.env} was edited since and still holds ${names}. Take ${left.length > 1 ? "those lines" : "that line"} out of it and try again`);
        }
      }
      const envHolds = holds(wanted, "env");
      const landed = envHolds ? holds(wanted, "settings") : written;
      if (!landed && current.env === wanted.env) {
        replaceFile("env", wanted.env, old.env);
        current.env = old.env;
      }
      const state = landed ? wanted : old;
      return {
        landed,
        // The sign-in mode is an ordinary word. In an edited file nothing tells who wrote it.
        released: [...(holds(state, "env") ? [] : pathsIn("env")), ...(current.settings === state.settings ? [] : pathsIn("settings"))],
      };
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
  const enforced = overrides?.enforcedType ?? signIn(files.settings).enforcedType ?? defaults?.enforcedType ?? overrides?.selectedType;
  if (enforced !== undefined && enforced !== GEMINI_CLI_SIGN_IN_MODE) {
    return refuse(`Gemini CLI is set to require the sign-in mode "${String(enforced)}", and it only uses OpenCodex with "${GEMINI_CLI_SIGN_IN_MODE}"`);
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
