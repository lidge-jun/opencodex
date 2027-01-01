export declare const CODEX_INTERNAL_COMMANDS: readonly string[];
export declare const CODEX_GLOBAL_OPTIONS_WITH_VALUE: readonly string[];
export declare function codexFastPathReason(args: readonly string[]): "help" | "version" | "internal" | null;
export declare function isClaudeShimMaintenance(args: readonly string[]): boolean;
