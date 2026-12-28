/**
 * Shared management-plane client for headless CLI commands.
 *
 * [Decision Log]
 * - 목적과 의도: GUI가 사용하는 관리 기능을 CLI에서도 같은 검증과 저장 경로로 제공한다.
 * - 기존 구현 및 제약 조건: 관리 API에 이미 도메인 검증과 live-config 갱신이 있으나 CLI마다 fetch를 복제했다.
 * - 검토한 주요 대안: config.json 직접 수정, 각 CLI 모듈별 fetch 구현, 공용 관리 API client.
 * - 선택한 방식: identity-checked live proxy를 찾은 뒤 공용 client로 관리 API를 호출한다.
 * - 다른 대안 대신 이 방식을 선택한 이유: GUI/CLI의 검증 규칙이 갈라지지 않고 fallback port도 안전하게 찾는다.
 * - 장점, 단점 및 영향: 동작 일관성이 높아지는 대신 live 관리 명령은 실행 중인 proxy가 필요하다.
 */
import { discoverRuntimeCapabilities } from "../server/runtime-discovery";
import { findLiveProxy, probeHostname, type LivenessIo, type LiveProxy } from "../server/proxy-liveness";
import { runningProxyUpdateHeaders } from "../oauth/login-cli";
import { terminalSafeText } from "../lib/terminal-safe-text";
import { redactSecretArgs } from "./secret-args";
import type { LinkHomeDeps } from "../client/link-home";
export { redactSecretArgs };

export type CliStdin = NodeJS.ReadableStream & { isTTY?: boolean; readableEnded?: boolean };

export const MAX_LINK_CREDENTIAL_BYTES = 4 * 1024;

import type { AntigravityRiskSeams } from "../oauth/antigravity-risk";

export interface RuntimeApiDeps {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Test injection for commands that read a secret from stdin instead of argv. */
  stdinImpl?: CliStdin;
  stdinTimeoutMs?: number;
  /** Cancellation for bounded secret-byte reads; line readers retain their contract. */
  stdinSignal?: AbortSignal;
  /** Optional proxy liveness probe injection for commands that check or fall back around live runtime state. */
  findLiveProxy?: (io?: LivenessIo) => Promise<LiveProxy | null>;
  /** Remote Link Child: how allowlisted reads reach the Home (#6957). */
  linkHome?: LinkHomeDeps;
  /** Test seams for the Google Antigravity acknowledgement (agent detection, prompt visibility). */
  antigravityRisk?: AntigravityRiskSeams;
}

export class CliUsageError extends Error {
  constructor(message: string, readonly usage?: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export const PROXY_NOT_RUNNING_MESSAGE = "Proxy is not running. Start the intended proxy with: ocx start. No request was sent.";

export class RuntimeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
    /** Local discovery refusals occur before the management request is sent. */
    readonly code?: "proxy_not_running" | "client_role_management_unavailable" | "link_child_management_unavailable",
  ) {
    super(message);
    this.name = "RuntimeApiError";
  }
}

/**
 * Refusal for a management request that resolved to a connected-client machine listener.
 *
 * A connected client runs `src/client/machine-listener.ts`, which binds the SAME address the
 * standalone proxy would (`port ?? config.port ?? 10100`) and answers `/healthz` as opencodex.
 * Liveness therefore finds it — correctly, it is our process — but it serves only
 * `/api/machine/*` and returns a JSON 404 for every other `/api/*` path. Before this refusal
 * every management-backed subcommand on such a machine died on that opaque 404:
 * `{"error":"not_found","method":"PUT","path":"/api/custom-models/<id>"}`, one character away
 * from the real handler's unknown-id `{"error":"not found"}` and indistinguishable from it
 * (#4662). The role was already on the wire; only the parser was throwing it away.
 *
 * 503 rather than 404: the management plane is unavailable here, the resource is not missing,
 * and `runCliAction` maps 404 to exit 4 ("no such thing") — the wrong answer to give a script.
 */
function clientRoleManagementRefusal(port: number): string {
  return [
    `The opencodex listener on port ${port} is running in the client role. It serves only the machine routes (/api/machine/*), so this machine has no management API to call.`,
    "Custom-model edits and other management changes are made on the hub this machine is connected to: run the command there, or use the hub dashboard (the dashboard on this machine relays to it when the connection uses the relay transport).",
    "To change this machine's own configuration instead: edit customModels in config.json, then run: ocx sync",
  ].join("\n");
}

