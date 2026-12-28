import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const routeVariable = "OCX_ORCA_ROUTE";
export type OrcaMode = number | "direct";

export function routeMode(value: string | undefined): OrcaMode | undefined {
  if (value === "direct") return value;
  if (value && /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535) return Number(value);
  return undefined;
}

// Resolve the npm distribution's native program independently of PATH. The launcher
// never executes a command name or a path supplied by a dashboard request.
export function nativeCodex(appData: string): string | undefined {
  if (!isAbsolute(appData) || appData.includes(";")) return;
  const scope = join(appData, "npm", "node_modules", "@openai");
  // npm can hoist the optional platform package alongside Codex. Match its
  // nested-first lookup without walking any further up the directory tree.
  for (const root of [join(scope, "codex", "node_modules", "@openai"), scope]) {
    const exe = join(root, "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
    try {
      if (lstatSync(exe, { throwIfNoEntry: false })?.isFile()) return exe;
    } catch { return; }
  }
}

export function orcaClient(line: string): "orca" | "orca_desktop" | undefined {
  try {
    const message = JSON.parse(line);
    if (message?.method !== "initialize") return undefined;
    const name = message.params?.clientInfo?.name;
    if (name === "orca" || name === "orca_desktop") return name;
  } catch { /* Other clients keep their own protocol and configuration. */ }
  return undefined;
}

export function routeArgs(args: string[], mode: OrcaMode): string[] {
  const index = args.indexOf("app-server");
  if (index < 0) return args;
  const base = mode === "direct" ? "https://chatgpt.com" : "http://127.0.0.1:" + mode;
  const realtime = mode === "direct" ? "https://api.openai.com" : base;
  return [...args.slice(0, index), "-c", 'openai_base_url="' + base + '/backend-api/codex"',
    "-c", 'experimental_realtime_ws_base_url="' + realtime + '/v1"', ...args.slice(index)];
}
