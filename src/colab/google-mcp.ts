/**
 * Google's Colab MCP server (`colaboratory.googleapis.com/mcp`), the only way to run code on a runtime.
 *
 * Google runs code apart from the call that started it. A call that ends without an answer can be
 * repeated with the same session and execution ID and then waits for the same execution. Once Google
 * has sent the result, the same repetition would run the code again. So this module reads the answer
 * itself and tells a cut call from a result that was lost on the way, which the SDK does not.
 *
 * Every call has a connection of its own, and every request a fresh token. Google is told to stop
 * code only through `interrupt`; leaving a call never does that.
 */
import { randomInt } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { systemClock, type ColabClock } from "./clock";
import { colabErrorFromResponse, ColabApiError, fetchFromGoogle, readGoogleJson, sendWithColabToken } from "./google-api";

const MCP_URL = new URL("https://colaboratory.googleapis.com/mcp");
const CALL_LIMIT_MS = 30_000;
/** Google ends a call after 600 s by its own description, and after 300 s in practice. One that is still open well after that is dead. */
const EXECUTION_CALL_LIMIT_MS = 660_000;
/**
 * The SDK's own limit cancels the call at Google, which would stop the code. It is set out of reach:
 * the limits above only close the connection.
 */
const SDK_LIMIT_MS = 2_000_000_000;
/** Google sends at most 1 MiB for each of five fields, twice when it repeats them as text. */
const ANSWER_MAX_BYTES = 64 * 1024 * 1024;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRecord(text: string): JsonRecord | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The connection ended without a whole answer. */
export class ColabCallCutError extends Error {
  /** `answerStarted`: Google had begun to send the result, so repeating the call would run the code again. */
  constructor(readonly answerStarted: boolean) {
    super("The connection to Google ended before the answer was complete.");
    this.name = "ColabCallCutError";
  }
}

/** The caller asked to stop the code. `told` says whether Google took the message. */
export class ColabInterruptedError extends Error {
  constructor(readonly told: boolean) {
    super("The call was cancelled.");
    this.name = "ColabInterruptedError";
  }
}

// --- Reading one answer ------------------------------------------------------------------------

function answerIn(text: string): JsonRecord | undefined {
  const message = parseRecord(text);
  return message && ("result" in message || "error" in message) ? message : undefined;
}

/** Finds the JSON-RPC answer in an event stream, or in a plain JSON body, whose text arrives in pieces. */
class AnswerReader {
  #line: string[] = [];
  #data: string[] = [];
  /** True once something of an answer arrived. Progress notifications and comments do not count. */
  started: boolean;

  /** A plain JSON body is sent only when the answer is there, so even an empty one counts as begun. */
  constructor(readonly events: boolean) {
    this.started = !events;
  }

  feed(text: string): JsonRecord | undefined {
    if (!this.events) {
      this.#data.push(text);
      return undefined;
    }
    const lines = text.split("\n");
    for (const [index, line] of lines.entries()) {
      this.#line.push(line);
      const answer = index < lines.length - 1 ? this.#endLine() : undefined;
      if (answer) return answer;
    }
    return undefined;
  }

  /** The stream is over: judge what is left. A last event needs no blank line after it. */
  end(): JsonRecord | undefined {
    return this.events ? this.#endLine() ?? this.#endEvent() : this.#endEvent("");
  }

  #endLine(): JsonRecord | undefined {
    const line = this.#line.join("").replace(/\r$/, "");
    this.#line = [];
    if (line === "") return this.#endEvent();
    if (line.startsWith("data:")) this.#data.push(line.slice("data:".length));
    return undefined;
  }

  #endEvent(separator = "\n"): JsonRecord | undefined {
    const text = this.#data.join(separator);
    this.#data = [];
    const answer = answerIn(text);
    // Cut or damaged text counts as an answer unless it shows that it is a notification.
    if (answer || (text.trim() !== "" && !/"method"\s*:/.test(text.slice(0, 4_096)))) this.started = true;
    return answer;
  }
}

