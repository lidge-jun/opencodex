import { readDarwinProcessStart } from "../server/recorded-pid-identity";
import { windowsOwnedProcessNative } from "../service/windows-process-native";
import { registerNativeIdentityReaders } from "./process-holder.mjs";

registerNativeIdentityReaders({ readDarwinStart: readDarwinProcessStart, windowsNative: windowsOwnedProcessNative });
