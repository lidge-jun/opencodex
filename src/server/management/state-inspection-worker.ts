/** Runs state-inspection.ts for state-inspection-job.ts, one look per worker. */
import type { StateManifestRead } from "../../state/manifest";
import { reserveNoReaderDescriptors } from "../../state/sqlite-version-probe";
import { configOnDisk, homeFolder, stateStoreReadability, type ConfigOnDisk, type HomeFolder, type StateStoreReadability } from "./state-inspection";

export interface HomeInspectionRequest { env: Record<string, string | undefined>; atStartup: StateManifestRead["kind"] | null }
export interface HomeInspection { stores: StateStoreReadability; config: ConfigOnDisk; folder: HomeFolder }

reserveNoReaderDescriptors();

self.onmessage = (event: MessageEvent<HomeInspectionRequest>) => {
  // A worker has the environment the process was started with. The server can have set its homes since.
  for (const name of Object.keys(process.env)) if (!(name in event.data.env)) delete process.env[name];
  Object.assign(process.env, event.data.env);
  postMessage({ stores: stateStoreReadability(undefined, undefined, event.data.atStartup), config: configOnDisk(), folder: homeFolder() } satisfies HomeInspection);
};