/** Settles like `work`, or rejects as soon as `signal` aborts. */
async function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop = (): void => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function readAnswer(response: Response, signal: AbortSignal): Promise<JsonRecord> {
  const answer = new AnswerReader((response.headers.get("content-type") ?? "").startsWith("text/event-stream"));
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  try {
    while (reader) {
      const { value, done } = await orAborted(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > ANSWER_MAX_BYTES) throw new ColabCallCutError(true);
      const message = answer.feed(decoder.decode(value, { stream: true }));
      if (message) return message;
    }
  } catch (error) {
    if (error instanceof ColabCallCutError) throw error;
    // The connection broke. What arrived until then decides below.
  } finally {
    void reader?.cancel().catch(() => undefined);
  }
  const message = answer.end();
  if (message) return message;
  throw new ColabCallCutError(answer.started);
}

// --- One call ----------------------------------------------------------------------------------

interface CallOptions {
  /** The account the runtime belongs to. */
  account: string;
  /** Asks Google to stop what the call runs. */
  interrupt?: AbortSignal;
  /** Leaves the call. Google is not told, and the code goes on. */
  abandon?: AbortSignal;
  /** The tool call itself, not the handshake before it, is about to be sent. */
  onSend?: () => void;
  clock?: ColabClock;
}

/** One SDK connection. The SDK builds the messages, this class sends them and reads the answers. */
class CallConnection extends StreamableHTTPClientTransport {
  /** Request IDs that no other connection uses, because a cancellation names nothing but the ID. */
  readonly #firstId = randomInt(1_000_000, 1_000_000_000);
  readonly #notices: Promise<boolean>[] = [];

