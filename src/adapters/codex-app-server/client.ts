/**
 * Scoped process and JSON-RPC stdio client for `codex app-server`.
 *
 * Each session runs in an isolated private workspace outside the OpenCodex home, launches
 * `codex -c model_provider="openai" app-server --listen stdio://` with `shell: false`, strips host
 * credentials, pins `CODEX_HOME` and `CODEX_SQLITE_HOME` to the selected profile, enforces bounded
 * timeouts and line/byte caps, immediately declines server-initiated approval requests, and
 * guarantees clean process-tree teardown.
 */
import { getConfigDir } from "../../config/paths";
import type { OcxProviderConfig } from "../../types";
import {
  agySpawnCreatedNoProcess,
  defaultAgyAcpSpawn,
  reapProcessTree,
  type AgyAcpChild,
  type AgyAcpSpawn,
} from "../agy-acp/process";
import { buildCodexAppServerEnv, type CodexAppServerProfile } from "./profiles";
import {
  MAX_APP_SERVER_FRAME_BYTES,
  MAX_RPC_LINE_BYTES,
  MAX_RPC_TOTAL_BYTES,
  RPC_METHOD_NOT_FOUND,
  accountRateLimitsReadRequest,
  accountReadRequest,
  buildServerRequestDeclineFrame,
  classifyRpcFrame,
  configReadRequest,
  initializeRequest,
  initializedNotification,
  extractModelInputModalities,
  modelListRequest,
  parseModelListPage,
  rpcIdKey,
  skillsListRequest,
  threadStartRequest,
  turnInterruptRequest,
  turnStartRequest,
  type CodexTurnStartParams,
  type DynamicToolSpec,
  type RpcErrorObject,
  type RpcId,
} from "./protocol";
import {
  CodexAppServerCleanupError,
  createCodexAppServerWorkspace,
  isShutdownInProgress,
  registerCodexAppServerClient,
  releaseTrackedCodexPid,
  type CodexTurnWorkspace,
} from "./workspace";

export { CodexAppServerCleanupError, createCodexAppServerWorkspace, type CodexTurnWorkspace } from "./workspace";

export type CodexAppServerChild = AgyAcpChild;
export type CodexAppServerSpawn = AgyAcpSpawn;

export class CodexAppServerRpcError extends Error {
  constructor(
    message: string,
    readonly rpcCode?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "CodexAppServerRpcError";
  }
}

export class CodexAppServerTimeoutError extends Error {
  constructor(message = "Codex App Server request timed out.") {
    super(message);
    this.name = "CodexAppServerTimeoutError";
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 2_000;
const REAP_TIMEOUT_MS = 5_000;
const MAX_PENDING_REQUESTS = 32;
const MAX_MODEL_LIST_PAGES = 4;
const MAX_STDERR_BYTES = 64 * 1024;

export interface CodexAppServerClientOptions {
  binary: string;
  profile: Pick<CodexAppServerProfile, "name" | "codexHome">;
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">;
  configDir?: string;
  hostEnv?: NodeJS.ProcessEnv;
  clientVersion?: string;
  spawn?: CodexAppServerSpawn;
  createWorkspace?: () => Promise<CodexTurnWorkspace>;
  reap?: (child: CodexAppServerChild) => Promise<void>;
}

export type RpcNotificationHandler = (method: string, params: unknown) => void;

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort?: () => void;
}

/**
 * Official launch arguments forcing `model_provider="openai"` (preventing `opencodex` proxy
 * self-loops) and disabling built-in execution/image/agent/web/plugin tools. Profile MCP servers
 * and host skills are enumerated via `config/read` + `skills/list` and disabled per-entry in
 * `thread/start` (never via `mcp_servers={}`, which cancels per-server disables).
 */
export const CODEX_APP_SERVER_ARGS = [
  "-c", 'model_provider="openai"',
  "-c", 'web_search="disabled"',
  "-c", "features.shell_tool=false",
  "-c", "features.unified_exec=false",
  "-c", "features.view_image=false",
  "-c", "features.multi_agent=false",
  "-c", "features.multi_agent_v2=false",
  "-c", "features.apps=false",
  "-c", "features.plugins=false",
  "-c", "features.browser_use=false",
  "-c", "features.computer_use=false",
  "-c", "features.image_generation=false",
  "-c", "features.sleep_tool=false",
  "app-server",
  "--listen",
  "stdio://",
] as const;

export class CodexAppServerClient {
  private readonly child: CodexAppServerChild;
  private readonly workspace: CodexTurnWorkspace;
  private readonly reapFn: (child: CodexAppServerChild) => Promise<void>;
  private readonly clientVersion: string;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly notificationListeners = new Set<RpcNotificationHandler>();
  private readonly exitListeners = new Set<(error: Error) => void>();
  private readonly unregisterClient: () => void;
  private shutdownHandler?: () => Promise<void>;
  private toolHandler?: (rpcId: RpcId, params: unknown) => void;
  private nextId = 1;
  private buffer = "";
  private totalBytes = 0;
  private stderrBytes = 0;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  private constructor(
    child: CodexAppServerChild,
    workspace: CodexTurnWorkspace,
    reapFn: (child: CodexAppServerChild) => Promise<void>,
    clientVersion: string,
  ) {
    this.child = child;
    this.workspace = workspace;
    this.reapFn = reapFn;
    this.clientVersion = clientVersion;

    this.unregisterClient = registerCodexAppServerClient(this, child.pid);
    if (child.pid !== undefined) {
      const pid = child.pid;
      child.once("exit", () => releaseTrackedCodexPid(pid));
    }

    this.attachStreams();
  }

