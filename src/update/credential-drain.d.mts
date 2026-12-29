export function credentialDrainNeeded(home: string): boolean;
/** Null when the older version may start, otherwise the reason why it may not. */
export function drainForDowngrade(options: {
  home: string;
  /** Asked only when there is something to do. */
  bun: () => string | undefined;
  codexHome?: string;
  env?: Record<string, string | undefined>;
  say?: (line: string) => void;
  run?: (bin: string, args: string[], options: object) => { status: number | null; stdout?: unknown; error?: unknown; signal?: unknown };
}): string | null;