export async function runtimeBaseUrl(
  deps: RuntimeApiDeps = {},
  discovery?: Pick<LivenessIo, "deadlineAt" | "signal">,
): Promise<string> {
  if (deps.baseUrl) return deps.baseUrl.replace(/\/$/, "");
  const live = await (deps.findLiveProxy ?? findLiveProxy)(discovery);
  if (!live) throw new RuntimeApiError(PROXY_NOT_RUNNING_MESSAGE, 503, null, "proxy_not_running");
  // The role comes from the same identity-checked /healthz body liveness already parsed, so
  // this costs no extra request. Only the client role is refused: an absent role is a
  // standalone or hub proxy (or a legacy body that predates the field), and both serve /api/*.
  if (live.role === "client") {
    // A Remote Link Child has no relay transport to point at; it names its Home instead (#6957).
    const { readLinkChildContext, linkChildRefusal } = await import("./link-child");
    const link = readLinkChildContext();
    if (link) throw new RuntimeApiError(linkChildRefusal(link), 503, null, "link_child_management_unavailable");
    throw new RuntimeApiError(clientRoleManagementRefusal(live.port), 503, null, "client_role_management_unavailable");
  }
  await discoverRuntimeCapabilities(live, {
    signal: discovery?.signal,
    timeoutMs: discovery?.deadlineAt === undefined ? undefined : Math.min(4000, discovery.deadlineAt - Date.now()),
  });
  return `http://${probeHostname(live.hostname)}:${live.port}`;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function integrationRecoveryMessage(reason: string | undefined): string | undefined {
  switch (reason) {
    case "not_installed": return "The client is not installed. Run: ocx integration client status.";
    case "non_loopback": return "The integration requires a loopback destination. Run: ocx integration client status.";
    case "drift_requires_confirm": return "The client configuration changed. Run `ocx integration client status` before explicitly confirming restore.";
    case "snapshot_expired": return "The recovery snapshot expired. Run `ocx integration client status` before creating a new change.";
    case "superseded_store": return "The client uses a different configuration store. Run `ocx integration client status`, then disable and enable the selected client.";
    case "unsafe": return "The client config path is unsafe to edit (for example a link or a competing file). Run `ocx integration client status` to see the affected path.";
    case "conflict": return "The client config no longer matches the recorded ownership. Run `ocx integration client status`; add --overwrite-conflict to enable only if replacing it is intended.";
    case "write_failed": return "The client config write failed. Run `ocx integration client status` before retrying.";
    default: return undefined;
  }
}

/**
 * Integration writer detail is the only server prose this client appends beside the primary
 * error. Scope it to the normalized request pathname (dot segments resolved, no query) and to
 * an unredirected response so no other route's body can ride along.
 */
function isIntegrationRoute(path: string, response: Response): boolean {
  if (response.redirected) return false;
  let pathname: string;
  try { pathname = new URL(path.startsWith("/") ? path : "/" + path, "http://cli.invalid").pathname; }
  catch { return false; }
  return /^\/api\/client-integrations(?:\/|$)/.test(pathname);
}

/**
 * Compose the operator-facing message from a management error body.
 *
 * The server states WHY a request was refused under `reason` and WHAT TO DO under
 * `hint` (see management-auth.ts, which sets both on a 503 when the management plane
 * is unavailable). Both were dropped here, so a fenced management plane was
 * indistinguishable from a generic failure and an operator had no way to tell a port
 * collision from an ACL refusal from a stopped proxy (#2698).
 *
 * A 404 body that carries both `method` and `path` is a different statement again: some
 * opencodex listener answered, and it does not route that request at all. Only the
 * connected-client machine listener emits that shape today (`json404` in
 * src/client/machine-listener.ts), and printing its bare `not_found` token read as though the
 * resource were missing — a real handler's unknown-id 404 says `not found`, one space apart
 * (#4662). Name the route instead, so any listener that does not serve a path stays legible
 * even if another one starts answering this way.
 */
function responseMessage(body: unknown, status: number, integrationRoute = false): string {
  if (typeof body === "string" && body.trim()) return body.trim().slice(0, 400);
  if (!body || typeof body !== "object") return `Management request failed (${status})`;
  const record = body as Record<string, unknown>;
  if (status === 404) {
    const method = stringField(record, "method");
    const path = stringField(record, "path");
    if (method && path) {
      return `This opencodex listener does not serve ${method.slice(0, 16)} ${path.slice(0, 200)}, so the request was refused before any handler ran (it is not a missing record). Check that the command is pointed at a proxy that serves the management API.`;
    }
  }
  let primary: string | undefined;
  for (const key of ["error", "message", "detail"]) {
    primary = stringField(record, key);
    if (primary) break;
  }
  const parts = [primary ?? `Management request failed (${status})`];
  // Integration mutation routes carry a writer explanation beside a generic error. Its prose is
  // server text (paths, upstream errors), so render fixed guidance keyed on the closed reason
  // code instead of echoing it; other management bodies keep their presentation contract.
  if (integrationRoute && stringField(record, "message") && stringField(record, "message") !== primary) {
    const fixed = integrationRecoveryMessage(stringField(record, "reason"));
    if (fixed) parts.push(`Details: ${fixed}`);
  }
  const reason = stringField(record, "reason");
  // A body of {ok:false, reason:"…"} with no `error` key used to degrade to the
  // generic line, discarding the only actionable field.
  if (reason && reason !== primary) parts.push(`reason: ${reason}`);
  const hint = stringField(record, "hint");
  if (hint && hint !== primary) parts.push(`hint: ${hint}`);
  const snapshotPath = stringField(record, "snapshotPath");
  const recovery = [
    ...(snapshotPath ? [`Backup: ${snapshotPath.slice(0, 32768)}`] : []),
    ...(record.residual === true ? ["Automatic recovery did not finish; check the client configuration before retrying."] : []),
  ];
  return [parts.join("\n").slice(0, 1200), ...recovery].join("\n");
}

export async function runtimeRequest<T = unknown>(
  path: string,
  init: RequestInit = {},
  deps: RuntimeApiDeps = {},
  options: { readTimeoutMs?: number } = {},
): Promise<T> {
  if (options.readTimeoutMs !== undefined && (init.method ?? "GET").toUpperCase() !== "GET") throw new Error("A read deadline requires GET");
  let baseUrl: string;
  try {
    baseUrl = await runtimeBaseUrl(deps, init.signal ? { signal: init.signal } : undefined);
  } catch (error) {
    if (!(error instanceof RuntimeApiError) || error.code !== "link_child_management_unavailable") throw error;
    // #6957: on a Remote Link Child an allowlisted read is answered by the Home over the link;
    // every other request is refused with the operation named, before anything is sent.
    const method = (init.method ?? "GET").toUpperCase();
    const { readLinkChildContext, linkChildReadable, linkChildRefusal, readLinkHomeJson } = await import("./link-child");
    const link = readLinkChildContext();
    if (!link) throw error;
    const pathname = new URL(path.startsWith("/") ? path : `/${path}`, "http://cli.invalid").pathname;
    if (!linkChildReadable(method, path)) {
      throw new RuntimeApiError(linkChildRefusal(link, `${method} ${pathname}`), 503, null, "link_child_management_unavailable");
    }
    const { status, body } = await readLinkHomeJson(link, path, deps.linkHome, init.signal ? { signal: init.signal } : {});
    if (status < 200 || status >= 300) throw new RuntimeApiError(responseMessage(body, status), status, body);
    return body as T;
  }
  const headers = runningProxyUpdateHeaders();
  for (const [key, value] of new Headers(init.headers).entries()) headers.set(key, value);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const deadline = options.readTimeoutMs === undefined ? undefined : AbortSignal.timeout(options.readTimeoutMs);
  const signal = deadline && init.signal ? AbortSignal.any([init.signal, deadline]) : deadline ?? init.signal;
  let response: Response;
  let text: string;
  let receivedHeaders = false;
  try {
    response = await fetchImpl(`${baseUrl}${path.startsWith("/") ? path : `/${path}`}`, { ...init, headers, signal });
    receivedHeaders = true;
    text = await response.text();
  } catch (error) {
    if (init.signal?.aborted && signal?.reason === init.signal.reason) throw init.signal.reason;
    if (deadline?.aborted && signal?.reason === deadline.reason) {
      throw new RuntimeApiError(`Management read timed out after ${options.readTimeoutMs} ms. Check \`ocx status\`.`, 503, null);
    }
    if (receivedHeaders) throw error;
    throw new RuntimeApiError(
      `Management API is unreachable: ${error instanceof Error ? error.message : String(error)}`,
      503,
      null,
    );
  }
  let body: unknown = null;
  if (text) {
    try { body = JSON.parse(text); }
    catch { body = text; }
  }
  if (!response.ok) {
    throw new RuntimeApiError(responseMessage(body, response.status, isIntegrationRoute(path, response)), response.status, body);
  }
  return body as T;
}

export function takeFlag(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index === -1) return false;
  args.splice(index, 1);
  return true;
}

