export interface RefusalState { count: number; lastAt: number }
export declare const SERVICE_REFUSAL_BACKOFF: { readonly firstMs: 5000; readonly maxMs: 900000; readonly resetAfterMs: 3600000 };
export declare function serviceRefusalStateFile(home: string): string;
export declare function serviceRefusalDelayMs(previous: RefusalState | null, now: number): { delayMs: number; next: RefusalState };
export declare function waitBeforeRefusedServiceExit(io: {
  path: string;
  write?: (path: string, text: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}): Promise<number>;
