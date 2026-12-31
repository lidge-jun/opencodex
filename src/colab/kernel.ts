import { randomUUID } from "node:crypto";
import { readBoundedResponseBody } from "../lib/bounded-body";
import type { ColabClock } from "./clock";
import { RuntimeUnreachableError, type ColabConnections, type RuntimeSocket } from "./connection";
import { assertAgentAccess, ColabRequestError } from "./errors";
import { ColabApiError } from "./google-api";
import type { OutputCollector } from "./output";
import type { OwnRuntime } from "./runtimes";

const SESSION_PREFIX = "opencodex-";
const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 60_000;
const STEADY_MS = 30_000;
const START_GIVE_UP_MS = 10 * 60_000;
const IDLE_LATE_MS = 5_000;
const LOOK_MS = 30_000;
const INTERRUPT_MS = 5_000;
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
    return undefined;
  }
}

const textOf = (value: unknown): string => typeof value === "string" ? value : "";

interface LastCell {
  number: number;
  process: string;
}

class CodeRun {
  readonly id: string = randomUUID();
  readonly connectionId: string = randomUUID();
  kernel = "";
  sent = false;
  before?: LastCell;
  arrived = false;
  answered = false;
  idle = false;
  interruptions = 0;

  constructor(readonly code: string, readonly startBy: number) {}

  get over(): boolean {
    return this.answered && this.idle;
  }

  startExpired(now: number): boolean {
    return !this.sent && now >= this.startBy;
  }
}

type CodeEnd = "itself" | "stopped" | "killed";

type Ending = "itself" | "stopped" | "process" | "stubborn" | "broken" | "mute";

interface KernelRequest {
  runtime: OwnRuntime;
  session: string;
  code: string;
  output: OutputCollector;
  stop: AbortSignal;
  onConnection: (there: boolean, trouble?: unknown) => void;
  onSent: () => void;
}

function mayPass(error: unknown): boolean {
  return error instanceof RuntimeUnreachableError
    || (error instanceof ColabApiError && ["unreachable", "unavailable", "quota", "sign_in_failed"].includes(error.code));
}

function isVerdict(error: unknown): boolean {
  return error instanceof ColabRequestError && (error.code === "session_lost" || error.code === "run_unclear");
}

export class ColabKernels {
  constructor(readonly connections: ColabConnections, readonly clock: ColabClock) {}

  async run(request: KernelRequest): Promise<CodeEnd> {
    const run = new CodeRun(request.code, this.clock.now() + START_GIVE_UP_MS);
    const leave = new AbortController();
    const timer = new AbortController();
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
          await this.#endProcess(runtime, run.kernel);
          if (run.interruptions < INTERRUPTIONS) throw new ColabRequestError("session_lost");
          return "killed";
        }
        if (ending === "stubborn" && await this.#endProcess(runtime, run.kernel)) return "killed";
      } catch (error) {
        trouble = error;
      }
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
    let overdue = false;

    const ask = (): void => {
      question = randomUUID();
      answered = idle = false;
      socket?.send(this.#message(run, question, "history_request", { hist_access_type: "range", session: 0, start: -1, stop: null, raw: true, output: false }));
    };
    const sendCode = (): void => {
      if (signal.aborted || stop.aborted || run.startExpired(this.clock.now())) return ending.resolve("broken");
      try {
        assertAgentAccess();
        this.connections.runtimes.assertRegistered(runtime);
      } catch (error) { return ending.reject(error); }
      run.sent = true;
      onSent();
      socket?.send(this.#message(run, run.id, "execute_request", { code: run.code, silent: false, store_history: true, user_expressions: {}, allow_stdin: false, stop_on_error: false }));
    };
    const codeEnded = (): void => ending.resolve(run.interruptions > 0 ? "stopped" : "itself");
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
      ending.reject(new ColabRequestError("run_unclear"));
    };
    const stopCode = async (): Promise<void> => {
      if (over.signal.aborted || !run.sent) return;
      if (run.interruptions === INTERRUPTIONS) return ending.resolve("stubborn");
      run.interruptions += 1;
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
    const delivered = (): Promise<void> => Promise.race([quiet(), this.clock.sleep(DELIVERY_MS, over.signal, true)]);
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
      else void delivered().then(stopCode);
      return await ending.promise;
    } finally {
      over.abort();
      socket?.close();
      await interruption;
    }
  }

  async #look(runtime: OwnRuntime, kernel: string, heardAt: () => number, ask: () => void, over: AbortSignal): Promise<boolean> {
    let idle = 0;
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

  async #openSession(runtime: OwnRuntime, session: string, signal: AbortSignal): Promise<string> {
    const name = `${SESSION_PREFIX}${session}`;
    const { kernel } = await this.#request(runtime, "/api/sessions", signal, "POST", { path: name, name, type: "console", kernel: { name: "python3" } }) ?? {};
    const id = isRecord(kernel) ? textOf(kernel.id) : "";
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new ColabApiError("unexpected_response");
    return id;
  }

  async #stateOf(runtime: OwnRuntime, kernel: string, signal: AbortSignal): Promise<string> {
    const answer = await this.#request(runtime, `/api/kernels/${kernel}`, signal);
    return answer ? textOf(answer.execution_state) : "dead";
  }

  async #request(runtime: OwnRuntime, path: string, signal: AbortSignal, method = "GET", body?: JsonRecord): Promise<JsonRecord | null> {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    const response = await this.connections.send(runtime, path, {
      method, signal: limited, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const { text } = await readBoundedResponseBody(response, { signal: limited, maxBytes: 64 * 1024 }).catch(() => ({ text: "" }));
    const answer = parseRecord(text);
    if (response.ok) return answer ?? {};
    if (response.status === 404 && answer) return null;
    if (!answer || response.status >= 500 || response.status === 429) throw new RuntimeUnreachableError();
    throw new ColabApiError("unexpected_response", { httpStatus: response.status });
  }

  #endProcess(runtime: OwnRuntime, kernel: string): Promise<boolean> {
    return this.#request(runtime, `/api/kernels/${kernel}`, runtime.gone.signal, "DELETE").then(() => true, () => false);
  }
}

function collect(output: OutputCollector, type: string, content: JsonRecord): void {
  const data = isRecord(content.data) ? content.data : {};
  const plain = textOf(data["text/plain"]);
  if (type === "stream") output.add(content.name === "stderr" ? "stderr" : "stdout", textOf(content.text));
  else if (type === "execute_result") output.add("result", plain);
  else if (type === "display_data" && plain) output.add("stdout", `${plain}\n`);
  else if (type === "error") {
    output.addError(textOf(content.ename) || "Error", textOf(content.evalue), Array.isArray(content.traceback) ? content.traceback.map(textOf).join("\n") : "");
  }
}

function lastCell({ status, history }: JsonRecord, process: string): LastCell | undefined {
  if (process === "" || !Array.isArray(history) || (status !== undefined && status !== "ok")) return undefined;
  const last: unknown = history.at(-1);
  const number: unknown = Array.isArray(last) ? last[1] : 0;
  return typeof number === "number" ? { number, process } : undefined;
}
