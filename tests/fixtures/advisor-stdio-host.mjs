import { serveAdvisorMcp } from "../../src/advisor/mcp-server.ts";

globalThis.fetch = () => { throw new Error("Unexpected network request"); };
const [scenario, mode] = process.argv.slice(2);
const write = process.stdout.write.bind(process.stdout);
const tick = () => new Promise(resolve => setImmediate(resolve));

async function lateFailure(finish) {
  const error = Object.assign(new Error("reader closed"), { code: "EPIPE" });
  finish(error);
  await tick();
  process.stdout.emit("error", error);
}

async function serveConsultations() {
  const { promise: cancellation, resolve: release } = Promise.withResolvers();
  const fetchImpl = async (url, init) => {
    if (url !== "http://advisor.test.invalid/api/advisor/consult" || init.method !== "POST") {
      throw new Error("Unexpected fixture request");
    }
    const payload = JSON.parse(init.body);
    const { question, consultationId, budgetId, waitMs } = payload;
    if ("taskId" in payload || "sessionId" in payload) console.error("Unexpected transcript selector");
    if (question === "cancel me" && budgetId !== "task-a") console.error("Unexpected task budget");
    if (question === "independent" && budgetId !== "session-b") console.error("Unexpected session budget");
    if (question === "start" && budgetId === "wire-test" && waitMs === 20_000) {
      return Response.json({ status: "in_progress", consultationId: "fixture-consult", elapsedMs: 31 });
    }
    if (consultationId === "fixture-consult") {
      return Response.json({ status: "completed", content: "Fixture advice" });
    }
    if (question === "independent") {
      await cancellation;
      init.signal.throwIfAborted();
      return Response.json({ status: "completed", content: "Independent advice" });
    }
    if (question === "cancel me" || question === "close me") {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          console.error("Fixture abort: " + question);
          if (question === "cancel me") release();
          reject(init.signal.reason);
        }, { once: true });
      });
    }
    throw new Error("Unexpected fixture payload");
  };
  await serveAdvisorMcp({ baseUrl: "http://advisor.test.invalid", fetchImpl, waitMs: 20_000, progressIntervalMs: 25,
    onShutdownTimeout() { console.error("Shutdown timed out"); } });
  console.error("Fixture host returned");
}

async function holdUntilEof() {
  let finish;
  process.stdout.write = (chunk, ...args) => {
    if (JSON.parse(chunk.toString()).result?.resultType !== "complete") return write(chunk, ...args);
    finish = args.at(-1);
    console.error("held completion");
    return false;
  };
  process.exitCode = mode === "preset" ? 7 : 0;
  if (mode === "embedded") {
    let notices = 0;
    await serveAdvisorMcp({ onShutdownTimeout() { notices++; } });
    finish();
    console.error("host returned", notices);
  } else await serveAdvisorMcp({}, "cli");
}

async function repeatShutdown() {
  const pending = [];
  const count = () => [process.stdout.listenerCount("error"), process.stdout.listenerCount("close")];
  const before = count();
  const received = [];
  const observe = chunk => received.push(chunk.toString());
  process.stdin.on("data", observe);
  process.stdout.write = (chunk, ...args) => {
    const frame = JSON.parse(chunk.toString());
    if (frame.result?.resultType === "complete") {
      pending.push(args.at(-1));
      return false;
    }
    const result = write(chunk, ...args);
    if (frame.method === "notifications/subscriptions/acknowledged") process.kill(process.pid, "SIGTERM");
    return result;
  };
  for (let i = 0; i < 2; i++) {
    console.error("ready");
    await serveAdvisorMcp();
  }
  process.stdout.write = write;
  const guards = count().map((n, i) => n - before[i]);
  const flowing = process.stdin.readableFlowing;
  console.error("detached");
  await new Promise(resolve => process.stdin.once("end", resolve));
  process.stdin.off("data", observe);
  pending[0]();
  await lateFailure(pending[1]);
  console.log(JSON.stringify({ guards, flowing, restored: before.join() === count().join(),
    received: received.join("").endsWith("host input\n") }));
}

async function signalShutdown() {
  const embedded = mode !== "draining" && mode !== "blocked";
  let finish;
  let errors = 0;
  if (mode === "host-listener") process.stdout.on("error", () => errors++);
  const listeners = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM"),
    process.stdin.listenerCount("data"), process.stdin.listenerCount("end"), process.stdin.listenerCount("close"),
    process.stdout.listenerCount("error"), process.stdout.listenerCount("close")].join(",");
  const before = listeners();
  process.stdout.write = (chunk, ...args) => {
    const frame = JSON.parse(chunk.toString());
    if (embedded && frame.id === 11 && frame.result?.resultType === "complete") {
      // Complete the write only after control returns to the embedding application.
      finish = args.at(-1);
      console.error("held completion");
      return false;
    }
    const accepted = write(chunk, ...args);
    if (frame.method === "notifications/subscriptions/acknowledged") {
      console.error("ack");
      if (mode === "blocked") {
        const drained = write(" ".repeat(2 * 1024 * 1024));
        console.error("backpressure", !drained);
      }
      process.kill(process.pid, "SIGTERM");
    }
    return accepted;
  };
  if (embedded) await serveAdvisorMcp();
  else await serveAdvisorMcp({}, "cli");
  process.stdout.write = write;
  if (embedded) {
    if (mode === "embedded") finish();
    else await lateFailure(finish);
    await tick();
    if (errors !== (mode === "host-listener" ? 1 : 0)) console.error("Unexpected host event count");
  }
  if (listeners() !== before || process.stdout.destroyed) console.error("Unexpected listener or closed stdout");
  console.error("host returned");
}

switch (scenario) {
  case "consult": await serveConsultations(); break;
  case "eof": await holdUntilEof(); break;
  case "repeat": await repeatShutdown(); break;
  case "signal": await signalShutdown(); break;
  default: throw new Error("Unknown Advisor fixture scenario");
}
