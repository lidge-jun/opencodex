import { isResumeProfile } from "../messaging/resume-permissions";
import { isAbsolute } from "node:path";
import type { QueueMcpOptions } from "../messaging/mcp-queue-rpc";

/** Validate all syntax before importing the MCP host or resolving any executable/home. */
export function parseQueueMcpArgs(argv: readonly string[]): QueueMcpOptions | null {
  let reads = false, resume = false, handoff = false;
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--allow-reply-read") {
      if (reads) return null;
      reads = true;
      continue;
    }
    if (flag === "--allow-resume") {
      if (resume) return null;
      resume = true;
      continue;
    }
    if (flag === "--allow-handoff") {
      if (handoff) return null;
      handoff = true;
      continue;
    }
    const value = argv[++i];
    if (!["--codex", "--codex-home", "--resume-socket", "--resume-permissions", "--handoff-socket"].includes(flag) || values[flag] !== undefined
      || !value || (flag === "--resume-permissions" ? !isResumeProfile(value) : !isAbsolute(value)) || /[\x00-\x1f]/.test(value)) return null;
    values[flag] = value;
  }
  if (!values["--codex"] || !values["--codex-home"] || (resume
    ? !values["--resume-socket"] || !values["--resume-permissions"]
    : values["--resume-socket"] || values["--resume-permissions"])
    || (handoff ? !values["--handoff-socket"] : values["--handoff-socket"])) return null;
  return { codex: values["--codex"], codexHome: values["--codex-home"], ...(reads ? { allowReplyRead: true } : {}),
    ...(resume ? { allowResume: true, resumeSocket: values["--resume-socket"], resumePermissions: values["--resume-permissions"] } : {}),
    ...(handoff ? { allowHandoff: true, handoffSocket: values["--handoff-socket"] } : {}) };
}

export async function runMessageMcpCommand(argv: readonly string[]): Promise<number> {
  const options = parseQueueMcpArgs(argv);
  if (!options) {
    console.error("Usage: ocx message mcp --codex <absolute-cli-path> --codex-home <absolute-existing-home> [--allow-reply-read] [--allow-resume --resume-socket <absolute-existing-unix-socket> --resume-permissions <profile-id>] [--allow-handoff --handoff-socket <absolute-existing-unix-socket>]");
    return 64;
  }
  if (process.platform === "win32") {
    console.error("Queue MCP currently supports macOS and Linux only.");
    return 1;
  }
  try { await (await import("../messaging/mcp-queue-server")).serveQueueMcp(options); return 0; }
  catch { console.error("Queue MCP could not serve the stdio connection."); return 1; }
}
