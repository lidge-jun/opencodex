/**
 * Code on a runtime. Each session is one Python process ("kernel") of the runtime's Jupyter server,
 * which speaks JSON messages over a WebSocket.
 *
 * The code runs apart from the connection. When that breaks, the server holds back what the code
 * prints and sends it to the next connection with the same `session_id`; only what it sent before
 * it noticed the break is lost. The end of the code is always found: a kernel answers questions in
 * turn, so the answer to one that was asked after the code comes after the end of the code. The
 * question asks for the last cell. An unchanged number cannot prove non-execution: the code
 * itself may clear the history. Once submission has started, never send that code again.
 *
 * Code that was sent is over when its kernel says so or the runtime is gone, and for no other reason.
 * Trouble on the way is passed over, and code that has to stop is told so until its end is known.
 */
import { randomUUID } from "node:crypto";
import { readBoundedResponseBody } from "../lib/bounded-body";
import type { ColabClock } from "./clock";
import { RuntimeUnreachableError, type ColabConnections, type RuntimeSocket } from "./connection";
import { assertAgentAccess, ColabRequestError } from "./errors";
import { ColabApiError } from "./google-api";
import type { OutputCollector } from "./output";
import type { OwnRuntime } from "./runtimes";

/** Marks the sessions of OpenCodex. Whatever else runs on the runtime is never touched. */
const SESSION_PREFIX = "opencodex-";
const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 60_000;
/** A connection that lasted this long worked, so the next one is tried at once again. */
const STEADY_MS = 30_000;
/** For so long code may fail to reach the kernel. Code that runs is followed as long as the runtime exists. */
const START_GIVE_UP_MS = 10 * 60_000;
/** After the answer to a message its "idle" follows at once. */
const IDLE_LATE_MS = 5_000;
/** How often a silent kernel is looked at from outside. */
const LOOK_MS = 30_000;
/** How long interrupted code has to end, and how often. After that its process is ended. */
const INTERRUPT_MS = 5_000;
/** A new connection may take this long to deliver what the server held back, and the end of the code comes last. */
const DELIVERY_MS = 2 * 60_000;
const INTERRUPTIONS = 2;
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
  kernel = "";
  /** True from the first submission attempt, including a lost acknowledgement. */
  sent = false;
  /** The last cell before the code. Undefined when the kernel did not say. */
  before?: LastCell;
  /** The kernel said something about the code. */
  arrived = false;
  /** It sent its answer to the code, and said that it is idle again. */
  answered = false;
  idle = false;
  /** Interruptions it was given. One that is known not to have reached the server does not count. */
  interruptions = 0;

  constructor(readonly code: string, readonly startBy: number) {}

  get over(): boolean {
    return this.answered && this.idle;
  }

  startExpired(now: number): boolean {
    return !this.sent && now >= this.startBy;
  }
}

/** How code ended: by itself, because it was interrupted, or with its process, because it ignored that. */
export type CodeEnd = "itself" | "stopped" | "killed";

/**
 * How one connection ended: with the code, with its process, with code that ignores interruptions,
 * because it broke, or because it does not say what came of an interruption.
 */
type Ending = "itself" | "stopped" | "process" | "stubborn" | "broken" | "mute";

export interface KernelRequest {
  runtime: OwnRuntime;
  session: string;
  code: string;
  /** Takes what the code prints while it runs, however it ends. */
  output: OutputCollector;
  /** Aborts when the code has to stop. */
  stop: AbortSignal;
  /** The connection broke, or is there again. `trouble` is why the last try to connect failed. */
  onConnection: (there: boolean, trouble?: unknown) => void;
  /** The one point at which the code is submitted to the kernel. */
  onSent: () => void;
}

/** Before the code was sent: trouble that may be over at the next try. */
function mayPass(error: unknown): boolean {
  return error instanceof RuntimeUnreachableError
    || (error instanceof ColabApiError && ["unreachable", "unavailable", "quota", "sign_in_failed"].includes(error.code));
}

/** After that: what the kernel says about the code. Whatever else goes wrong says nothing about it. */
function isVerdict(error: unknown): boolean {
  return error instanceof ColabRequestError && (error.code === "session_lost" || error.code === "run_unclear");
}