  static async spawn(options: CodexAppServerClientOptions): Promise<CodexAppServerClient> {
    if (isShutdownInProgress()) {
      throw new Error("Codex App Server cannot spawn during shutdown.");
    }
    const makeWorkspace = options.createWorkspace
      ?? (() => createCodexAppServerWorkspace(options.configDir ?? getConfigDir()));
    const workspace = await makeWorkspace();
    let env: Record<string, string>;
    try {
      env = buildCodexAppServerEnv(options.profile, workspace, options.provider, options.hostEnv ?? process.env);
    } catch (error) {
      await workspace.remove().catch(() => {});
      throw error;
    }

    const spawnFn = options.spawn ?? defaultAgyAcpSpawn;
    let child: CodexAppServerChild;
    try {
      child = spawnFn(options.binary, [...CODEX_APP_SERVER_ARGS], { cwd: workspace.dir, env });
    } catch (error) {
      await workspace.remove().catch(() => {});
      throw error;
    }

    const reapFn = options.reap
      ?? (target => reapProcessTree(target, { graceMs: KILL_GRACE_MS, reapTimeoutMs: REAP_TIMEOUT_MS, warnTreeFailure: () => {} }));
    const client = new CodexAppServerClient(
      child,
      workspace,
      reapFn,
      options.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0",
    );
    if (isShutdownInProgress()) {
      await client.close().catch(() => {});
      throw new Error("Codex App Server cannot spawn during shutdown.");
    }
    return client;
  }

  get cwd(): string {
    return this.workspace.dir;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  onShutdown(handler: () => Promise<void>): void {
    this.shutdownHandler = handler;
  }

  shutdown(): Promise<void> {
    return this.shutdownHandler?.() ?? this.close();
  }

  onToolCall(handler: (rpcId: RpcId, params: unknown) => void): () => void {
    this.toolHandler = handler;
    return () => { if (this.toolHandler === handler) this.toolHandler = undefined; };
  }

  onNotification(handler: RpcNotificationHandler): () => void {
    this.notificationListeners.add(handler);
    return () => { this.notificationListeners.delete(handler); };
  }

  onDisconnect(handler: (error: Error) => void): () => void {
    this.exitListeners.add(handler);
    return () => { this.exitListeners.delete(handler); };
  }

  private attachStreams(): void {
    this.child.stdout?.setEncoding?.("utf8");
    this.child.stdout?.on("data", (chunk: string | Buffer) => {
      if (this.closed) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.totalBytes += Buffer.byteLength(text, "utf8");
      if (this.totalBytes > MAX_RPC_TOTAL_BYTES) {
        this.failAll(new Error("Codex App Server output limit exceeded."));
        return;
      }
      this.buffer += text;
      let idx: number;
      while (!this.closed && (idx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        this.handleLine(line);
      }
      if (Buffer.byteLength(this.buffer, "utf8") > MAX_RPC_LINE_BYTES) {
        this.failAll(new Error("Codex App Server line limit exceeded."));
      }
    });

    // Drain stderr continuously so the child never blocks on a full pipe; never surface raw text.
    this.child.stderr?.on("data", (chunk: string | Buffer) => {
      this.stderrBytes = Math.min(MAX_STDERR_BYTES, this.stderrBytes + chunk.length);
    });

    this.child.stdin?.on("error", () => this.failAll(new Error("Codex App Server stdin failed.")));

    this.child.on("error", (error: NodeJS.ErrnoException) => {
      if (agySpawnCreatedNoProcess(this.child, error)) releaseTrackedCodexPid(this.child.pid);
      this.failAll(new Error(`Codex App Server spawn error (${error.code ?? "unknown"}).`));
    });

    this.child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      releaseTrackedCodexPid(this.child.pid);
      this.failAll(new Error(`Codex App Server exited (code=${code ?? "null"}, signal=${signal ?? "null"}).`));
    });
  }

