import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pythonForWorker, workerEnv } from "./skydive-worker";
import { localProxy, savedModel, validSelector } from "./skydive-model";

export const ASK_USAGE = "ocx chatgpt skydive ask (--image <file> | --screen) [--model <id>] [--worker-dir <absolute-path>] <prompt>";

export function parseAsk(args: string[]) {
  const prompt = args.at(-1);
  if (!prompt?.trim() || prompt.startsWith("-") || prompt.length > 8192 || prompt.includes("\0")) return null;
  let image: string | undefined;
  let screen = false;
  let model: string | undefined;
  let workerDir: string | undefined;
  for (let i = 0; i < args.length - 1; i++) {
    const key = args[i];
    if (key === "--screen" && !screen) { screen = true; continue; }
    const value = args[++i];
    if (i >= args.length - 1 || !value?.trim() || value.startsWith("-") || /[\0\r\n]/.test(value)) return null;
    if (key === "--model" && !model && validSelector(value)) model = value;
    else if (key === "--image" && !image) image = resolve(value);
    else if (key === "--worker-dir" && !workerDir && isAbsolute(value)) workerDir = value;
    else return null;
  }
  if (Boolean(image) === screen) return null;
  return { model, image, screen, prompt, workerDir: workerDir ?? join(import.meta.dir, "../../native/skydive") };
}

export async function askSkydive(args: string[], platform: NodeJS.Platform): Promise<number> {
  const options = parseAsk(args);
  if (!options) { console.error(ASK_USAGE); return 64; }
  if (options.screen && platform !== "darwin" && platform !== "win32") {
    console.error("Screen capture requires macOS or Windows. Use --image with a saved file.");
    return 1;
  }
  const model = options.model ?? await savedModel();
  if (!model) { console.error("First run ocx chatgpt skydive set <id> or pass --model <id>."); return 1; }
  const python = pythonForWorker(options.workerDir, platform);
  const script = join(options.workerDir, "desktop.py");
  if (!existsSync(python) || !existsSync(script)) {
    console.error("Install the native/skydive worker environment or specify --worker-dir.");
    return 1;
  }
  if (options.image && !statSync(options.image, { throwIfNoEntry: false })?.isFile()) {
    console.error("Choose an existing image file.");
    return 1;
  }
  const proxy = await localProxy();
  if (!proxy) { console.error("Skydive requires a running OpenCodex IPv4 loopback proxy."); return 1; }
  console.error(`Sending one ${options.screen ? "primary screen capture" : "image"} and prompt to ${model} via OpenCodex.`);
  // The one-shot client has no listener, token or pointer permissions.
  const child = Bun.spawn([python, "-B", "-E", "-s", "-X", "utf8", script, "--proxy-port", String(proxy.port),
    "--proxy-pid", String(proxy.pid), "--model", model,
    ...(options.image ? ["--image", options.image] : ["--screen"]), "--", options.prompt], {
    cwd: options.workerDir, stdin: "ignore", stdout: "inherit", stderr: "inherit",
    env: workerEnv(platform === "win32" ? tmpdir() : undefined),
  });
  return await child.exited;
}