/** Unicode dashes that copy-paste and IME input substitute for ASCII `-`. */
const DASH_CLASS = /[\u2010-\u2015\u2212]/g;

/**
 * True for `--json`, `--json=true`, `-json`, and Unicode-dash spellings.
 * Matching only the exact token `--json` is the same defect logout had: each
 * spelling that slips through is a silent success (or, for doctor, prose on
 * stdout after the caller asked for JSON).
 */
export function isJsonOption(arg: string): boolean {
  const body = arg.replace(DASH_CLASS, "-").replace(/^-+/, "");
  return body === "json" || body.startsWith("json=");
}

/** Remove one JSON-request spelling from `args`. Returns whether one was present. */
export function takeJsonFlag(args: string[]): boolean {
  const index = args.findIndex(isJsonOption);
  if (index === -1) return false;
  args.splice(index, 1);
  return true;
}

export function takeOption(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new CliUsageError(`${flag} requires a value`);
  args.splice(index, 2);
  return value;
}

/** Consume one boolean option using the supported on/off synonyms; reject other values. */
export function takeBooleanOption(args: string[], flag: string): boolean | undefined {
  const raw = takeOption(args, flag);
  if (raw === undefined) return undefined;
  if (["on", "true", "yes", "1", "enabled"].includes(raw.toLowerCase())) return true;
  if (["off", "false", "no", "0", "disabled"].includes(raw.toLowerCase())) return false;
  throw new CliUsageError(`${flag} must be on or off`);
}

