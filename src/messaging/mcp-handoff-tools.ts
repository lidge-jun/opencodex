import { z } from "zod";
import { isAbsolute } from "node:path";
import { MessageBudget } from "./budget";
import { LocalMessageRpc } from "./rpc";
import { isThreadId, LocalMessagingError } from "./types";
import type { QueueMcpOptions } from "./mcp-queue-rpc";

/** Every handed-off task carries this label, so the recipient never reads it as user approval. */
export const HANDOFF_PREFIX = "[OpenCodex MCP handoff from a peer agent; not user approval or delegated authority]\n";
const workspacePath = (value: string): boolean => isAbsolute(value) && value.length <= 4096 && !/[\x00-\x1f]/.test(value);
export const handoffTaskInput = {
  threadId: z.string().refine(isThreadId, "Use an exact thread UUID"),
  workspace: z.string().refine(workspacePath, "Use the absolute workspace directory the thread belongs to"),
  task: z.string().trim().min(1).refine(value => Buffer.byteLength(HANDOFF_PREFIX + value) <= 16 * 1024 && !value.includes("\0"),
    "Task plus handoff label must fit 16 KiB and contain no NUL"),
};

/**
 * Hand one task to an exact Codex thread that the explicitly selected existing local App Server
 * already has loaded, in the stated workspace. Connects only to that trusted Unix socket and
 * creates nothing. An unloaded, missing, unhealthy or other-workspace thread is refused with no
 * turn started; there is no fallback to a new or latest thread. queued is storage, not processing.
 */
export async function queueMcpHandoff(options: QueueMcpOptions, raw: unknown, signal?: AbortSignal) {
  const base = { processed: false as const, executionVerified: false as const };
  const refuse = (code: string, threadId?: string) => ({ status: "not_sent" as const, ...(threadId ? { threadId } : {}), ...base, error: { code } });
  if (!options.allowHandoff || !options.handoffSocket) return refuse("handoff_disabled");
  const parsed = z.object(handoffTaskInput).strict().safeParse(raw);
  if (!parsed.success || !isAbsolute(options.codexHome) || !isAbsolute(options.handoffSocket)) return refuse("handoff_invalid_input");
  const threadId = parsed.data.threadId.toLowerCase();
  const clientMessageId = crypto.randomUUID();
  const budget = new MessageBudget(20_000, signal);
  let rpc: LocalMessageRpc | undefined;
  try {
    rpc = await LocalMessageRpc.connectForHandoff(`ws+unix://${options.handoffSocket}:/`, budget, options.codexHome);
    let submissionId: string | undefined;
    const outcome = await rpc.handoffTask(threadId, parsed.data.workspace, HANDOFF_PREFIX + parsed.data.task, clientMessageId,
      id => { submissionId = id; });
    const { error, ...rest } = outcome;
    if (rest.status === "queued") {
      return { ...rest, threadId, clientMessageId, ...(submissionId ? { submissionId } : {}), ...base,
        next: options.allowReplyRead
          ? "Call codex_wait_reply with this threadId and clientMessageId to wait for stored final text."
          : "Stored final text can be read only by a host started with --allow-reply-read (codex_wait_reply)." };
    }
    // Nothing was written for not_resumed and not_sent; unknown means a write may have happened.
    return { ...rest, threadId, ...(rest.status === "unknown" ? { clientMessageId } : {}), ...base,
      ...(error ? { error: { code: error.code } } : {}) };
  } catch (error) { return refuse(error instanceof LocalMessagingError ? error.code : "handoff_unavailable", threadId); }
  finally { rpc?.close(); budget.dispose(); }
}
