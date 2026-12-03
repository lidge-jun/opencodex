import { statSync } from "node:fs";
import { win32 } from "node:path";

export type WindowsLauncherExtension = "vbs" | "js";

/** Select the alternative only for an absent optional component, never after an execution refusal. */
export function windowsSchedulerLauncherExtension(systemDirectory: string, probe: (file: string) => unknown = statSync): WindowsLauncherExtension {
  try {
    probe(win32.join(systemDirectory, "vbscript.dll"));
    return "vbs";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "js";
  }
}

export function buildWindowsLauncherJscript(script: string): string {
  // WSH JScript predates JSON's allowance for literal Unicode line separators in strings.
  const command = JSON.stringify(`"${script}"`).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return `WScript.Quit(new ActiveXObject("WScript.Shell").Run(${command}, 0, true));\r\n`;
}

/** Decode only the complete generated statement. Never evaluate a launcher during inspection. */
export function jscriptWrappedCommand(body: string): string | null {
  const match = /^WScript\.Quit\(new ActiveXObject\("WScript\.Shell"\)\.Run\(("(?:[^"\\]|\\.)*"), 0, true\)\);$/.exec(body.trim());
  if (!match) return null;
  try {
    const command: unknown = JSON.parse(match[1]!);
    if (typeof command !== "string" || !/^"[^"\r\n]+"$/.test(command)) return null;
    const file = command.slice(1, -1);
    return buildWindowsLauncherJscript(file).trim() === body.trim() ? file : null;
  } catch { return null; }
}