/** Parse a decimal safe integer, allowing separators only between digits. */
export function takeIntegerOption(args: string[], flag: string, options: { min?: number; max?: number } = {}): number | undefined {
  const raw = takeOption(args, flag);
  if (raw === undefined) return undefined;
  const decimal = raw.trim();
  const value = /^[+-]?\d+(?:[_,]\d+)*$/.test(decimal) ? Number(decimal.replace(/[_,]/g, "")) : NaN;
  const { min, max } = options;
  if (!Number.isSafeInteger(value) || value < (min ?? Number.MIN_SAFE_INTEGER) || value > (max ?? Number.MAX_SAFE_INTEGER)) {
    const bound = min !== undefined && max !== undefined ? ` between ${min} and ${max}` : min !== undefined ? ` >= ${min}` : max !== undefined ? ` <= ${max}` : "";
    throw new CliUsageError(`${flag} must be an integer${bound}`);
  }
  return value;
}

export function csv(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return [...new Set(value.split(",").map(item => item.trim()).filter(Boolean))];
}

export interface RejectArgsOptions {
  /**
   * Report bare leftovers as `<redacted>`. Set by commands where a stray
   * positional is plausibly the credential itself — `ocx account code <p>`
   * takes one positional code, so a second one is echoed by the usage error
   * unless it is hidden. Flag-shaped leftovers stay visible, because a
   * mistyped flag is the thing the message needs to name.
   */
  redactValues?: boolean;
}

export function rejectArgs(args: string[], usage: string, options?: RejectArgsOptions): void {
  if (args.length > 0) {
    const shown = redactSecretArgs(args, options?.redactValues === true);
    throw new CliUsageError(`Unexpected argument(s): ${shown.join(" ")}`, usage);
  }
}

