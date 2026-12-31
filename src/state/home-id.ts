import { readFileSync } from "node:fs";
import { join } from "node:path";

export const STATE_MANIFEST_FILENAME = "state-manifest.json";
const HOME_ID = /^[A-Za-z0-9_-]{8,128}$/;

export function isHomeId(value: unknown): value is string {
  return typeof value === "string" && HOME_ID.test(value);
}

export function readManifestHomeId(home: string): string | null {
  try {
    const value = JSON.parse(readFileSync(join(home, STATE_MANIFEST_FILENAME), "utf8")) as { homeId?: unknown } | null;
    return isHomeId(value?.homeId) ? value.homeId : null;
  } catch {
    return null;
  }
}
