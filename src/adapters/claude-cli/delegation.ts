/**
 * Default-open delegation policy for `Claude Code (SDK)` (`claude-cli`, D7).
 *
 * Unlike `agy-acp` (which defaults to local interactive-only), `claude-cli` is **default-open**
 * across local, subagents, combos, Hub, and Child turns, with an explicit opt-out toggle in
 * settings (`delegationMode: "local-interactive-only"`) and 3-state OS environment semantics on
 * `OCX_CLAUDE_CLI_DELEGATION`:
 *   - `"0"`      -> restricts `claude-cli` to local interactive-only turns (overrides config)
 *   - inherited OS `"1"` (verified against native OS getenv so project `.env` cannot forge it)
 *                -> allows delegation everywhere (overrides config opt-out)
 *   - unset      -> defers to `readClaudeCliSettings().delegationMode` (default: `"open"`)
 *
 * Built-in tool/MCP/filesystem lockdown (`--tools ""`, `--strict-mcp-config`, `--setting-sources ""`)
 * remains unconditionally enforced in API mode regardless of delegation policy.
 */
import { currentRequestIsLocal } from "../../lib/request-peer-scope";
import { isThreadSpawnRequest, isThreadSpawnTurnMetadata } from "../../server/effort-policy";
import { detectMemoryModelPhase } from "../../server/responses/memory-models";
import { readClaudeCliSettings } from "./account-profiles";

export const OCX_CLAUDE_CLI_DELEGATION_ENV = "OCX_CLAUDE_CLI_DELEGATION";
export const CLAUDE_CLI_INTERACTIVE_ONLY = "claude_cli_interactive_only";
export const CLAUDE_CLI_LOCAL_ONLY = "claude_cli_local_only";

export type ClaudeDelegationEnvState = "allow" | "restrict" | "unset";

export interface ClaudeCliPolicySignals {
  headers?: Headers;
  body?: unknown;
  inboundTransport?: "websocket";
  unattendedHttpTurn?: boolean;
  comboAttempt?: boolean;
  subagentFallback?: boolean;
  internalDecisionCall?: boolean;
  /** Override for tests and callers that already hold the snapshot; defaults to request scope. */
  local?: boolean;
}

export interface ClaudeCliPolicyRefusal {
  status: 403;
  errorType: "permission_error";
  code: typeof CLAUDE_CLI_INTERACTIVE_ONLY | typeof CLAUDE_CLI_LOCAL_ONLY;
  message: string;
}

const INTERACTIVE_ONLY_MESSAGE =
  "Claude Code (SDK) delegation is restricted by operator opt-out (OCX_CLAUDE_CLI_DELEGATION=0 or delegationMode=local-interactive-only). " +
  "This setting refuses subagent, memory, automatic compaction, and combo/fallback turns.";
const LOCAL_ONLY_MESSAGE =
  "Claude Code (SDK) remote delegation is restricted by operator opt-out (OCX_CLAUDE_CLI_DELEGATION=0 or delegationMode=local-interactive-only). " +
  "Hub links and remote requests are refused while restricted.";

let envStateOverrideForTests: ClaudeDelegationEnvState | undefined;

/** Test seam for 3-state env semantics; call with no argument to restore real env inspection. */
export function setClaudeDelegationEnvStateForTests(state?: ClaudeDelegationEnvState): void {
  envStateOverrideForTests = state;
}

/**
 * Confirm `"1"` against the real OS environment (not Bun's `.env` auto-loader) so a project
 * `.env` file cannot forge `OCX_CLAUDE_CLI_DELEGATION=1` over an operator's config opt-out.
 */
