import { isAbsolute, join, resolve } from "node:path";
import { validSelector } from "./skydive-selector";

export const SKYDIVE_USAGE = "ocx chatgpt skydive (--model <id> | --follow-model) --cert <pem> --key <pem> --token-file <path> [--port <port>] [--worker-dir <absolute-path>] [--control]";
export const ASK_USAGE = "ocx chatgpt skydive ask (--image <file> | --screen) [--model <id>] [--worker-dir <absolute-path>] <prompt>";

export function parseSkydiveArgs(args: string[]) {
  const values = new Map<string, string>();
  const keys = new Set(["--model", "--cert", "--key", "--token-file", "--port", "--worker-dir"]);
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (values.has(key)) return null;
    if (key === "--control" || key === "--follow-model") {
      values.set(key, "true");
      continue;
    }
    const value = args[++i];
    if (!keys.has(key) || !value?.trim() || value.startsWith("-") || /[\0\r\n]/.test(value)) return null;
    values.set(key, value);
  }
  const model = values.get("--model");
  const cert = values.get("--cert");
  const key = values.get("--key");
  const tokenFile = values.get("--token-file");
  const workerDir = values.get("--worker-dir") ?? join(import.meta.dir, "../../native/skydive");
  const port = values.get("--port") ?? "10101";
  const follow = values.has("--follow-model");
  if ((follow ? model !== undefined : !validSelector(model)) || !cert || !key || !tokenFile || !isAbsolute(workerDir)
    || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return null;
  return { model, follow, cert, key, tokenFile, port: Number(port), workerDir, control: values.has("--control") };
}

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
