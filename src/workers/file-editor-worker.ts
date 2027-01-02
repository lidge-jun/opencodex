import {
  MAX_WORKER_LINE_BYTES,
  errorResponse,
  parseWorkerRequestLine,
  sanitizeWorkerText,
  serializeWorkerResponse,
  type FileEditorResponse,
} from "./file-editor-protocol";
import { dispatchFileEditorRequest } from "./index";

const SHUTDOWN_DRAIN_GRACE_MS = 5_500;

function formatSanitizedArgs(args: readonly unknown[]): string {
  return args
    .map(arg => {
      if (typeof arg === "string") return sanitizeWorkerText(arg);
      if (arg instanceof Error) return sanitizeWorkerText(arg.message);
      try {
        return sanitizeWorkerText(JSON.stringify(arg));
      } catch {
        return sanitizeWorkerText(String(arg));
      }
    })
    .join(" ");
}

function wrapSanitizedWrite(
  sink: typeof process.stderr.write,
): typeof process.stderr.write {
  return (
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    maybeCb?: (err?: Error | null) => void,
  ): boolean => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    const sanitized = sanitizeWorkerText(text);
    const cb = typeof encodingOrCb === "function" ? encodingOrCb : maybeCb;
    if (cb) return sink(sanitized, cb);
    return sink(sanitized);
  };
}

function installProtocolStdioGuards(): (response: FileEditorResponse) => Promise<void> {
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  const rawStderrWrite = process.stderr.write.bind(process.stderr);

  const writeStderrSanitized = (args: readonly unknown[]): void => {
    rawStderrWrite(`${formatSanitizedArgs(args)}\n`);
  };

  // Isolate NDJSON stdout and redact all stderr output so delegated modules cannot corrupt frames or leak secrets.
  console.log = (...args: unknown[]) => writeStderrSanitized(args);
  console.info = (...args: unknown[]) => writeStderrSanitized(args);
  console.debug = (...args: unknown[]) => writeStderrSanitized(args);
  console.warn = (...args: unknown[]) => writeStderrSanitized(args);
  console.error = (...args: unknown[]) => writeStderrSanitized(args);

  const sanitizedStderr = wrapSanitizedWrite(rawStderrWrite);
  process.stdout.write = sanitizedStderr;
  process.stderr.write = sanitizedStderr;

  return (response: FileEditorResponse) =>
    new Promise<void>((resolve, reject) => {
      const payload = serializeWorkerResponse(response);
      rawStdoutWrite(payload, (err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });
}

async function runFileEditorWorker(): Promise<void> {
  const writeResponse = installProtocolStdioGuards();
  const controller = new AbortController();
  let shuttingDown = false;
  let exitCode = 0;
  let tail: Promise<void> = Promise.resolve();
  let buffer = "";
  let bufferBytes = 0;
  let lineOverflow = false;

  const failOnWriteError = (error: unknown): void => {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`file-editor-worker write error: ${detail}\n`);
    exitCode = 1;
    shuttingDown = true;
    controller.abort();
    process.stdin.pause();
  };

  const enqueueError = (response: FileEditorResponse): void => {
    tail = tail
      .then(async () => {
        if (shuttingDown) return;
        await writeResponse(response);
      })
      .catch(failOnWriteError);
  };

  const enqueueLine = (rawLine: string): void => {
    const trimmed = rawLine.replace(/\r$/, "");
    if (trimmed.trim().length === 0) return;
    tail = tail
      .then(async () => {
        if (shuttingDown || controller.signal.aborted) return;
        const parsed = parseWorkerRequestLine(trimmed);
        if (!parsed.ok) {
          await writeResponse(parsed.response);
          return;
        }
        const response = await dispatchFileEditorRequest(parsed.request, controller.signal);
        if (!shuttingDown) await writeResponse(response);
      })
      .catch(failOnWriteError);
  };

  const handleSignal = (signal: NodeJS.Signals): void => {
    const code = signal === "SIGINT" ? 130 : 143;
    if (shuttingDown) return;
    shuttingDown = true;
    controller.abort();
    process.stdin.pause();
    const timer = setTimeout(() => process.exit(exitCode || code), SHUTDOWN_DRAIN_GRACE_MS);
    timer.unref();
    void tail.finally(() => {
      clearTimeout(timer);
      process.exit(exitCode || code);
    });
  };

  process.on("SIGTERM", handleSignal);
  process.on("SIGINT", handleSignal);

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    if (shuttingDown) return;
    let cursor = 0;
    while (cursor < chunk.length) {
      const nl = chunk.indexOf("\n", cursor);
      const end = nl === -1 ? chunk.length : nl;
      const segment = chunk.slice(cursor, end);
      if (!lineOverflow) {
        buffer += segment;
        bufferBytes += Buffer.byteLength(segment, "utf8");
        if (bufferBytes > MAX_WORKER_LINE_BYTES) {
          lineOverflow = true;
          buffer = "";
          bufferBytes = 0;
          enqueueError(errorResponse(null, "INVALID_REQUEST", "request line exceeds maximum size", false));
        }
      }
      if (nl !== -1) {
        if (lineOverflow) {
          lineOverflow = false;
        } else {
          const line = buffer;
          buffer = "";
          bufferBytes = 0;
          enqueueLine(line);
        }
        cursor = nl + 1;
      } else {
        cursor = chunk.length;
      }
    }
  });

  process.stdin.on("end", () => {
    if (!shuttingDown) {
      if (!lineOverflow && buffer.trim().length > 0) {
        const line = buffer;
        buffer = "";
        bufferBytes = 0;
        enqueueLine(line);
      }
      void tail.finally(() => {
        process.exit(exitCode);
      });
    }
  });

  process.stdin.on("error", error => {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`file-editor-worker stdin error: ${detail}\n`);
    exitCode = 1;
    shuttingDown = true;
    controller.abort();
    void tail.finally(() => process.exit(exitCode));
  });
}

if (import.meta.main) {
  void runFileEditorWorker();
}