function confirmInheritedOsEnvOne(key: string): boolean {
  try {
    const { dlopen, read } = require("bun:ffi") as typeof import("bun:ffi");
    if (process.platform === "win32") {
      const kernel = dlopen("kernel32.dll", {
        GetEnvironmentVariableW: { args: ["buffer", "buffer", "u32"], returns: "u32" },
      });
      try {
        const value = new Uint16Array(2);
        const length = kernel.symbols.GetEnvironmentVariableW(
          Buffer.from(key + "\0", "utf16le"),
          value,
          value.length,
        );
        return length === 1 && value[0] === 0x31;
      } finally {
        kernel.close();
      }
    }
    if (process.platform !== "linux" && process.platform !== "darwin") return false;
    const open = (path: string) => dlopen(path, { getenv: { args: ["buffer"], returns: "ptr" } });
    let libc: ReturnType<typeof open>;
    try {
      libc = open(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6");
    } catch {
      if (process.platform !== "linux") return false;
      libc = open(process.arch === "x64" ? "/lib/ld-musl-x86_64.so.1" : "/lib/ld-musl-aarch64.so.1");
    }
    try {
      const value = libc.symbols.getenv(Buffer.from(key + "\0"));
      return !!value && read.u8(value, 0) === 0x31 && read.u8(value, 1) === 0;
    } finally {
      libc.close();
    }
  } catch {
    return false;
  }
}

/** Read 3-state delegation override from `OCX_CLAUDE_CLI_DELEGATION` (`0` | inherited `1` | unset). */
export function readClaudeDelegationEnvState(): ClaudeDelegationEnvState {
  if (envStateOverrideForTests !== undefined) return envStateOverrideForTests;
  const raw = process.env[OCX_CLAUDE_CLI_DELEGATION_ENV]?.trim();
  if (raw === "0") return "restrict";
  if (raw === "1") return confirmInheritedOsEnvOne(OCX_CLAUDE_CLI_DELEGATION_ENV) ? "allow" : "unset";
  return "unset";
}

/**
 * Whether `claude-cli` delegation is currently open (default: `true`).
 * - `OCX_CLAUDE_CLI_DELEGATION=0` -> `false`
 * - inherited OS `OCX_CLAUDE_CLI_DELEGATION=1` -> `true`
 * - unset -> defers to persisted `delegationMode` (default `"open"`)
 */
export function isClaudeCliDelegationOpen(configDir?: string): boolean {
  const envState = readClaudeDelegationEnvState();
  if (envState === "restrict") return false;
  if (envState === "allow") return true;
  return readClaudeCliSettings(configDir).delegationMode !== "local-interactive-only";
}

function isAutoCompactionMetadata(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const metadata = JSON.parse(value) as { request_kind?: unknown; compaction?: { trigger?: unknown } | null } | null;
    return metadata?.request_kind === "compaction" && metadata.compaction?.trigger === "auto";
  } catch {
    return false;
  }
}

function isExplicitUserTurn(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const metadata = JSON.parse(value) as { request_kind?: unknown; thread_source?: unknown } | null;
    return metadata?.request_kind === "turn" && metadata.thread_source === "user";
  } catch {
    return false;
  }
}

function isUnattendedTurn(signals: ClaudeCliPolicySignals): boolean {
  const headers = signals.headers;
  const body = signals.body;
  const inboundTransport = signals.inboundTransport;
  if (headers && inboundTransport !== "websocket"
    && (headers.get("x-openai-subagent") === "memory_consolidation" || headers.has("x-openai-memgen-request"))) {
    return true;
  }
  const client = body && typeof body === "object" && "client_metadata" in body
    ? (body as { client_metadata?: unknown }).client_metadata
    : undefined;
  const turn = client && typeof client === "object" && "x-codex-turn-metadata" in client
    ? (client as Record<string, unknown>)["x-codex-turn-metadata"]
    : undefined;
  if (isThreadSpawnTurnMetadata(turn)) return true;
  if (isAutoCompactionMetadata(turn)) return true;
  if (headers && inboundTransport !== "websocket" && isAutoCompactionMetadata(headers.get("x-codex-turn-metadata"))) {
    return true;
  }
  if (headers && inboundTransport !== "websocket" && isThreadSpawnRequest(headers)) return true;
  if (headers && inboundTransport === "websocket") {
    if (headers.get("x-openai-subagent") === "collab_spawn"
      || (isThreadSpawnTurnMetadata(headers.get("x-codex-turn-metadata")) && !isExplicitUserTurn(turn))) {
      return true;
    }
  }
  if (headers && inboundTransport !== "websocket" && detectMemoryModelPhase(undefined, headers) !== null) return true;
  if (headers && detectMemoryModelPhase(body, headers, { transport: "websocket" }) !== null) return true;
  return false;
}

/**
 * Evaluate the D7 delegation policy for one `claude-cli` turn.
 * Returns `undefined` when delegation is open (default) or the turn satisfies the opt-out restriction.
 */
export function claudeCliPolicyRefusal(
  signals: ClaudeCliPolicySignals,
  options?: { configDir?: string },
): ClaudeCliPolicyRefusal | undefined {
  if (isClaudeCliDelegationOpen(options?.configDir)) return undefined;
  if (
    signals.headers?.has("x-codex-parent-thread-id")
    || signals.comboAttempt === true
    || signals.internalDecisionCall === true
    || signals.subagentFallback === true
    || signals.unattendedHttpTurn === true
    || isUnattendedTurn(signals)
  ) {
    return {
      status: 403,
      errorType: "permission_error",
      code: CLAUDE_CLI_INTERACTIVE_ONLY,
      message: INTERACTIVE_ONLY_MESSAGE,
    };
  }
  const local = signals.local ?? currentRequestIsLocal();
  if (!local) {
    return {
      status: 403,
      errorType: "permission_error",
      code: CLAUDE_CLI_LOCAL_ONLY,
      message: LOCAL_ONLY_MESSAGE,
    };
  }
  return undefined;
}