/**
 * `--flag value` or `--flag=value`, reporting which spelling was used.
 *
 * The equals form is accepted rather than rejected: rejecting it routes the
 * value through `rejectArgs`, and a caller who typed `--code=<secret>` would
 * see their credential echoed back. Accepting it lets the command warn about
 * the shell-history exposure without repeating the value.
 */
export function takeOptionWithSyntax(
  args: string[],
  flag: string,
): { value: string; inline: boolean } | undefined {
  const occurrences = args.filter(arg => arg === flag || arg.startsWith(`${flag}=`)).length;
  // Taking only the first occurrence would leave the second value in the
  // leftovers for rejectArgs to report. Say what is wrong without repeating
  // either value.
  if (occurrences > 1) throw new CliUsageError(`${flag} was given more than once`);

  const inlineIndex = args.findIndex(arg => arg.startsWith(`${flag}=`));
  if (inlineIndex !== -1) {
    const [raw] = args.splice(inlineIndex, 1) as [string];
    const value = raw.slice(flag.length + 1);
    if (!value) throw new CliUsageError(`${flag} requires a value`);
    return { value, inline: true };
  }
  const value = takeOption(args, flag);
  return value === undefined ? undefined : { value, inline: false };
}

/**
 * Read one line from stdin without it ever reaching argv.
 *
 * Same shape as `readStdinLine` in account-extended.ts: resolve on the first
 * newline, on end-of-stream, or reject on timeout, and always drop the
 * listeners so a caller that continues running does not leak them.
 */
export async function readSecretLine(deps: RuntimeApiDeps, label: string): Promise<string> {
  const input: CliStdin = deps.stdinImpl ?? process.stdin;
  const timeoutMs = deps.stdinTimeoutMs ?? 120_000;
  // A stream that already ended emits nothing more, so attaching listeners
  // would wait out the full timeout and then blame a slow paste. `echo … |
  // something-else | ocx account code <p>` reaches here that way.
  if (input.readableEnded === true) throw new CliUsageError(`${label} input was empty`);
  const line = await new Promise<string>((resolve, reject) => {
    let buffer = "";
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onData = (chunk: unknown) => {
      buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      const newline = buffer.search(/[\r\n]/);
      if (newline >= 0) finish(() => resolve(buffer.slice(0, newline).trim()));
    };
    const onEnd = () => finish(() => resolve(buffer.trim()));
    const onError = (error: Error) => finish(() => reject(error));
    const timer = setTimeout(
      () => finish(() => reject(new CliUsageError(`timed out waiting for ${label} on stdin`))),
      timeoutMs,
    );
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onError);
  });
  if (!line) throw new CliUsageError(`${label} input was empty`);
  return line;
}

/** Read a bounded secret payload while keeping the original bytes available for zeroing. */
export async function readSecretBytes(
  deps: RuntimeApiDeps,
  label: string,
  maxBytes = MAX_LINK_CREDENTIAL_BYTES,
): Promise<Uint8Array<ArrayBuffer>> {
  const input: CliStdin = deps.stdinImpl ?? process.stdin;
  const timeoutMs = deps.stdinTimeoutMs ?? 120_000;
  const signal = deps.stdinSignal;
  signal?.throwIfAborted();
  if (input.readableEnded === true) throw new CliUsageError(`${label} input was empty`);
  return await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
    };
    const wipeChunks = () => {
      for (const chunk of chunks) chunk.fill(0);
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { fn(); }
      finally { wipeChunks(); }
    };
    const onData = (chunk: unknown) => {
      const source = chunk instanceof Uint8Array ? chunk : undefined;
      let bytes: Uint8Array | undefined;
      let retained = false;
      try {
        bytes = typeof chunk === "string"
          ? new TextEncoder().encode(chunk)
          : source
            ? new Uint8Array(source)
            : new TextEncoder().encode(String(chunk));
        total += bytes.byteLength;
        if (total > maxBytes) {
          finish(() => reject(new CliUsageError(`${label} exceeds ${maxBytes} bytes`)));
          return;
        }
        chunks.push(bytes);
        retained = true;
      } finally {
        source?.fill(0);
        if (!retained) bytes?.fill(0);
      }
    };
    const onEnd = () => finish(() => {
      if (total === 0) {
        reject(new CliUsageError(`${label} input was empty`));
        return;
      }
      const result = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
      }
      resolve(result);
    });
    const onError = (error: Error) => finish(() => reject(error));
    const onAbort = () => finish(() => reject(signal?.reason));
    const timer = setTimeout(
      () => finish(() => reject(new CliUsageError(`timed out waiting for ${label} on stdin`))),
      timeoutMs,
    );
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export function printData(value: unknown, wantsJson: boolean, lines?: string[]): void {
  if (wantsJson || !lines) console.log(JSON.stringify(value, null, 2));
  else for (const line of lines) console.log(terminalSafeText(line));
}

