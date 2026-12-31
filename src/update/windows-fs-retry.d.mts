export interface WindowsFsRetryOptions {
  platform?: NodeJS.Platform;
  sleep?: (ms: number) => void;
  retryDelaysMs?: readonly number[];
}

export declare function retryWindowsTransientFs<T>(step: (attempt: number) => T, options?: WindowsFsRetryOptions): T;