export class ColabKernels {
  constructor(readonly connections: ColabConnections, readonly clock: ColabClock) {}

  /**
   * Run code in a session, which is opened when it does not exist, and tell how it ended. That can
   * take as long as the runtime exists, also after `stop`, which only makes the code end. Throws when
   * the process or the runtime ended first, when the code was not run, and when nobody can tell.
   */
  async run(request: KernelRequest): Promise<CodeEnd> {
    const run = new CodeRun(request.code, this.clock.now() + START_GIVE_UP_MS);
    const leave = new AbortController();
    const timer = new AbortController();
    // One deadline covers connection retries, session setup and a live but silent
    // kernel. Once code is submitted, only the job's own time limit applies.
    void this.clock.sleep(START_GIVE_UP_MS, timer.signal, true).then(() => {
      if (!timer.signal.aborted && !run.sent) leave.abort();
    });
    try {
      return await this.#drive({ ...request, onSent: () => { timer.abort(); request.onSent(); } }, run, leave);
    } finally {
      timer.abort();
    }
  }

  async #drive(request: KernelRequest, run: CodeRun, leave: AbortController): Promise<CodeEnd> {
    const { runtime, output, stop, onConnection } = request;
    const signal = AbortSignal.any([leave.signal, runtime.gone.signal]);
    const timeout = () => new ColabApiError("unreachable", { message: "The runtime could not be reached for 10 minutes, so the code was not run. Try again, or use another runtime." });
    let pause = FIRST_PAUSE_MS;
    stop.addEventListener("abort", () => {
      // Somebody waits for the end now, so the next try is soon.
      pause = FIRST_PAUSE_MS;
      if (!run.sent) leave.abort();
    }, { once: true });
    for (;;) {
      if (stop.aborted && !run.sent) return "stopped";
      if (run.startExpired(this.clock.now())) throw timeout();
      let openedAt: number | undefined;
      let ending: Ending = "broken";
      let trouble: unknown;
      try {
        ending = await this.#follow(request, run, signal, () => {
          openedAt = this.clock.now();
          onConnection(true);
        });
        if (ending === "itself" || ending === "stopped") return ending;
        if (ending === "process") {
          // The next code gets a new process, also when the server could not start one by itself.
          await this.#endProcess(runtime, run.kernel);
          if (run.interruptions < INTERRUPTIONS) throw new ColabRequestError("session_lost");
          return "killed";
        }
        if (ending === "stubborn" && await this.#endProcess(runtime, run.kernel)) return "killed";
      } catch (error) {
        trouble = error;
      }
      // Whatever else went wrong follows from that.
      if (runtime.gone.signal.aborted) throw runtime.gone.signal.reason;
      if (stop.aborted && !run.sent) return "stopped";
      const now = this.clock.now();
      if (run.startExpired(now) || (!run.sent && leave.signal.aborted)) {
        throw trouble instanceof ColabApiError ? trouble : timeout();
      }
      if (trouble !== undefined && (run.sent ? isVerdict(trouble) : !mayPass(trouble))) throw trouble;
      const useful = openedAt !== undefined && now - openedAt >= STEADY_MS && (run.arrived || !run.sent);
      if (run.sent) output.mayBeIncomplete = true;
      if (ending === "mute") continue;
      onConnection(false, trouble);
      if (useful) pause = FIRST_PAUSE_MS;
      await this.clock.sleep(pause, stop.aborted ? signal : AbortSignal.any([signal, stop]));
      pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
    }
  }

  // --- Following the code ------------------------------------------------------------------------

  /** Follow the code over one connection. */
  async #follow({ runtime, session, output, stop, onSent }: KernelRequest, run: CodeRun, signal: AbortSignal, onOpen: () => void): Promise<Ending> {
    signal.throwIfAborted();
    if (!run.sent) {
      assertAgentAccess();
      run.kernel = await this.#openSession(runtime, session, signal);
    }
    const seenFromOutside = run.sent ? await this.#stateOf(runtime, run.kernel, signal) : undefined;
    if (seenFromOutside === "dead") return "process";
    const ending = Promise.withResolvers<Ending>();
    const over = new AbortController();
    let socket: RuntimeSocket | undefined;
    let question = "";
    let cell: LastCell | undefined;
    let answered = false;
    let idle = false;
    let heardAt = this.clock.now();
    let interruption: Promise<boolean> | undefined;
    /** The code had to stop before this connection was there, so its end may be among what the server held back. */
    let overdue = false;

    const ask = (): void => {
      question = randomUUID();
      answered = idle = false;
      // The last cell of this process alone, from its memory.
      socket?.send(this.#message(run, question, "history_request", { hist_access_type: "range", session: 0, start: -1, stop: null, raw: true, output: false }));
    };
    const sendCode = (): void => {
      if (signal.aborted || stop.aborted || run.startExpired(this.clock.now())) return ending.resolve("broken");
      // Both the grant and the saved account can change while history is in flight.
      try {
        assertAgentAccess();
        this.connections.runtimes.assertRegistered(runtime);
      } catch (error) { return ending.reject(error); }
      run.sent = true;
      onSent();
      socket?.send(this.#message(run, run.id, "execute_request", { code: run.code, silent: false, store_history: true, user_expressions: {}, allow_stdin: false, stop_on_error: false }));
    };
    const codeEnded = (): void => ending.resolve(run.interruptions > 0 ? "stopped" : "itself");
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
      if (run.arrived || (known && cell!.number > before.number)) return codeEnded();
      // Lost request and lost replies plus reset history are indistinguishable.
      ending.reject(new ColabRequestError("run_unclear"));
    };
    /**
     * Interrupt the code, which keeps the variables. When its end does not follow, either it goes on
     * or this connection has died without a word, and the next one shows which.
     */
    const stopCode = async (): Promise<void> => {
      if (over.signal.aborted || !run.sent) return;
      if (run.interruptions === INTERRUPTIONS) return ending.resolve("stubborn");
      run.interruptions += 1;
      // A socket closing does not take back an interrupt that is already on its way.
      // Keep the session barrier through the bounded HTTP request, then allow time to stop.
      interruption = this.#request(runtime, `/api/kernels/${run.kernel}/interrupt`, signal, "POST").then(() => true, () => {
        run.interruptions -= 1;
        ending.resolve("broken");
        return false;
      });
      if (!await interruption || over.signal.aborted) return;
      if (overdue && run.interruptions === 1) await delivered();
      else await this.clock.sleep(INTERRUPT_MS, over.signal);
      ending.resolve("mute");
    };
    const quiet = async (): Promise<void> => {
      do await this.clock.sleep(IDLE_LATE_MS, over.signal, true);
      while (!over.signal.aborted && this.clock.now() - heardAt < IDLE_LATE_MS);
    };
    /** Code that goes on printing would never let it become quiet. */
    const delivered = (): Promise<void> => Promise.race([quiet(), this.clock.sleep(DELIVERY_MS, over.signal, true)]);
    /** Its "idle" is the last message about something. Without it, silence says the same. */
    const whenQuiet = async (then: () => void): Promise<void> => {
      await quiet();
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
      if (state === "restarting" || state === "dead") return ending.resolve(run.sent ? "process" : "broken");
      if (about === run.id) {
        run.arrived = true;
        run.answered ||= type === "execute_reply";
        run.idle ||= state === "idle";
        collect(output, type, content);
        if (run.over) codeEnded();
        else if (type === "execute_reply") void whenQuiet(() => { output.mayBeIncomplete = true; codeEnded(); });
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
      socket = await this.connections.openSocket(runtime, `/api/kernels/${run.kernel}/channels?session_id=${run.connectionId}`, { message, closed: () => ending.resolve("broken") }, signal);
      onOpen();
      ask();
      void this.#look(runtime, run.kernel, () => heardAt, ask, over.signal).then(gone => { if (gone) ending.resolve(run.sent ? "process" : "broken"); });
      overdue = stop.aborted;
      if (!overdue) stop.addEventListener("abort", () => void stopCode(), { signal: over.signal });
      else if (seenFromOutside === "busy") void stopCode();
      // The code seems to have ended before it was told to. Then the kernel says so now.
      else void delivered().then(stopCode);
      return await ending.promise;
    } finally {
      over.abort();
      socket?.close();
      // One that is still on its way would meet the next code of the session.
      await interruption;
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
