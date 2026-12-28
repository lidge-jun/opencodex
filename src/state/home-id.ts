/**
 * The random identity of an OpenCodex home. The state manifest and the home lease both record it, and
 * whichever is written second takes it from the other, so a home has one id.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const STATE_MANIFEST_FILENAME = "state-manifest.json";
const HOME_ID = /^[A-Za-z0-9_-]{8,128}$/;

export function isHomeId(value: unknown): value is string {
  return typeof value === "string" && HOME_ID.test(value);
}

/** The id in the state manifest, or null when there is no manifest or it has no usable id. */
export function readManifestHomeId(home: string): string | null {
  try {
    const value = JSON.parse(readFileSync(join(home, STATE_MANIFEST_FILENAME), "utf8")) as { homeId?: unknown } | null;
    return isHomeId(value?.homeId) ? value.homeId : null;
  } catch {
    return null;
  }
}
