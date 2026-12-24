/**
 * Code on a runtime. Each session is one Python process ("kernel") of the runtime's Jupyter server,
 * which speaks JSON messages over a WebSocket.
 *
 * The code runs apart from the connection. When that breaks, the server holds back what the code
 * prints and sends it to the next connection with the same `session_id`; only what it sent before
 * it noticed the break is lost. The end of the code is always found: a kernel answers questions in
 * turn, so the answer to one that was asked after the code comes after the end of the code. The
 * question is the number of its last cell, which also tells whether code arrived that was on its
 * way when the connection broke. Code is sent a second time only if that answer rules out that it ran.
 */
import { randomUUID } from "node:crypto";
import { readBoundedResponseBody } from "../lib/bounded-body";
import type { ColabClock } from "./clock";
import { RuntimeUnreachableError, type ColabConnections, type RuntimeSocket } from "./connection";
import { ColabRequestError } from "./errors";
import { ColabApiError } from "./google-api";
import { OutputCollector, type JobOutput } from "./output";
import type { OwnRuntime } from "./runtimes";

/** Marks the sessions of OpenCodex. Whatever else runs on the runtime is never touched. */
const SESSION_PREFIX = "opencodex-";
const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 60_000;
/** A connection that lasted this long worked, so the next one is tried at once again. */
const STEADY_MS = 30_000;
/** For so long a runtime may refuse to take code. Code that runs is followed as long as the runtime exists. */
const START_GIVE_UP_MS = 10 * 60_000;
/** After the answer to a message its "idle" follows at once. */
const IDLE_LATE_MS = 5_000;
/** How often a silent kernel is looked at from outside. */
const LOOK_MS = 30_000;
/** How long interrupted code has to end, twice. After that its process is ended. */
const INTERRUPT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 30_000;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRecord(text: string): JsonRecord | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    // For example the page of a server on the way.
    return undefined;
  }
}

const textOf = (value: unknown): string => typeof value === "string" ? value : "";

/** The last cell a kernel took. `process` changes when the kernel starts anew. */
interface LastCell {
  number: number;
  process: string;
}

/** One piece of code on its way through any number of connections. */
class CodeRun {
  readonly id: string = randomUUID();
  /** Under this name the server holds back messages for the next connection. */
  readonly connectionId: string = randomUUID();
  readonly output = new OutputCollector();
  kernel = "";
  sent = false;
  /** The last cell before the code. Undefined when the kernel did not say. */
  before?: LastCell;
  /** The kernel said something about the code. */
  arrived = false;
  /** It sent its answer to the code, and said that it is idle again. */
  answered = false;
  idle = false;
  /** A connection broke after the code was sent. */
  brokeOff = false;

  constructor(readonly code: string) {}

  get over(): boolean {
    return this.answered && this.idle;
  }
}

/** How one connection ended: with the code, with its process, or by itself. */
type Ending = "code" | "process" | "connection";

export interface KernelRequest {
  runtime: OwnRuntime;
  session: string;
  code: string;
  /** Aborts when the code has to stop. */
  stop: AbortSignal;
  /** The connection broke, or is there again. */
  onConnection: (there: boolean) => void;
}

/** The code was to stop and did not do so by itself. */
export class CodeStopError extends Error {
  constructor(readonly processEnded: boolean) {
    super(processEnded
      ? "The code did not react to the interruption, so its Python process was ended. The variables of its session are gone, the files are still there."
      : "The runtime could not be told to stop the code, so it may still be running. Stop the runtime to end it for certain.");
    this.name = "CodeStopError";
  }
}

/** Trouble that may be over at the next try. */
function mayPass(error: unknown): boolean {
  return error instanceof RuntimeUnreachableError
    || (error instanceof ColabApiError && ["unreachable", "unavailable", "quota", "sign_in_failed"].includes(error.code));
}

const settles = (signal: AbortSignal): Promise<void> => new Promise(resolve => {
  if (signal.aborted) resolve();
  else signal.addEventListener("abort", () => resolve(), { once: true });
});

