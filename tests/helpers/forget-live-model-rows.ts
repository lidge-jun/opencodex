import { rmSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../../src/config/paths";

/** `clearModelCache` keeps the saved lists, as a restart does. A case about a first start drops them too. */
export function forgetLiveModelRows(): void {
  rmSync(join(getConfigDir(), "live-model-rows.json"), { force: true });
}
