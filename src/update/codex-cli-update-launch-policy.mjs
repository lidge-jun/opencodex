export const CODEX_CLI_VERSION_MANAGER_ROOT_ENV_SLOTS = Object.freeze([
  "ASDF_DATA_DIR",
  "FNM_DIR",
  "FNM_MULTISHELL_PATH",
  "MISE_DATA_DIR",
  "NODENV_ROOT",
  "NVS_HOME",
  "NVS_NODE_PATH",
  "N_PREFIX",
  "NVM_DIR",
  "NVM_HOME",
  "NVM_SYMLINK",
  "PROTO_HOME",
  "SCOOP",
  "SCOOP_GLOBAL",
  "VOLTA_HOME",
]);

export const CODEX_CLI_TRANSPORT_ENV_KEYS = Object.freeze([
  "http_proxy", "https_proxy", "all_proxy", "no_proxy", "node_extra_ca_certs",
]);

/** Preserve spelling, aliases and empty values before Bun loads project dotenv. */
export function captureCodexCliTransportEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name, value]) =>
    CODEX_CLI_TRANSPORT_ENV_KEYS.includes(name.toLowerCase()) && typeof value === "string"));
}

/**
 * Detect the read-only Codex CLI updater inspection namespace before Bun loads.
 * Keep this exact and argument-position based: malformed actions still inherit
 * the zero-effect launcher contract and are rejected by the Bun-side parser.
 */
export function isCodexCliUpdateInspectionArgv(argv) {
  // Bun consumes every internal launch-proof argument before ordinary command
  // parsing. Classify the same effective argv here so a user-supplied invalid
  // proof cannot hide this namespace from the pre-Bun zero-effect policy.
  const args = argv.slice(2).filter(value => !value.startsWith("--ocx-internal-launch-proof="));
  return args[0] === "system" && args[1] === "codex-cli-update";
}

/** Long-lived published proxy servers need the same proof-bound snapshot so management routes
 * can inspect the Node-selected Codex CLI without accepting a client path or ambient dotenv value.
 * This only controls snapshot inclusion; it does not extend the one-shot inspection restrictions.
 */
export function carriesCodexCliUpdateInspectionContext(argv) {
  const args = argv.slice(2).filter(value => !value.startsWith("--ocx-internal-launch-proof="));
  return isCodexCliUpdateInspectionArgv(argv) || args[0] === "start";
}

/** Serialized OCX_NODE_LAUNCH_CONTEXT ceiling; src/cli/launcher-context.ts refuses above it. */
export const NODE_LAUNCH_CONTEXT_MAX_CHARS = 64 * 1024;

/** Windows caps a process environment block at 32,767 characters, terminators included. */
export const WINDOWS_ENV_BLOCK_MAX_CHARS = 32_767;
/** Room left for the launcher's own additions (Bun runtime source/path, handoff capabilities). */
const WINDOWS_LAUNCHER_ENV_RESERVE_CHARS = 4 * 1024;

/**
 * Whether the optional parent-name list may ride in a launch context of `contextChars`.
 * The reader's ceiling applies everywhere. On Windows the context also sits beside every
 * inherited entry in one block, so a large-but-valid environment that the names would push
 * past the cap keeps the list out rather than stopping the Bun child from spawning.
 */
export function launchContextCarriesEnvNames(platform, env, contextChars) {
  if (contextChars > NODE_LAUNCH_CONTEXT_MAX_CHARS) return false;
  if (platform !== "win32") return true;
  let block = "OCX_NODE_LAUNCH_CONTEXT".length + 2 + contextChars + WINDOWS_LAUNCHER_ENV_RESERVE_CHARS + 1;
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string") block += name.length + value.length + 2;
  }
  return block <= WINDOWS_ENV_BLOCK_MAX_CHARS;
}

/**
 * The HOME/NODE_PATH seeds the update inspection's modeled Node lookup needs,
 * bounded against the launch-context budget. They are POSIX-only: a Windows
 * inspection never models the global lookup, so the seeds are not sent at all
 * (and their env copies stay inherited for the child's own use). If carrying
 * them would push the serialized context past the reader's limit they are
 * dropped instead of taking the whole snapshot down with them — absent seeds
 * leave only the global lane unverifiable, which fails the content
 * observation closed while the selection context survives.
 */
export function codexCliInspectionLookupSeeds(platform, home, nodePath, serializedContextChars) {
  if (platform === "win32" || serializedContextChars > NODE_LAUNCH_CONTEXT_MAX_CHARS) {
    return { home: null, nodePath: null };
  }
  return { home: home ?? null, nodePath: nodePath ?? null };
}
