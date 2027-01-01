import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { localProxy, savedModel } from "./skydive-model";
import { ASK_USAGE, parseAsk } from "./skydive-options";

export async function askSkydive(args: string[], platform: NodeJS.Platform): Promise<number> {
  const options = parseAsk(args);
  if (!options) { console.error(ASK_USAGE); return 64; }
  if (options.screen && platform !== "darwin") {
    console.error("Screen capture requires macOS. Use --image with a saved file.");
    return 1;
  }
  const model = options.model ?? savedModel();
  if (!model) { console.error("First run ocx chatgpt skydive set <id> or pass --model <id>."); return 1; }
  const python = join(options.workerDir, ".venv/bin/python");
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
  const child = Bun.spawn([python, "-B", "-E", "-s", script, "--proxy-port", String(proxy.port),
    "--proxy-pid", String(proxy.pid), "--model", model,
    ...(options.image ? ["--image", options.image] : ["--screen"]), "--", options.prompt], {
    cwd: options.workerDir, stdin: "ignore", stdout: "inherit", stderr: "inherit",
    env: { PATH: "/usr/bin:/bin", TMPDIR: process.env.TMPDIR },
  });
  return await child.exited;
}
