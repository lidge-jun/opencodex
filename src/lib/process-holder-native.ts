/**
 * Registers the Bun-only native creation-identity readers with src/lib/process-holder.mjs. That module stays
 * plain ESM for Node and loads these lazily by relative source path, which a packaged executable cannot
 * resolve; importing this from the CLI composition root (src/cli/index.ts) puts them in every bundle.
 */
import { readDarwinProcessStart } from "../server/recorded-pid-identity";
import { windowsOwnedProcessNative } from "../service/windows-process-native";
import { registerNativeIdentityReaders } from "./process-holder.mjs";

registerNativeIdentityReaders({ readDarwinStart: readDarwinProcessStart, windowsNative: windowsOwnedProcessNative });
