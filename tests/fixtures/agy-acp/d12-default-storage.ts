/** Preloaded only in the isolated D12 launcher. Seed the default just like the
 * named CLI profiles, before the engine starts. The scenarios and checks stay unchanged.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProxyRun } from "../../../native/ocx-e2e/cases/pool/proxy";
import { seedAgyDefaultStorage } from "./default-storage";

const prepare = ProxyRun.prototype.prepare;
ProxyRun.prototype.prepare = function () {
  prepare.call(this);
  if (!this.scenario.mode) {
    seedAgyDefaultStorage(this.homes.home);
    // Bun loads this private working directory's settings when starting the proxy.
    writeFileSync(join(this.homes.root, ".env"), "OPENCODEX_AGY_DEFAULT_FILE_STORAGE=1\n", { mode: 0o600, flag: "wx" });
  }
};
