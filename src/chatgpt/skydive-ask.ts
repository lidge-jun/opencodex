import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pythonForWorker, workerEnv } from "./skydive-worker";
import { localProxy, savedModel, validSelector } from "./skydive-model";

export const ASK_USAGE = "ocx chatgpt skydive ask (--image <file> | --screen) [--model <id>] [--worker-dir <absolute-path>] [--json] <prompt>";
export const MAX_PROMPT = 8192;
// Codex allows a tool 60 seconds. A person at a terminal can wait longer for a full answer.
const AGENT_SECONDS = 45;
const TERMINAL_SECONDS = 120;
const STARTUP_SECONDS = 5;

/**
 * `not_sent` proves that no image left this process. `unconfirmed` does not: the provider
 * may hold and bill the request, so callers must never resend it on their own.
 */
export type AskResult =
  | { status: "answered"; model: string; answer: string }
  | { status: "not_sent" | "unconfirmed"; model?: string; reason: string };

export interface AskRequest {
  prompt: string;
  image: { file: string } | { bytes: Uint8Array } | "screen";
  model?: string;
  workerDir: string;
  /** How long the provider may take. The worker is stopped shortly after. */
  seconds?: number;
  signal?: AbortSignal;
  announce?: (model: string) => void;
}

export function bundledWorker(): string {
  return join(import.meta.dir, "../../native/skydive");
}

export function parseAsk(args: string[]) {
  const prompt = args.at(-1);
  if (!prompt?.trim() || prompt.startsWith("-") || prompt.length > MAX_PROMPT || prompt.includes("\0")) return null;
  let image: string | undefined;
  let screen = false;
  let json = false;
  let model: string | undefined;
  let workerDir: string | undefined;
  for (let i = 0; i < args.length - 1; i++) {
    const key = args[i];
    if (key === "--screen" && !screen) { screen = true; continue; }
    if (key === "--json" && !json) { json = true; continue; }
    const value = args[++i];
    if (i >= args.length - 1 || !value?.trim() || value.startsWith("-") || /[\0\r\n]/.test(value)) return null;
    if (key === "--model" && !model && validSelector(value)) model = value;
    else if (key === "--image" && !image) image = resolve(value);
    else if (key === "--worker-dir" && !workerDir && isAbsolute(value)) workerDir = value;
    else return null;
  }
  if (Boolean(image) === screen) return null;
  return { model, image, screen, json, prompt, workerDir: workerDir ?? bundledWorker() };
}

/** Read the worker's JSON lines. A worker that stops early leaves only what it had already said. */
export function readReport(output: string, model: string, interrupted?: string): AskResult {
  let sent = false;
  let result: AskResult | undefined;
  const invalid: AskResult = { status: "unconfirmed", model, reason: "worker_report_invalid" };
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    if (result) return invalid;
    let message: { status?: unknown; answer?: unknown; reason?: unknown } | null;
    try { message = JSON.parse(line); } catch { return invalid; }
    if (message?.status === "sending" && !sent) {
      sent = true;
    } else if (message?.status === "answered" && sent && typeof message.answer === "string") {
      // Model text reaches a terminal or another model. Keep line breaks and joiners, drop
      // escape sequences and invisible direction or tag characters.
      const answer = message.answer.replace(/(?![\n\t\u200c\u200d])[\p{Cc}\p{Cf}]/gu, "");
      result = /[^\s\u200c\u200d]/u.test(answer) ? { status: "answered", model, answer }
        : { status: "unconfirmed", model, reason: "no_usable_answer" };
    } else if (message?.status === "not_sent" && !sent && typeof message.reason === "string"
        && ["image_unusable", "screen_unavailable", "proxy_unavailable"].includes(message.reason)) {
      result = { status: "not_sent", model, reason: message.reason };
    } else if (message?.status === "unconfirmed" && sent && typeof message.reason === "string"
        && (message.reason === "timeout" || message.reason === "no_usable_answer"
          || (message.reason.length === 8 && /^http_[1-5]\d{2}$/.test(message.reason)))) {
      result = { status: "unconfirmed", model, reason: message.reason };
    } else {
      return invalid;
    }
  }
  return result ?? (sent ? { status: "unconfirmed", model, reason: interrupted ?? "worker_stopped" }
    : { status: "not_sent", model, reason: interrupted ?? "worker_failed" });
}

