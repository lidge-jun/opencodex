import { join } from "node:path";
import { getConfigDir } from "../config/paths";

/**
 * Where the optional Google Colab feature records the runtimes it created. Kept outside `src/colab/`
 * and free of I/O, so the server can ask whether there is anything to clean up without loading it.
 */
export function colabLedgerPath(configDir = getConfigDir()): string {
  return join(configDir, "colab-runtimes.json");
}
