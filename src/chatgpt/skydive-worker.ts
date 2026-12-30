import { join } from "node:path";

// Never pass credentials, proxy variables or Python startup settings to the worker.
export function pythonForWorker(root: string, platform = process.platform) {
  return platform === "win32"
    ? join(root, ".venv", "Scripts", "python.exe")
    : join(root, ".venv", "bin", "python");
}

export function workerEnv(temp?: string): Record<string, string | undefined> {
  if (process.platform === "win32") {
    const root = process.env.SystemRoot;
    if (!root || !/^[A-Za-z]:[\\/]/.test(root)) throw new Error("Missing Windows directory");
    return { SystemRoot: root, WINDIR: root, PATH: join(root, "System32"), TEMP: temp, TMP: temp };
  }
  return { PATH: "/usr/bin:/bin", HOME: temp, TMPDIR: temp ?? process.env.TMPDIR };
}
