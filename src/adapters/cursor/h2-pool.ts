import http2 from "node:http2";
import { registerOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";

const DEFAULT_MAX_SESSIONS = 8;
const SESSION_CLOSE_TIMEOUT_MS = 2_000;

interface PoolEntry {
  readonly session: http2.ClientHttp2Session;
  readonly streams: Set<http2.ClientHttp2Stream>;
  usable: boolean;
}

/**
 * HTTP/2 connection pool for Cursor Connect DISCOVERY calls (GetUsableModels).
 * Sessions are keyed by origin (scheme+host+port) and reused to avoid fresh
 * TCP+TLS per call. The Run path deliberately dials its own session: Run
 * streams are long-lived bidi whose lifecycle/EOF semantics are owned by
 * live-transport (see devlog 260822_senpi_cursor_transfer/190 — Run-path
 * pooling is a separate, deliberate unit if ever taken).
 */
export class CursorH2SessionPool {
  private readonly entries = new Map<string, PoolEntry>();
  private closed = false;

  constructor(private readonly maxSessions = DEFAULT_MAX_SESSIONS) {}

  /**
   * Lazily registered on first use so a process that never talks to Cursor registers
   * nothing (optional-subsystem doctrine). The seam is synchronous and best-effort;
   * shutdown() is fire-and-forget there because lifecycle's drainAndShutdown runs
   * under its own absolute deadline.
   */
  private armShutdownHook: (() => void) | undefined = () => {
    this.armShutdownHook = undefined;
    registerOptionalShutdownHook("cursor-h2-pool", () => { void this.shutdown(); });
  };

  request(
    url: string,
    headers: http2.OutgoingHttpHeaders,
    credentialScope?: string,
  ): http2.ClientHttp2Stream {
    if (this.closed) throw new Error("Cursor H2 session pool is closed");
    this.armShutdownHook?.();
    const origin = new URL(url).origin;
    const poolKey = credentialScope ? `${origin}\0${credentialScope}` : origin;
    const entry = this.usableEntry(poolKey) ?? this.createEntry(origin, poolKey);
    try {
      const stream = entry.session.request(headers);
      entry.streams.add(stream);
      stream.once("close", () => { entry.streams.delete(stream); });
      return stream;
    } catch (error) {
      this.drain(entry, true);
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending: Promise<void>[] = [];
    for (const entry of [...this.entries.values()]) {
      for (const stream of [...entry.streams]) stream.destroy();
      entry.session.close();
      if (entry.session.destroyed) continue;
      pending.push(new Promise<void>(resolve => {
        const timer = setTimeout(resolve, SESSION_CLOSE_TIMEOUT_MS);
        timer.unref?.();
        entry.session.once("close", () => { clearTimeout(timer); resolve(); });
      }));
    }
    this.entries.clear();
    await Promise.all(pending);
  }

  get size(): number { return this.entries.size; }

  private usableEntry(poolKey: string): PoolEntry | undefined {
    const entry = this.entries.get(poolKey);
    if (!entry) return undefined;
    if (entry.usable && !entry.session.closed && !entry.session.destroyed) return entry;
    this.drain(entry, false);
    return undefined;
  }

  private createEntry(origin: string, poolKey = origin): PoolEntry {
    const session = http2.connect(origin);
    const entry: PoolEntry = {
      session,
      streams: new Set(),
      usable: true,
    };
    this.entries.set(poolKey, entry);
    session.once("goaway", (errorCode: number, lastStreamID: number) => {
      this.evictOnGoaway(entry, errorCode, lastStreamID);
    });
    session.once("frameError", () => { this.drain(entry, true); });
    session.on("error", () => { this.drain(entry, false); });
    session.once("close", () => {
      // Identity check: a stale close event from an old session must not evict
      // a healthy replacement entry that was created after drain() removed the old one.
      if (this.entries.get(poolKey) === entry) this.entries.delete(poolKey);
    });
    // Enforce bound: evict oldest when over capacity.
    while (this.entries.size > this.maxSessions) {
      const oldest = this.entries.keys().next().value;
      if (!oldest || oldest === poolKey) break;
      const old = this.entries.get(oldest);
      if (old) this.drain(old, true);
    }
    return entry;
  }

  /**
   * RFC 7540 §6.8 GOAWAY handling: stop admitting new requests immediately by removing the session
   * from the pool, destroy streams above `lastStreamID` (or every stream on a non-zero error code),
   * and let accepted in-flight streams finish gracefully before closing the session.
   */
  private evictOnGoaway(entry: PoolEntry, errorCode: number, lastStreamID: number): void {
    entry.usable = false;
    this.removeEntry(entry);
    for (const stream of [...entry.streams]) {
      if (errorCode !== 0 || stream.id === undefined || stream.id > lastStreamID) {
        entry.streams.delete(stream);
        stream.destroy();
      }
    }
    entry.session.close();
  }

  private removeEntry(entry: PoolEntry): void {
    for (const [key, value] of this.entries) {
      if (value === entry) { this.entries.delete(key); break; }
    }
  }

  private drain(entry: PoolEntry, closeSession: boolean): void {
    entry.usable = false;
    for (const stream of [...entry.streams]) stream.destroy();
    entry.streams.clear();
    if (closeSession) entry.session.close();
    this.removeEntry(entry);
  }
}

/** Shared singleton pool for all Cursor adapter H2 traffic. */
export const cursorH2Pool = new CursorH2SessionPool();