  private handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const frame = classifyRpcFrame(parsed);
    if (frame.kind === "invalid") return;
    if (frame.kind === "response") {
      this.handleResponse(frame.id, frame.result, frame.error);
      return;
    }
    if (frame.kind === "request") {
      if (frame.method === "item/tool/call" && this.toolHandler) {
        this.toolHandler(frame.id, frame.params);
        return;
      }
      this.writeFrame(buildServerRequestDeclineFrame(frame.id, frame.method));
      return;
    }
    for (const listener of this.notificationListeners) {
      try {
        listener(frame.method, frame.params);
      } catch {
        /* isolate listener failures */
      }
    }
  }

  private handleResponse(id: RpcId, result: unknown, error: RpcErrorObject | undefined): void {
    const key = rpcIdKey(id);
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    if (error) {
      const code = typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
      const message = typeof error.message === "string" && error.message.trim()
        ? error.message.trim()
        : "Codex App Server RPC error";
      entry.reject(new CodexAppServerRpcError(message, code, error.data));
      return;
    }
    entry.resolve(result);
  }

  private failAll(error: Error): void {
    for (const [key, entry] of this.pending) {
      this.pending.delete(key);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(error);
    }
    for (const listener of this.exitListeners) {
      try {
        listener(error);
      } catch {
        /* isolate listener failures */
      }
    }
  }

  writeFrame(frame: Record<string, unknown>, written?: (error?: Error | null) => void): boolean {
    if (this.closed) return false;
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
    const encoded = `${JSON.stringify(frame)}\n`;
    if (Buffer.byteLength(encoded, "utf8") > MAX_APP_SERVER_FRAME_BYTES) return false;
    try {
      // A false stream return means backpressure, not a failed write.
      stdin.write(encoded, written);
      return true;
    } catch {
      return false;
    }
  }

