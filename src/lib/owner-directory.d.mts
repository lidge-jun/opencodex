export interface OwnerDirectoryIo {
  platform?: NodeJS.Platform;
  rename?: (from: string, to: string) => void;
  sleep?: (ms: number) => void;
}
export declare function publishOwnerDirectory(path: string, ownerName: string, content: string, now?: number, io?: OwnerDirectoryIo): boolean;