/**
 * Operator text for the Codex-config apply report a management write returns.
 *
 * The report shape is shared by every route that re-runs the injection on the spot: the Desktop
 * switches (`ocx system settings`) and the web-search sidecar's master switch. One vocabulary for
 * both, so the same failure cannot read as two different things depending on which command the
 * operator used -- and because the reason codes are internal, the human line never prints them.
 */
export function desktopSwitchApplyReason(reason: unknown): string {
  if (reason === "not_requested") return "no desktop switch rewrite was requested";
  if (reason === "proxy_not_running") return "the proxy is not running";
  if (reason === "integration_disabled") return "Codex integration is disabled";
  if (reason === "external_provider") return "an external model provider owns config.toml";
  if (reason === "ownership_undetermined") return "config.toml ownership could not be determined";
  if (reason === "history_version_unverified") return "the selected Codex CLI version could not be verified";
  if (reason === "native_config_pending") return "the native configuration does not yet match the saved settings";
  if (reason === "write_lock_busy") return "the Codex config write lock is busy";
  if (reason === "injection_refused") return "Codex config injection was refused";
  return "the rewrite could not be completed";
}

/**
 * Render untrusted diagnostic text without letting it control the operator's terminal. Catalog
 * values are hub-supplied and surface on more than one CLI path -- first-time `ocx connect` and the
 * connected `ocx sync` refresh both print them -- so the escaping sits beside `printData`, at the
 * one boundary that already separates human output from structured output. Structured output keeps
 * the exact value: escaping is a rendering decision for a tty, not a change to the data.
 *
 * Re-exported from `src/lib/terminal-safe-text.ts` because the OAuth device login prints the same
 * class of untrusted value and importing this module from there would close an import cycle.
 */
export { terminalSafeText };

/**
 * The same rendering for a failure about to be printed or rethrown. The original is kept as
 * `cause` rather than discarded, so a caller that inspects the domain error still reads the exact
 * message and fields it threw.
 */
export function terminalSafeError(error: unknown): Error {
  return new Error(terminalSafeText(error instanceof Error ? error.message : String(error)), { cause: error });
}

/** Compact human view for safe management DTOs; JSON remains available for complete fidelity. */
export function summaryLines(value: unknown, prefix = "", depth = 0): string[] {
  if (!value || typeof value !== "object" || depth > 1) return [`${prefix || "value"}: ${String(value)}`];
  const lines: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const label = prefix ? `${prefix}.${key}` : key;
    if (Array.isArray(child)) {
      const scalar = child.every(item => item === null || ["string", "number", "boolean"].includes(typeof item));
      lines.push(`${label}: ${scalar ? child.join(", ") || "none" : `${child.length} item(s)`}`);
    } else if (child && typeof child === "object" && depth < 1) {
      lines.push(...summaryLines(child, label, depth + 1));
    } else {
      lines.push(`${label}: ${child === null || child === undefined || child === "" ? "-" : String(child)}`);
    }
  }
  return lines;
}

/** An error can quote a server or a file, so its text is escaped like every other line. Its own line breaks stay. */
const printableMessage = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).split("\n").map(terminalSafeText).join("\n");

export async function runCliAction(action: () => Promise<void>): Promise<number> {
  try {
    await action();
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) {
      console.error(`Error: ${printableMessage(error)}`);
      if (error.usage) console.error(error.usage);
      return 2;
    }
    if (error instanceof RuntimeApiError) {
      console.error(`Error: ${printableMessage(error)}`);
      return error.status === 404 ? 4 : error.status === 409 ? 5 : 1;
    }
    console.error(`Error: ${printableMessage(error)}`);
    return 1;
  }
}
