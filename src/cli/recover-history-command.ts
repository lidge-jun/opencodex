import { describeHistoryJobFailure, type runCodexHistoryJob } from "../codex/history-job";

export async function recoverCompaction(args: string[]) {
  const threadId = args[2];
  if (args.length !== 4 || !threadId || args[3] !== "--yes") {
    console.error("Usage: ocx recover-history --ocx-compaction <thread-id> --yes");
    console.error("This rewrites one rollout after saving a private byte-for-byte backup. Close that Codex thread before retrying.");
    process.exit(1);
  }
  console.error("WARNING: this converts OpenCodeX-owned ocx1 compaction state into a plain summary for native Codex replay.");
  try {
    const { recoverOcxCompactionHistory } = await import("../codex/ocx-compaction-history");
    const result = recoverOcxCompactionHistory({ threadId });
    if (result.replaced === 0) {
      console.log(`Thread ${threadId} has no repairable ocx1 compaction history; no files changed.`);
      return;
    }
    console.log(`Recovered ${result.replaced} ocx1 compaction item(s) in thread ${threadId}.`);
    console.log(`Backup: ${result.backupPath}`);
    return;
  } catch (error) {
    console.error(`Recovery failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

export function confirmLegacyRecovery(args: string[], confirmation: string) {
  if (args[1] !== "--legacy-openai") {
    console.error("Usage: ocx recover-history (--legacy-openai | --ocx-compaction <thread-id>) --yes");
    console.error("This force-relabels every user-message opencodex row to OpenAI, including legitimate dedicated-provider history. Back up first and use it only for pre-backup legacy recovery.");
    process.exit(1);
  }
  console.error("WARNING: this force-relabels every user-message opencodex row to OpenAI, normalizes exec to cli, and includes legitimate dedicated-provider history.");
  if (args.length !== 3 || args[2] !== "--yes") {
    console.error(confirmation);
    process.exit(1);
  }
}

export function reportRecovery(outcome: Awaited<ReturnType<typeof runCodexHistoryJob>>) {
  if (outcome.kind !== "converged") {
    console.error(`⚠️  Recovery SKIPPED: ${describeHistoryJobFailure(outcome, "recover-legacy")}`);
    process.exit(1);
  }
  console.log(`Recovered ${outcome.rows} legacy thread(s) to openai (${outcome.files} rollout file(s) updated).`);
}