/** Send one image and question through the local proxy. There is no listener, token, pointer or retry. */
export async function requestAnswer(request: AskRequest): Promise<AskResult> {
  const { image, workerDir, signal } = request;
  const python = pythonForWorker(workerDir);
  const script = join(workerDir, "desktop.py");
  if (!existsSync(python) || !existsSync(script)) return { status: "not_sent", reason: "worker_missing" };
  const model = request.model ?? await savedModel(signal);
  if (signal?.aborted) return { status: "not_sent", model, reason: "cancelled" };
  if (!model) return { status: "not_sent", reason: "model_not_selected" };
  const proxy = await localProxy().catch(() => null);
  if (signal?.aborted) return { status: "not_sent", model, reason: "cancelled" };
  if (!proxy) return { status: "not_sent", model, reason: "proxy_unavailable" };
  const seconds = request.seconds ?? AGENT_SECONDS;
  // An MCP question can contain private text. Keep both it and the image off the command line.
  const input = workerInput(image, request.prompt);
  const spawn = () => Bun.spawn([python, "-B", "-E", "-s", "-X", "utf8", script, "--json", "--proxy-port", String(proxy.port),
    "--proxy-pid", String(proxy.pid), "--model", model, "--timeout", String(seconds), ...input.args], {
    cwd: workerDir, stdin: input.stdin,
    stdout: "pipe", stderr: "ignore", windowsHide: true,
    env: workerEnv(process.platform === "win32" ? tmpdir() : undefined),
  });
  let child: ReturnType<typeof spawn>;
  // An interpreter that cannot start has sent nothing.
  try {
    request.announce?.(model);
    child = spawn();
  } catch { return { status: "not_sent", model, reason: "worker_failed" }; }
  return collectAskReport(child, model, (seconds + STARTUP_SECONDS) * 1000, signal);
}

export function workerInput(image: AskRequest["image"], prompt: string) {
  if (image !== "screen" && "bytes" in image) {
    const header = Buffer.from(JSON.stringify(prompt) + "\n");
    return { args: ["--request-stdin"], stdin: Buffer.concat([header, image.bytes]) };
  }
  const source = image === "screen" ? ["--screen"] : ["--image", image.file];
  return { args: [...source, "--", prompt], stdin: "ignore" as const };
}

interface AskWorker {
  stdout: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal: "SIGKILL"): void;
}

/** Drain the report and reap the child before another request can start. */
export async function collectAskReport(child: AskWorker, model: string, timeoutMs: number, signal?: AbortSignal): Promise<AskResult> {
  let reaped = false;
  const exit = child.exited.then(code => { reaped = true; return code; }, () => null);
  let interrupted: string | undefined;
  const halt = (reason: string) => {
    if (interrupted || reaped) return;
    interrupted = reason;
    // The worker may have exited before its exit event was observed.
    try { child.kill("SIGKILL"); } catch { /* Wait for the same handle below. */ }
  };
  const cancel = () => halt("cancelled");
  const timer = setTimeout(() => halt("timeout"), timeoutMs);
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  const lost: AskResult = { status: "unconfirmed", model, reason: "worker_report_lost" };
  try {
    const output = await new Response(child.stdout).text();
    const code = await exit;
    if (code === null) {
      halt("worker_report_lost");
      return lost;
    }
    if (code === 0 && !output.trim()) return lost;
    return readReport(output, model, interrupted);
  } catch {
    halt("worker_report_lost");
    await exit;
    return lost;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

const FIXES: Record<string, string> = {
  worker_missing: "Install the native/skydive worker from this OpenCodex version or specify its --worker-dir.",
  worker_failed: "Use the native/skydive files from this OpenCodex version and install their requirements.txt.",
  model_not_selected: "First run ocx chatgpt skydive set <id> or pass --model <id>.",
  proxy_unavailable: "Skydive requires a running OpenCodex IPv4 loopback proxy.",
  image_unusable: "Choose an existing image file of at most 16 megapixels.",
  screen_unavailable: "The screen could not be captured. Check the terminal's screen permission.",
  screen_unsupported: "Screen capture requires macOS or Windows. Use --image with a saved file.",
};

function isImageFile(path: string, stat: typeof statSync): boolean {
  try { return stat(path, { throwIfNoEntry: false })?.isFile() === true; }
  catch { return false; }
}

export async function askSkydive(args: string[], platform: NodeJS.Platform, stat = statSync): Promise<number> {
  const options = parseAsk(args);
  if (!options) { console.error(ASK_USAGE); return 64; }
  const { image, screen, json, prompt, model, workerDir } = options;
  let result: AskResult;
  if (screen && platform !== "darwin" && platform !== "win32") result = { status: "not_sent", reason: "screen_unsupported" };
  else if (image && !isImageFile(image, stat)) result = { status: "not_sent", reason: "image_unusable" };
  else result = await requestAnswer({
    prompt, model, workerDir, seconds: TERMINAL_SECONDS, image: image ? { file: image } : "screen",
    announce: id => console.error(`Sending one ${screen ? "primary screen capture" : "image"} and prompt to ${id} via OpenCodex.`),
  });
  if (json) console.log(JSON.stringify(result));
  else if (result.status === "answered") console.log(result.answer);
  else if (result.status === "not_sent") console.error(FIXES[result.reason] ?? `Nothing was sent (${result.reason}).`);
  else console.error(`No usable answer (${result.reason}). The provider may have received the image, so sending it again may be billed twice.`);
  return result.status === "answered" ? 0 : 1;
}
