import type { InstallIdentity } from "./lkg.mjs";

export declare function registerLegacyBackup(options: { home: string; packageDir: string; serviceRegistered?: boolean; serving?: InstallIdentity }):
  | { promoted: true; record: { attempt: string } }
  | { promoted: false; reason: string };