export class ColabKernels {
  constructor(readonly connections: ColabConnections, readonly clock: ColabClock) {}

  /**
   * Run code in a session, which is opened when it does not exist, and return what it printed. Once
   * `stop` has stopped the code this throws the reason, or a `CodeStopError` when more was needed.
   */
  async run(request: KernelRequest): Promise<JobOutput> {
    const { runtime, stop } = request;
    const run = new CodeRun(request.code);
    const leave = new AbortController();
    const output = this.#untilOver(request, run, AbortSignal.any([leave.signal, runtime.gone.signal]));
    // After a stop nobody waits for it any more.
    output.catch(() => undefined);
    try {
      const first = await Promise.race([output, settles(stop)]);
      if (first) return first;
      if (run.sent && !await this.#interrupt(runtime, run, output)) {
        throw new CodeStopError(await this.#endProcess(runtime, run.kernel));
      }
      throw stop.reason;
    } catch (error) {
      // Whatever else went wrong follows from that.
      throw runtime.gone.signal.aborted ? runtime.gone.signal.reason : error;
    } finally {
      leave.abort();
    }
  }

  // --- Following the code ------------------------------------------------------------------------

  async #untilOver(request: KernelRequest, run: CodeRun, signal: AbortSignal): Promise<JobOutput> {
    const { runtime, stop, onConnection } = request;
    let pause = FIRST_PAUSE_MS;
    let failingSince: number | undefined;
    for (;;) {
      const triedAt = this.clock.now();
      let openedAt: number | undefined;
      let trouble: unknown;
      try {
        const ending = await this.#follow(request, run, signal, () => {
          openedAt = this.clock.now();
          onConnection(true);
        });
        if (ending === "code") return { ...run.output.read(), ...(run.brokeOff ? { mayBeIncomplete: true } : {}) };
        if (ending === "process") {
          // The next code gets a new process, also when the server could not start one by itself.
          await this.#endProcess(runtime, run.kernel);
          throw new ColabRequestError("session_lost");
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!mayPass(error)) throw error;
        trouble = error;
      }
      signal.throwIfAborted();
      const now = this.clock.now();
      const steady = openedAt !== undefined && now - openedAt >= STEADY_MS;
      failingSince = steady ? undefined : failingSince ?? triedAt;
      if (run.sent) run.brokeOff = true;
      else if (failingSince !== undefined && now - failingSince >= START_GIVE_UP_MS) {
        throw trouble instanceof ColabApiError ? trouble : new ColabApiError("unreachable", { message: "The runtime could not be reached for 10 minutes, so the code was not run. Try again, or use another runtime." });
      }
      onConnection(false);
      if (steady) pause = FIRST_PAUSE_MS;
      // Whoever wants the code to stop waits for its end, so then no pause is long.
      if (stop.aborted) await this.clock.sleep(FIRST_PAUSE_MS, signal);
      else await this.clock.sleep(pause, AbortSignal.any([signal, stop]));
      signal.throwIfAborted();
      pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
    }
  }

  /** Follow the code over one connection. */
  async #follow({ runtime, session, stop }: KernelRequest, run: CodeRun, signal: AbortSignal, onOpen: () => void): Promise<Ending> {
    if (!run.sent) run.kernel = await this.#openSession(runtime, session, signal);
    else if (await this.#stateOf(runtime, run.kernel, signal) === "dead") return "process";
    const ending = Promise.withResolvers<Ending>();
    const over = new AbortController();
    let socket: RuntimeSocket | undefined;
    let question = "";
    let cell: LastCell | undefined;
    let answered = false;
    let idle = false;
    let heardAt = this.clock.now();

    const ask = (): void => {
      question = randomUUID();
      answered = idle = false;
      // The last cell of this process alone, from its memory.
      socket?.send(this.#message(run, question, "history_request", { hist_access_type: "range", session: 0, start: -1, stop: null, raw: true, output: false }));
    };
    const sendCode = (): void => {
      run.sent = true;
      run.brokeOff = false;
      socket?.send(this.#message(run, run.id, "execute_request", { code: run.code, silent: false, store_history: true, user_expressions: {}, allow_stdin: false, stop_on_error: false }));
    };
    /** The kernel has done everything it was given before the question. */
    const decide = (): void => {
      question = "";
      if (!run.sent) {
        run.before = cell;
        return sendCode();
      }
      const { before } = run;
      const known = before !== undefined && cell !== undefined;
      if (known && cell!.process !== before.process) return ending.resolve("process");
      if (run.arrived || (known && cell!.number > before.number)) return ending.resolve("code");
      // After a stop it is as good as ended.
      if (known && cell!.number === before.number) return stop.aborted ? ending.resolve("code") : sendCode();
      ending.reject(new ColabRequestError("run_unclear"));
    };
    /** Its "idle" is the last message about something. Without it, silence says the same. */
    const whenQuiet = async (then: () => void): Promise<void> => {
      do await this.clock.sleep(IDLE_LATE_MS, over.signal, true);
      while (!over.signal.aborted && this.clock.now() - heardAt < IDLE_LATE_MS);
      if (!over.signal.aborted) then();
    };
    const message = (text: string): void => {
      if (over.signal.aborted) return;
      heardAt = this.clock.now();
      const { header, parent_header: parent, content: body } = parseRecord(text) ?? {};
      const type = isRecord(header) ? textOf(header.msg_type) : "";
      const about = isRecord(parent) ? textOf(parent.msg_id) : "";
      const content = isRecord(body) ? body : {};
      const state = type === "status" ? content.execution_state : undefined;
      // The server says this when it finds the process ended, whatever it was doing.
      if (state === "restarting" || state === "dead") return ending.resolve(run.sent ? "process" : "connection");
      if (about === run.id) {
        run.arrived = true;
        run.answered ||= type === "execute_reply";
        run.idle ||= state === "idle";
        collect(run.output, type, content);
        if (run.over) ending.resolve("code");
        else if (type === "execute_reply") void whenQuiet(() => { run.brokeOff = true; ending.resolve("code"); });
      } else if (about === question && question !== "") {
        if (type === "history_reply") {
          cell = lastCell(content, isRecord(header) ? textOf(header.session) : "");
          answered = true;
          void whenQuiet(() => { if (question === about) decide(); });
        }
        idle ||= state === "idle";
        if (answered && idle) decide();
      }
    };

    try {
      socket = await this.connections.openSocket(runtime, `/api/kernels/${run.kernel}/channels?session_id=${run.connectionId}`, { message, closed: () => ending.resolve("connection") }, signal);
      onOpen();
      ask();
      void this.#look(runtime, run.kernel, () => heardAt, ask, over.signal).then(gone => { if (gone) ending.resolve(run.sent ? "process" : "connection"); });
      return await ending.promise;
    } finally {
      over.abort();
      socket?.close();
    }
  }

  /**
   * Look at a silent kernel from outside. True once it is gone. When it seems to have nothing to do,
   * a message was lost or its process is a new one, and then the answer to another question tells.
   */
  async #look(runtime: OwnRuntime, kernel: string, heardAt: () => number, ask: () => void, over: AbortSignal): Promise<boolean> {
    let idle = 0;
    // Some servers call a kernel idle although code runs, so the questions become rare.
    let askAt = 2;
    for (;;) {
      await this.clock.sleep(LOOK_MS, over, true);
      if (over.aborted) return false;
      if (this.clock.now() - heardAt() < LOOK_MS) continue;
      const state = await this.#stateOf(runtime, kernel, over).catch(() => undefined);
      if (state === "dead") return true;
      if (state === undefined || state === "busy") continue;
      idle += 1;
      if (idle < askAt) continue;
      askAt *= 2;
      ask();
    }
  }

  #message(run: CodeRun, id: string, type: string, content: JsonRecord): string {
    const header = { msg_id: id, msg_type: type, username: "opencodex", session: run.connectionId, version: "5.3", date: new Date(this.clock.now()).toISOString() };
    return JSON.stringify({ channel: "shell", header, parent_header: {}, metadata: {}, content, buffers: [] });
  }

  // --- Sessions and processes --------------------------------------------------------------------

  /**
   * The kernel of a session. The server opens a session once per path and answers with the same one
   * after that, also when an answer was lost or OpenCodex started again. The path has no folder, so
   * the code starts in /content.
   */
  async #openSession(runtime: OwnRuntime, session: string, signal: AbortSignal): Promise<string> {
    const name = `${SESSION_PREFIX}${session}`;
    const { kernel } = await this.#request(runtime, "/api/sessions", signal, "POST", { path: name, name, type: "console", kernel: { name: "python3" } }) ?? {};
    const id = isRecord(kernel) ? textOf(kernel.id) : "";
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new ColabApiError("unexpected_response");
    return id;
  }

  /** What the server says a kernel does, "dead" when it has none of this ID. */
  async #stateOf(runtime: OwnRuntime, kernel: string, signal: AbortSignal): Promise<string> {
    const answer = await this.#request(runtime, `/api/kernels/${kernel}`, signal);
    return answer ? textOf(answer.execution_state) : "dead";
  }

  /** Null when the runtime does not have what the path names. */
  async #request(runtime: OwnRuntime, path: string, signal: AbortSignal, method = "GET", body?: JsonRecord): Promise<JsonRecord | null> {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    const response = await this.connections.send(runtime, path, {
      method, signal: limited, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const { text } = await readBoundedResponseBody(response, { signal: limited, maxBytes: 64 * 1024 }).catch(() => ({ text: "" }));
    const answer = parseRecord(text);
    if (response.ok) return answer ?? {};
    // Without JSON the answer is not from the runtime but from a server on the way.
    if (response.status === 404 && answer) return null;
    if (!answer || response.status >= 500 || response.status === 429) throw new RuntimeUnreachableError();
    throw new ColabApiError("unexpected_response", { httpStatus: response.status });
  }

  /** Interrupt the code, which keeps the variables. True once it has ended. */
  async #interrupt(runtime: OwnRuntime, run: CodeRun, output: Promise<unknown>): Promise<boolean> {
    // Trouble with following the code does not mean that it has ended.
    const ended = output.then(() => true, (error: unknown) => runtime.gone.signal.aborted || (error instanceof ColabRequestError && error.code === "session_lost"));
    for (let tries = 0; tries < 2; tries += 1) {
      this.#request(runtime, `/api/kernels/${run.kernel}/interrupt`, runtime.gone.signal, "POST").catch(() => undefined);
      if (await Promise.race([ended, this.clock.sleep(INTERRUPT_MS).then(() => false)])) return true;
    }
    return false;
  }

  /** False when the runtime could not be told to do it. */
  #endProcess(runtime: OwnRuntime, kernel: string): Promise<boolean> {
    return this.#request(runtime, `/api/kernels/${kernel}`, runtime.gone.signal, "DELETE").then(() => true, () => false);
  }
}

function collect(output: OutputCollector, type: string, content: JsonRecord): void {
  const data = isRecord(content.data) ? content.data : {};
  const plain = textOf(data["text/plain"]);
  if (type === "stream") output.add(content.name === "stderr" ? "stderr" : "stdout", textOf(content.text));
  else if (type === "execute_result") output.add("result", plain);
  // A terminal shows a table or the name of a picture among the lines around it.
  else if (type === "display_data" && plain) output.add("stdout", `${plain}\n`);
  else if (type === "error") {
    output.addError(textOf(content.ename) || "Error", textOf(content.evalue), Array.isArray(content.traceback) ? content.traceback.map(textOf).join("\n") : "");
  }
}

/** The answer has `[session, number, code]` of one cell, and a number of 0 or no cell when there was none. */
function lastCell({ status, history }: JsonRecord, process: string): LastCell | undefined {
  if (process === "" || !Array.isArray(history) || (status !== undefined && status !== "ok")) return undefined;
  const last: unknown = history.at(-1);
  const number: unknown = Array.isArray(last) ? last[1] : 0;
  return typeof number === "number" ? { number, process } : undefined;
}
