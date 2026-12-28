import { join } from "node:path";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { CORE_WASM_ABI, CORE_WASM_ID } from "../lib/native-set";
import { runningPackageRoot } from "../lib/package-tree-integrity";
import { packageVersion } from "../lib/package-version";
import { isStandaloneBinary } from "../lib/standalone";
import { PROTOCOL_CONTRACT_VERSION } from "../protocols/contract";
import { EXPECTED_BUILD, MANAGEMENT_READ, SYSTEM_RESTART, type RuntimeCapabilities } from "../protocols/runtime-capabilities";
import { STATE_STORE_FORMATS } from "../state/formats";
import { STATE_MANIFEST_SCHEMA } from "../state/manifest";
import { parseUpdateContract, UPDATE_CONTRACT_FILENAME } from "../update/state-compatibility.mjs";

export function readRuntimeBuildSha(root: string, version: string): string | null {
  try {
    const bytes = readBoundedRegularFileSync(join(root, UPDATE_CONTRACT_FILENAME), 1024 * 1024);
    const parsed = parseUpdateContract(bytes.toString("utf8"), version);
    return parsed.ok && parsed.contract.engines.includes("ts") ? parsed.contract.buildSha : null;
  } catch { return null; } // An unpackaged source tree has no update contract.
}

// Capture the serving build once. An in-place update can replace the files beneath this process.
const version = packageVersion();
const buildSha = isStandaloneBinary() ? null : readRuntimeBuildSha(runningPackageRoot(), version);
export const runtimeHealth = { engine: "ts", stateSchema: STATE_MANIFEST_SCHEMA, buildSha } as const;

export const runtimeCapabilities: RuntimeCapabilities = {
  schema: 1, component: "proxy", version, buildSha, engine: runtimeHealth.engine,
  protocol: PROTOCOL_CONTRACT_VERSION,
  stateRead: Object.fromEntries(STATE_STORE_FORMATS.map(({ id, oldestReadable, format }) => [id, [oldestReadable, format]])),
  required: [MANAGEMENT_READ], optional: [SYSTEM_RESTART, EXPECTED_BUILD],
  abi: { [CORE_WASM_ID]: CORE_WASM_ABI },
};