  constructor(readonly options: CallOptions, readonly limitMs: number) {
    super(MCP_URL, { fetch: (_url, init) => this.#send(init) });
  }

  /** Wait for what was sent without an answer, such as a cancellation. True when Google took all of it. */
  async noticesTaken(): Promise<boolean> {
    return (await Promise.all(this.#notices)).every(Boolean);
  }

  override send(...args: Parameters<StreamableHTTPClientTransport["send"]>): Promise<void> {
    const sent = super.send(...args);
    if (!("id" in args[0])) this.#notices.push(sent.then(() => true, () => false));
    return sent;
  }

  async #send(init: RequestInit = {}): Promise<Response> {
    // The SDK opens a listening stream after the handshake. Google's answers arrive on the calls themselves.
    if (init.method !== "POST" || typeof init.body !== "string") return new Response(null, { status: 405 });
    const { account, onSend, clock = systemClock } = this.options;
    const message = parseRecord(init.body) ?? {};
    const headers = new Headers(init.headers);
    const closed = init.signal;
    const { id } = message;
    const isToolCall = message.method === "tools/call";
    if (typeof id === "number") message.id = this.#firstId + id;
    else if (isRecord(message.params) && typeof message.params.requestId === "number") message.params.requestId += this.#firstId;

    const limit = new AbortController();
    const finished = new AbortController();
    const signal = closed ? AbortSignal.any([closed, limit.signal]) : limit.signal;
    void clock.sleep(isToolCall ? this.limitMs : CALL_LIMIT_MS, finished.signal, true).then(() => limit.abort());
    try {
      const response = await sendWithColabToken(accessToken => {
        headers.set("Authorization", `Bearer ${accessToken}`);
        if (isToolCall) onSend?.();
        // Bun ends a connection after 5 silent minutes, which is less than one execution may take.
        return orAborted(fetchFromGoogle(MCP_URL.href, { method: "POST", headers, body: JSON.stringify(message), signal, timeout: false }), signal);
      }, account);
      if (!response.ok) throw httpError(response.status, await readGoogleJson(response, signal));
      if (id === undefined) {
        await response.body?.cancel();
        return new Response(null, { status: 202 });
      }
      const answer = await readAnswer(response, signal);
      if (isRecord(answer.error)) throw colabErrorFromResponse(undefined, answer);
      const session = response.headers.get("mcp-session-id");
      return Response.json({ jsonrpc: "2.0", id, result: answer.result }, session ? { headers: { "mcp-session-id": session } } : {});
    } catch (error) {
      // Only the limit or the caller can abort, and neither says that Google answered.
      if (signal.aborted && error === signal.reason) throw new ColabCallCutError(false);
      throw error;
    } finally {
      finished.abort();
    }
  }
}

/** The error of a failed tool call. Often it is one sentence without any code. */
function toolError(result: JsonRecord, httpStatus?: number): ColabApiError {
  const text = firstText(result);
  const failure = isRecord(result.structuredContent) ? result.structuredContent : parseRecord(text) ?? {};
  return colabErrorFromResponse(httpStatus, { error: isRecord(failure.error) ? failure.error : "code" in failure || "status" in failure ? failure : { message: text } });
}

function firstText({ content }: JsonRecord): string {
  const [first] = Array.isArray(content) ? content as unknown[] : [];
  return isRecord(first) && typeof first.text === "string" ? first.text : "";
}

/** The error of an HTTP failure. Google refuses a tool call over its limits with the failed result as the body. */
function httpError(status: number, body: unknown): Error {
  // A page in place of JSON is from a server on the way, such as the 502 that ends a long call. It does not know what became of the code.
  if (status >= 500 && !isRecord(body)) return new ColabCallCutError(false);
  const result = isRecord(body) && isRecord(body.result) ? body.result : body;
  return isRecord(result) && result.isError === true ? toolError(result, status) : colabErrorFromResponse(status, body);
}

async function callColabTool(name: string, args: JsonRecord, options: CallOptions, limitMs = CALL_LIMIT_MS): Promise<JsonRecord> {
  const { interrupt, abandon } = options;
  const connection = new CallConnection(options, limitMs);
  const client = new Client({ name: "opencodex", version: "1.0.0" });
  const leave = (): void => { void client.close(); };
  abandon?.addEventListener("abort", leave, { once: true });
  try {
    if (abandon?.aborted) throw new ColabCallCutError(false);
    await client.connect(connection, { timeout: SDK_LIMIT_MS });
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: SDK_LIMIT_MS, signal: interrupt });
    if (result.isError === true) throw toolError(result);
    return isRecord(result.structuredContent) ? result.structuredContent : parseRecord(firstText(result)) ?? {};
  } catch (error) {
    if (interrupt?.aborted) throw new ColabInterruptedError(await connection.noticesTaken());
    if (abandon?.aborted) throw new ColabCallCutError(false);
    if (error instanceof ColabApiError || error instanceof ColabCallCutError) throw error;
    // The SDK did not understand an answer. Its own text can quote it.
    throw new ColabApiError("unexpected_response");
  } finally {
    abandon?.removeEventListener("abort", leave);
    await client.close();
  }
}

// --- Sessions and execution --------------------------------------------------------------------

export interface ColabExecution {
  stdout: string;
  stderr: string;
  /** Text of the last expression, empty when there is none. */
  result: string;
  /** The code raised this. */
  error: { name: string; message: string; traceback: string } | null;
  /** Google cut at least one of the texts. */
  truncated: boolean;
}

const textOf = (value: unknown): string => typeof value === "string" ? value : "";

/** `session` is `runtimes/{id}/sessions/{id}`. Google opens it when it does not exist. */
export async function executeColabCode(
  execution: { session: string; executionId: string; code: string }, options: CallOptions,
): Promise<ColabExecution> {
  const answer = await callColabTool("execute_code", { ...execution }, options, EXECUTION_CALL_LIMIT_MS);
  const { executionError } = answer;
  return {
    stdout: textOf(answer.stdout),
    stderr: textOf(answer.stderr),
    result: textOf(answer.result),
    error: isRecord(executionError) ? {
      name: textOf(executionError.name) || "Error",
      message: textOf(executionError.value),
      traceback: Array.isArray(executionError.traceback) ? executionError.traceback.map(textOf).join("\n") : "",
    } : null,
    truncated: answer.outputTruncated === true,
  };
}

/** For calls that may simply be made again. */
async function callSimpleTool(name: string, args: JsonRecord, options: CallOptions): Promise<JsonRecord> {
  try {
    return await callColabTool(name, args, options);
  } catch (error) {
    throw error instanceof ColabCallCutError ? new ColabApiError("unavailable") : error;
  }
}

/** Close a session. That stops its code and drops its variables. One that is gone already is no error. */
export async function deleteColabSession(session: string, options: CallOptions): Promise<void> {
  try {
    await callSimpleTool("delete_session", { name: session }, options);
  } catch (error) {
    if (!(error instanceof ColabApiError) || error.status !== "NOT_FOUND") throw error;
  }
}

/** IDs of all open sessions of a runtime, also those of the user's own notebooks. Never shown to anyone. */
export async function listColabSessionIds(runtimeId: string, options: CallOptions): Promise<string[]> {
  const { sessions } = await callSimpleTool("list_sessions", { parent: `runtimes/${runtimeId}` }, options);
  return Array.isArray(sessions) ? sessions.flatMap(session => isRecord(session) && typeof session.name === "string" ? [session.name.split("/").at(-1)!] : []) : [];
}
