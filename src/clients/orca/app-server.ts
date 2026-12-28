// Private Windows entry point, on PATH only for Orca launched by the dashboard.
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { runtimeBaseUrl, runtimeRequest } from "../../cli/runtime-api";
import { codexCapacity, usageReader, type QuotaReport } from "./protocol";
import { nativeCodex, orcaClient, routeArgs, routeMode, routeVariable } from "./route";

const args = process.argv.slice(2);
const mode = routeMode(process.env[routeVariable]);
const dir = dirname(process.execPath);
const exe = nativeCodex(process.env.APPDATA ?? "");
const env = { ...process.env };
delete env[routeVariable];
for (const key of Object.keys(env)) {
  if (key.toLowerCase() === "path") {
    env[key] = env[key]?.split(";").filter(s => s.toLowerCase() !== dir.toLowerCase()).join(";");
  }
}

async function capacity() {
  // The private launcher lives directly below the launching runtime's home.
  // Only this reader needs it. The native Codex child keeps its own environment.
  process.env.OPENCODEX_HOME = dirname(dir);
  const deadline = AbortSignal.timeout(2200);
  const baseUrl = await runtimeBaseUrl({}, { signal: deadline });
  if (baseUrl !== "http://127.0.0.1:" + mode) return;
  const payload = await runtimeRequest<{ reports?: QuotaReport[] }>("/api/provider-quotas",
    { signal: deadline, redirect: "error" }, { baseUrl });
  return codexCapacity(payload);
}

async function firstMessage() {
  // Other stdio consumers may not speak first. Leave their bytes untouched.
  return new Promise<Buffer>(resolve => {
    let data = Buffer.alloc(0);
    function finish() {
      clearTimeout(timer);
      process.stdin.pause();
      process.stdin.off("data", collect);
      process.stdin.off("end", finish);
      resolve(data);
    }
    function collect(chunk: Buffer) {
      data = Buffer.concat([data, chunk]);
      if (data.includes(10) || data.length > 65536) finish();
    }
    const timer = setTimeout(finish, 2000);
    process.stdin.once("end", finish);
    process.stdin.on("data", collect);
  });
}

async function main() {
  const stdio = mode !== undefined && args.includes("app-server") && !args.includes("--listen")
    && !args.includes("--help") && !process.stdin.isTTY;
  const prefix = stdio ? await firstMessage() : Buffer.alloc(0);
  const end = prefix.indexOf(10);
  const client = end >= 0 && end <= 65536 ? orcaClient(prefix.toString("utf8", 0, end)) : undefined;
  const reader = client === "orca" && typeof mode === "number" ? usageReader(capacity) : undefined;
  const child = spawn(exe, client && mode ? routeArgs(args, mode) : args, {
    env, windowsHide: true, stdio: [stdio ? "pipe" : "inherit", reader ? "pipe" : "inherit", "inherit"],
  });
  child.once("error", () => process.exit(1));
  child.once("close", code => {
    process.stdin.pause();
    if (reader && !reader.output.readableEnded) reader.output.once("end", () => process.exit(code ?? 1));
    else process.exit(code ?? 1);
  });
  if (child.stdout && reader) child.stdout.pipe(reader.output).pipe(process.stdout, { end: false });
  if (child.stdin) {
    child.stdin.on("error", () => process.stdin.pause());
    const dest = reader ? reader.input : child.stdin;
    if (reader) reader.input.pipe(child.stdin);
    if (prefix.length) dest.write(prefix);
    if (process.stdin.readableEnded) dest.end();
    else process.stdin.pipe(dest);
  }
}

if (!process.env.APPDATA) process.exit(1);
void main().catch(() => process.exit(1));