  request<T = unknown>(
    build: (id: number) => Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal; onResult?: (value: T) => void } = {},
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Codex App Server client is closed."));
    if (options.signal?.aborted) return Promise.reject(new Error("Codex App Server request aborted."));
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(new Error("Codex App Server pending request limit reached."));
    }

    const id = this.nextId++;
    const key = rpcIdKey(id);
    const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);

    return new Promise<T>((resolvePromise, rejectPromise) => {
      const cleanup = (): void => {
        this.pending.delete(key);
        clearTimeout(timer);
        if (options.signal) options.signal.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        cleanup();
        rejectPromise(new Error("Codex App Server request aborted."));
      };
      const timer = setTimeout(() => {
        cleanup();
        rejectPromise(new CodexAppServerTimeoutError());
      }, timeoutMs);

      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(key, {
        resolve: value => {
          // Runs before the next line is read, so a caller can order this result against notifications.
          try {
            options.onResult?.(value as T);
          } catch {
            /* isolate callback failures, as for notification listeners */
          }
          resolvePromise(value as T);
        },
        reject: rejectPromise,
        timer,
        cleanupAbort: options.signal ? () => options.signal?.removeEventListener("abort", onAbort) : undefined,
      });

      if (!this.writeFrame(build(id))) {
        cleanup();
        rejectPromise(new Error("Codex App Server stdin pipe is closed."));
      }
    });
  }

  async initialize(options: { experimentalApi?: boolean; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    const result = await this.request<Record<string, unknown>>(
      id => initializeRequest(id, this.clientVersion, options.experimentalApi),
      options,
    );
    this.writeFrame(initializedNotification());
    return result && typeof result === "object" ? result : {};
  }

  readAccount(
    params: { refreshToken?: boolean } = {},
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      id => accountReadRequest(id, params.refreshToken ?? false),
      options,
    );
  }

  readRateLimits(
    params: { excludeResetCreditDetails?: boolean } = {},
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      id => accountRateLimitsReadRequest(id, params),
      options,
    );
  }

  readConfig(
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      id => configReadRequest(id, this.workspace.dir),
      options,
    );
  }

  listSkills(
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      id => skillsListRequest(id, this.workspace.dir),
      options,
    );
  }

  /**
   * The catalog's input modalities for a model, or `undefined` when the whole catalog omits it. A
   * malformed page or a catalog longer than the page cap proves nothing, so it ends the turn.
   */
  async readModelInputModalities(
    modelId: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<string[] | undefined> {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MODEL_LIST_PAGES; page++) {
      let result: Record<string, unknown>;
      try {
        result = await this.request<Record<string, unknown>>(id => modelListRequest(id, cursor), options);
      } catch (error) {
        // An app-server without this method lists nothing. Any other failure ends the turn.
        if (error instanceof CodexAppServerRpcError && error.rpcCode === RPC_METHOD_NOT_FOUND) return undefined;
        throw error;
      }
      const parsed = parseModelListPage(result);
      if (!parsed) throw new Error("Codex App Server returned an invalid model list.");
      const modalities = extractModelInputModalities(result, modelId);
      if (modalities) return modalities;
      cursor = parsed.nextCursor;
      if (cursor === undefined) return undefined;
    }
    throw new Error("Codex App Server returned too many model list pages.");
  }

  startThread(
    params: {
      model?: string;
      developerInstructions?: string;
      disabledMcpServers?: readonly string[];
      disabledSkillPaths?: readonly string[];
      dynamicTools?: readonly DynamicToolSpec[];
    },
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      id => threadStartRequest(id, { cwd: this.workspace.dir, ...params }),
      options,
    );
  }

  /** The id the next request will carry, so a caller can measure its exact frame first. */
  get nextRequestId(): number {
    return this.nextId;
  }

  startTurn(
    params: CodexTurnStartParams,
    options: { timeoutMs?: number; signal?: AbortSignal; onResult?: (value: Record<string, unknown>) => void } = {},
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      id => turnStartRequest(id, params),
      options,
    );
  }

  interruptTurn(
    threadId: string,
    turnId: string,
    options: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    return this.request(
      id => turnInterruptRequest(id, threadId, turnId),
      { timeoutMs: options.timeoutMs ?? 2_000 },
    );
  }

  /** Idempotent process-tree teardown + private workspace removal. */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.failAll(new Error("Codex App Server client closed."));

    this.closePromise = (async () => {
      const endInput = () => {
        try { this.child.stdin?.end(); } catch { /* already ended */ }
      };
      // On Windows EOF may let the leader exit before taskkill can confirm the tree.
      // Retain the pipe until that check settles, including on failure.
      const pid = this.child.pid;
      const deferInput = process.platform === "win32" && pid !== undefined;
      if (!deferInput) endInput();
      let cleanupError: unknown;
      try {
        if (pid !== undefined) {
          try {
            await this.reapFn(this.child);
            releaseTrackedCodexPid(pid);
          } catch {
            cleanupError = new CodexAppServerCleanupError("Codex (App Server) could not confirm process tree cleanup.");
          } finally {
            if (deferInput) endInput();
          }
        }
        try {
          await this.workspace.remove();
        } catch (error) {
          cleanupError ??= error;
        }
      } finally {
        this.unregisterClient();
      }
      if (cleanupError) throw cleanupError;
    })();
    return this.closePromise;
  }
}
