import { readFileSync } from "node:fs";
import { isMissingPathError } from "../../config/atomic-write";

/** A JSON file's value, or undefined when it does not exist. Any other failure throws. */
export function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}
