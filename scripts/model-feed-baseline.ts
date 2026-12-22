import { readFileSync } from "node:fs";
import { MODEL_FEED_BASELINE_KEY_IDS, MODEL_FEED_MIN_REVISION } from "../src/model-feed/baseline";
import { MODEL_FEED_TRUSTED_KEYS, verifyModelFeedEnvelope } from "../src/model-feed/envelope";
import type { MinisignKey } from "../src/update/minisign.mjs";

export function checkModelFeedBaseline(trustedIds: readonly string[], recordedIds: readonly string[], minimum: number, publishedRevision: number | null): { ok: boolean; message: string } {
  if (JSON.stringify([...trustedIds].sort()) !== JSON.stringify([...recordedIds].sort())) return { ok: false, message: "Update MODEL_FEED_BASELINE_KEY_IDS for the trusted keys" };
  if (trustedIds.length === 0) return { ok: true, message: "No trusted model feed keys; baseline check skipped" };
  if (publishedRevision === null) return { ok: false, message: "A verified published feed is required" };
  if (minimum < publishedRevision) return { ok: false, message: `Set MODEL_FEED_MIN_REVISION to at least ${publishedRevision}` };
  return { ok: true, message: "Model feed baseline is current" };
}


export function checkPublishedModelFeedBaseline(bytes: Uint8Array, keys: readonly MinisignKey[], recordedIds: readonly string[], minimum: number): { ok: boolean; message: string } {
  const ids = keys.map(key => key.keyId);
  if (keys.length === 0) return checkModelFeedBaseline(ids, recordedIds, minimum, null);
  const verified = verifyModelFeedEnvelope(bytes, keys);
  if (!verified.ok) return { ok: false, message: "Published model feed could not be verified" };
  return checkModelFeedBaseline(ids, recordedIds, minimum, verified.feed.revision);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const index = args.indexOf("--published");
  if (args.filter(arg => arg === "--check").length !== 1 || args.filter(arg => arg === "--published").length > 1
    || args.length !== (index === -1 ? 1 : 3) || (index !== -1 && (!args[index + 1] || args[index + 1]!.startsWith("--")))) {
    console.error("Usage: bun scripts/model-feed-baseline.ts --check [--published <file>]");
    process.exitCode = 1;
  } else {
    let result: { ok: boolean; message: string };
    if (index !== -1 && MODEL_FEED_TRUSTED_KEYS.length > 0) {
      try {
        result = checkPublishedModelFeedBaseline(readFileSync(args[index + 1]!), MODEL_FEED_TRUSTED_KEYS, MODEL_FEED_BASELINE_KEY_IDS, MODEL_FEED_MIN_REVISION);
      } catch { result = { ok: false, message: "Published model feed could not be verified" }; }
    } else {
      result = checkModelFeedBaseline(MODEL_FEED_TRUSTED_KEYS.map(key => key.keyId), MODEL_FEED_BASELINE_KEY_IDS, MODEL_FEED_MIN_REVISION, null);
    }
    (result.ok ? console.log : console.error)(result.message);
    if (!result.ok) process.exitCode = 1;
  }
}
