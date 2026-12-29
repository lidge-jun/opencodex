import type { OcxProviderConfig } from "../../types";
import type { CursorClientMessage, CursorRunRequest, CursorServerMessage } from "./types";
import type { TranslatorBudget } from "../../lib/translator-budget";

export interface CursorTransport {
  run(request: CursorRunRequest, signal?: AbortSignal): AsyncIterable<CursorServerMessage>;
  writeClient(message: CursorClientMessage): void | Promise<void>;
  close?(): void | Promise<void>;
  /** Whether the run request has been committed to the wire. */
  requestCommitted?(): boolean;
  /** Last ConversationStateStructure captured from conversationCheckpointUpdate on this transport. */
  capturedConversationCheckpoint?(): Uint8Array | undefined;
}

export interface CursorTransportFactoryInput {
  provider: OcxProviderConfig;
  translatorBudget: TranslatorBudget;
  headers?: Headers;
  /** Router-prepared fetch that preserves provider overrides and per-request pacing. */
  fetch?: typeof globalThis.fetch;
  /** Consumes the run's admission and publishes its receipt at transport dispatch. */
  onRunDispatch?: () => void;
  /** Pre-first-frame deadline (dial + first server frame). Defaults to 30s when omitted. */
  firstFrameTimeoutMs?: number;
  /** Grace (ms) between close() and the force-destroy fallback after a first-frame timeout. Defaults to 1s. */
  timeoutDestroyGraceMs?: number;
  /** T04 watchdog: maximum inbound decoded-frame silence (ms) after the first frame before the turn is failed. */
  streamSilenceFailMs?: number;
  /** T04 watchdog: maximum heartbeat/checkpoint-only traffic (ms) without turn progress before the turn is failed. */
  streamHeartbeatOnlyFailMs?: number;
  /**
   * Grace window (ms) before a drained client-tool turn is finalized, so a sibling tool call
   * announced in a later receive chunk can revoke a premature finalize. Defaults to 50ms.
   */
  clientToolFinalizeGraceMs?: number;
  /** True when inbound request text carries the legacy Codex full-access sandbox marker. */
  requestDeclaresFullAccess?: boolean;
  /** Stable Cursor Connect `x-session-id` across transport rebuilds for the same client thread. */
  sessionId?: string;
  /**
   * Test-only clock for the T04 inbound stream-health watchdog. That is an assertion about how busy
   * the machine is, and it failed in the unsharded macOS lane for exactly that reason while the
   * watchdog was working correctly.
   */
  streamHealthClock?: CursorStreamHealthClock;
}

/** The three time primitives the T04 watchdog uses. Production binds all three to the globals. */
export interface CursorStreamHealthClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

export type CursorTransportFactory = (input: CursorTransportFactoryInput) => CursorTransport;

export class CursorTransportDisabledError extends Error {
  readonly code = "cursor_transport_disabled";

  constructor(message = "live Cursor transport is disabled") {
    super(message);
    this.name = "CursorTransportDisabledError";
  }
}

export function createDisabledCursorTransport(): CursorTransport {
  return {
    async *run() {
      throw new CursorTransportDisabledError();
    },
    writeClient() {},
    close() {},
  };
}
