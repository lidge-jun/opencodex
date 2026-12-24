/**
 * The Python processes of a pretend Colab runtime, as its Jupyter server showed them on 2026-12-24:
 * code goes on without a connection, the next connection with the same `session_id` gets what was
 * held back, and what was sent before the server noticed the break is lost.
 */
import { randomUUID } from "node:crypto";
import type { AcceptSocket, ServerEnd, SocketClient } from "./pretend-socket";
import { MARKER } from "./google-colab-fixture";

/** What code can do besides returning its output. */
export interface Shell {
  print(text: string, stream?: "stdout" | "stderr"): void;
  /** Sends any other message about the code. */
  tell(type: string, content: Record<string, unknown>): void;
  readonly kernel: FakeKernel;
}

export interface PythonOutcome {
  stdout?: string;
  stderr?: string;
  result?: string;
  executionError?: { name: string; value: string; traceback: string[] };
}

export type Python = (code: string, variables: Map<string, string>, shell: Shell) => PythonOutcome | void | Promise<PythonOutcome | void>;

interface Message {
  header: { msg_id: string; msg_type: string };
  content: Record<string, unknown>;
}

/** A client, or what the server still takes for one. */
interface Connection {
  id: string;
  /** Undefined once the connection broke. */
  client?: SocketClient;
  /** So many messages are lost until the server notices. */
  losing: number;
}

export class FakeKernel {
  readonly id = randomUUID();
  /** Another one after every new start, as the ID a kernel puts into its messages. */
  process = randomUUID();
  state: "idle" | "busy" | "starting" = "idle";
  /** The code does not react to an interruption. */
  stubborn = false;
  /** The kernel cannot say which cells it took. */
  forgetful = false;
  /** Asked about every message that arrives, by type. False loses it. */
  onMessage: (type: string) => boolean = () => true;
  /** Passes on what was held back, in its own time. Whatever comes meanwhile waits behind it. */
  deliver?: (held: string[], send: (text: string) => void) => Promise<void>;
  #variables = new Map<string, string>();
  #cells: string[] = [];
  #turn: Promise<void> = Promise.resolve();
  #interrupt?: () => void;
  #connection?: Connection;
  #heldBack?: { id: string; messages: string[] };

  constructor(readonly path: string, readonly python: () => Python, readonly started: (code: string) => void) {}

  // --- What a test does to it --------------------------------------------------------------------

  /** A cell can clear its own history without restarting the process. */
  resetHistory(): void {
    this.#cells = [];
  }

  /**
   * The connection breaks. `lost` messages go into it before the server notices. `silent`: nobody
   * tells the client either, and the server never notices.
   */
  drop({ lost = 0, silent = false } = {}): void {
    const { client } = this.#connection!;
    Object.assign(this.#connection!, { client: undefined, losing: silent ? Infinity : lost });
    if (!silent) client?.close();
  }

  /** The process ends. The server starts another one under the same ID and says so, unless `silent`. */
  die({ silent = false } = {}): void {
    this.process = randomUUID();
    this.#variables = new Map();
    this.#cells = [];
    this.#turn = Promise.resolve();
    this.state = "starting";
    if (!silent) this.#send("status", { execution_state: "restarting" });
  }

  // --- What the server does ----------------------------------------------------------------------

  accept(id: string): AcceptSocket {
    return client => {
      const own: Connection = { id, client, losing: 0 };
      this.#connection?.client?.close();
      this.#connection = own;
      const held = this.#heldBack?.id === id ? this.#heldBack.messages : [];
      this.#heldBack = undefined;
      if (this.deliver) {
        const waiting: string[] = [];
        own.client = { send: text => { waiting.push(text); }, close: () => client.close() };
        void this.deliver(held, text => client.send(text)).then(() => {
          for (const text of waiting) client.send(text);
          if (own.client) own.client = client;
        });
      } else for (const text of held) client.send(text);
      return {
        message: text => { 
          const message = JSON.parse(text) as Message;
          if (own.client && this.onMessage(message.header.msg_type)) this.#take(message);
        },
        closed: () => {
          if (!own.client || this.#connection !== own) return;
          this.#connection = undefined;
          this.#heldBack = { id, messages: [] };
        },
        get alive() { return own.client !== undefined; },
      } satisfies ServerEnd;
    };
  }

  interrupt(): void {
    if (!this.stubborn) this.#interrupt?.();
  }

  /** The server ends it for good. */
  end(): void {
    this.process = randomUUID();
    this.#connection?.client?.close();
    this.#connection = undefined;
  }

  #send(type: string, content: Record<string, unknown>, about?: string, channel = "iopub"): void {
    const text = JSON.stringify({
      channel, header: { msg_id: randomUUID(), msg_type: type, session: this.process, username: "kernel", version: "5.3" },
      parent_header: about ? { msg_id: about } : {}, metadata: { note: MARKER }, content,
    });
    const connection = this.#connection;
    if (connection?.client) return connection.client.send(text);
    if (connection && connection.losing > 0) {
      connection.losing -= 1;
      return;
    }
    if (connection) this.#heldBack = { id: connection.id, messages: [] };
    this.#connection = undefined;
    this.#heldBack?.messages.push(text);
  }

  /** One thing after the other. What waits for its turn is lost with the process. */
  #take(message: Message): void {
    const { process } = this;
    this.#turn = this.#turn.then(() => process === this.process ? this.#answer(message) : undefined);
  }

  async #answer({ header: { msg_id: id, msg_type: type }, content }: Message): Promise<void> {
    const { process } = this;
    this.#status("busy", id);
    if (type === "execute_request") await this.#execute(id, String(content.code));
    else this.#send("history_reply", this.forgetful ? { status: "error" } : { status: "ok", history: this.#history(content) }, id, "shell");
    if (process === this.process) this.#status("idle", id);
  }

  #status(state: "busy" | "idle", about: string): void {
    this.state = state;
    this.#send("status", { execution_state: state }, about);
  }

  /** IPython keeps an empty cell 0, and counts a negative start from the end. */
  #history({ hist_access_type: access, session, start }: Record<string, unknown>): unknown[] {
    if (access !== "range" || session !== 0) throw new Error("The pretend kernel knows only the cells of its own process.");
    const cells = ["", ...this.#cells];
    return cells.map((code, number) => [0, number, code]).slice(Number(start));
  }

  async #execute(id: string, code: string): Promise<void> {
    const { process } = this;
    this.#cells.push(code);
    this.started(code);
    this.#send("execute_input", { code, execution_count: this.#cells.length }, id);
    const tell = (type: string, content: Record<string, unknown>): void => { if (process === this.process) this.#send(type, content, id); };
    const shell: Shell = { tell, kernel: this, print: (text, name = "stdout") => tell("stream", { name, text }) };
    const interrupted = new Promise<PythonOutcome>(resolve => {
      this.#interrupt = () => resolve({ executionError: { name: "KeyboardInterrupt", value: "", traceback: ["KeyboardInterrupt"] } });
    });
    const { stdout, stderr, result, executionError } = await Promise.race([Promise.resolve(this.python()(code, this.#variables, shell)), interrupted]) ?? {};
    this.#interrupt = undefined;
    if (stdout) shell.print(stdout);
    if (stderr) shell.print(stderr, "stderr");
    if (result) tell("execute_result", { execution_count: this.#cells.length, data: { "text/plain": result, "text/html": MARKER } });
    if (executionError) tell("error", { ename: executionError.name, evalue: executionError.value, traceback: executionError.traceback });
    if (process === this.process) this.#send("execute_reply", { status: executionError ? "error" : "ok", execution_count: this.#cells.length }, id, "shell");
  }
}
