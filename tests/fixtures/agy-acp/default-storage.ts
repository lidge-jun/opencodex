import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A synthetic file-backed default login, only in a freshly allocated fixture home. */
export function seedAgyDefaultStorage(home: string): void {
  const data = join(home, ".gemini", "antigravity-cli");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  writeFileSync(join(data, "antigravity-oauth-token"), "fixture", { flag: "wx", mode: 0o600 });
}
