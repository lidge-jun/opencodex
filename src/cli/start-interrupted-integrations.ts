import { loadConfig } from "../config";

/** Part of every start that serves this home. What cannot be settled is reported and never stops the start. */
export async function settleInterruptedIntegrations(): Promise<void> {
  try {
    const { recoverInterruptedIntegrations } = await import("../integrations/interrupted");
    for (const { client, reason, away } of await recoverInterruptedIntegrations({ config: loadConfig, bounded: true })) {
      if (!away) console.error(`⚠️  An interrupted change to the ${client} integration is not settled: ${reason}`);
    }
  } catch (error) {
    console.error(`⚠️  Interrupted integration changes were not checked: ${error instanceof Error ? error.message : String(error)}`);
  }
}
