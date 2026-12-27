import { extname, win32 } from "node:path";
import { readBoundedProjectConfig } from "../codex/project-config-warnings";
import { buildWindowsCodexShim, SHIM_MARKER, WINDOWS_CMD_SHIM_INVOCATION_ENV } from "../codex/shim-templates";
import type { BunRuntimeSource } from "../lib/bun-runtime";

export const CODEX_UNVERIFIED_SHIM = "opencodex: cannot verify Codex shim bypass; launch refused. Run 'ocx codex-shim install' to refresh an obsolete shim, or select the native Codex executable.";

/** A content check for the generated CMD control flow, not Windows backing-file provenance. */
export function codexCommandCanBypass(selected: string, env: Record<string, string | undefined>, platform = process.platform): boolean {
  if (platform !== "win32" || ![".cmd", ".bat"].includes(extname(selected).toLowerCase())) return true;
  const content = readBoundedProjectConfig(selected);
  if (content === null) return false;
  // Ordinary npm launchers remain ordinary executable code. Managed/obsolete wrappers must
  // prove the whole emitted control flow, including the unique terminal bypass destination.
  if (!content.includes(SHIM_MARKER) && !/OCX_|OPENCODEX_API_AUTH_TOKEN|service-api-token/i.test(content)) return true;
  const source = /^set "OCX_BUN_RUNTIME_SOURCE=(override|bundled|process|standalone)"\r?$/m.exec(content)?.[1] as BunRuntimeSource | undefined;
  if (!source) return false;
  const normalize = (text: string): string | null => {
    let invalid = false;
    const normalized = text.replace(/\r\n/g, "\n").replace(/^set "(OCX_REAL_CODEX|OCX_BUN|OCX_CLI|OCX_API_TOKEN_FILE|OCX_BUN_RUNTIME_PATH)=([^"\n]*)"$/gm, (_line, key: string, raw: string) => {
      const expanded = raw.replace(/^%(USERPROFILE|LOCALAPPDATA|APPDATA)%/i, (_prefix, variable: string) => env[variable.toUpperCase()] ?? "");
      // Restrict substitutions to literal local paths. Refuse CMD expansion, separators,
      // delayed expansion and control bytes rather than interpreting batch escaping.
      if (!/^[a-z]:[\\/]/i.test(expanded) || !win32.isAbsolute(expanded) || /[%!^&|<>"\x00-\x1f\x7f]/.test(expanded)) invalid = true;
      return `set "${key}=<local-path>"`;
    });
    return invalid ? null : normalized;
  };
  const expected = buildWindowsCodexShim("C:\\ocx\\codex.cmd", "C:\\ocx\\bun.exe", "C:\\ocx\\cli.ts", source, "C:\\ocx\\service-api-token");
  // Accept both the current parenthesized-ensure rev-1 template and the pre-#10128 rev-1 template
  // (which shares identical bypass-before-token control flow) so existing rev-1 shims keep launching.
  const expectedPriorRev1 = expected
    .replace(`:ensure_ocx\r\n(\r\nsetlocal\r\nset "${WINDOWS_CMD_SHIM_INVOCATION_ENV}=1"\r\n`, ":ensure_ocx\r\nsetlocal\r\n")
    .replace('endlocal\r\n"%OCX_REAL_CODEX%" %*\r\nexit /b\r\n)\r\n:run_codex', "endlocal\r\n:run_codex");
  const actual = normalize(content);
  return actual !== null && (actual === normalize(expected) || actual === normalize(expectedPriorRev1));
}
