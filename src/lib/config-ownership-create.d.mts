export interface ConfigOwnerRecord { version: 1; ownerId: string; root: string }
export interface ConfigManifestRecord extends ConfigOwnerRecord { paths: string[] }
export declare const CONFIG_OWNER_FILE: ".opencodex-owner.json";
export declare const CONFIG_UNINSTALL_MANIFEST: ".opencodex-uninstall.json";
export declare const INITIAL_OWNED_PATHS: readonly string[];
export declare function createOwnership(configDir: string): { owner: ConfigOwnerRecord; manifest: ConfigManifestRecord } | null;
export declare function claimEmptyHome(configDir: string): void;
