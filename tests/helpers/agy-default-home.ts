import { afterAll, beforeAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedAgyDefaultStorage } from "../fixtures/agy-acp/default-storage";

/** Give suites exercising retained turns a verifiable generation without touching the user's home. */
export function useAgyDefaultHome(): void {
  const key = process.platform === "win32" ? "USERPROFILE" : "HOME";
  let home: string;
  let previous: string | undefined;
  let storage: string | undefined;
  beforeAll(() => {
    previous = process.env[key];
    storage = process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE;
    process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE = "1";
    home = mkdtempSync(join(tmpdir(), "ocx-agy-default-"));
    seedAgyDefaultStorage(home);
    process.env[key] = home;
  });
  afterAll(() => {
    if (storage === undefined) delete process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE;
    else process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE = storage;
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    if (home) rmSync(home, { recursive: true, force: true });
  });
}
