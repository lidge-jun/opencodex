import { readFileSync } from "node:fs";
import { MODEL_FEED_BASELINE_KEY_IDS, MODEL_FEED_MIN_REVISION } from "../src/model-feed/baseline";
import { MODEL_FEED_TRUSTED_KEYS, verifyModelFeedEnvelope } from "../src/model-feed/envelope";

export function checkModelFeedBaseline(trustedIds: readonly string[], recordedIds: readonly string[], minimum: number, publishedRevision: number | null): { ok: boolean; message: string } {
  if (JSON.stringify([...trustedIds].sort()) !== JSON.stringify([...recordedIds].sort())) return { ok: false, message: "Update MODEL_FEED_BASELINE_KEY_IDS for the trusted keys" };
  if (trustedIds.length === 0) return { ok: true, message: "No trusted model feed keys; baseline check skipped" };
  if (publishedRevision === null) return { ok: false, message: "A verified published feed is required" };
  if (minimum < publishedRevision) return { ok: false, message: `Set MODEL_FEED_MIN_REVISION to at least ${publishedRevision}` };
  return { ok: true, message: "Model feed baseline is current" };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const index = args.indexOf("--published");
  if (!args.includes("--check") || args.some((arg, i) => arg !== "--check" && arg !== "--published" && i !== index + 1) || (index !== -1 && !args[index + 1])) {
    console.error("Usage: bun scripts/model-feed-baseline.ts --check [--published <file>]");
    process.exitCode = 1;
  } else {
    let revision: number | null = null;
    let invalid = false;
    if (index !== -1 && MODEL_FEED_TRUSTED_KEYS.length > 0) {
      try {
        const result = verifyModelFeedEnvelope(readFileSync(args[index + 1]!), MODEL_FEED_TRUSTED_KEYS);
        if (result.ok) revision = result.feed.revision;
        else invalid = true;
      } catch { invalid = true; }
    }
    const result = invalid ? { ok: false, message: "Published model feed could not be verified" } : checkModelFeedBaseline(MODEL_FEED_TRUSTED_KEYS.map(key => key.keyId), MODEL_FEED_BASELINE_KEY_IDS, MODEL_FEED_MIN_REVISION, revision);
    (result.ok ? console.log : console.error)(result.message);
    if (!result.ok) process.exitCode = 1;
  }
}
