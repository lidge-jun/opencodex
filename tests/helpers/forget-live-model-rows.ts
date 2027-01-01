import { rmSync } from "node:fs";
import { join } from "node:path";
import { assertNotRealHomeUnderTest } from "../../src/lib/test-home-guard";
import { getConfigDir } from "../../src/config/paths";

/** `clearModelCache` keeps the saved lists, as a restart does. A case about a first start drops them too. */
export function forgetLiveModelRows(): void {
  const dir = getConfigDir();
  assertNotRealHomeUnderTest(dir);
  rmSync(join(dir, "live-model-rows.json"), { force: true });
}
