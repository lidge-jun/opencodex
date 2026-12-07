export interface ToolPathTrust {
  uid?: number;
  lstat?: (path: string) => { uid: number; mode: number; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean };
  readlink?: (path: string) => string;
}
export declare function trustedCanonicalPath(path: string, deps: ToolPathTrust & { kind: "directory" | "file" }): string | null;
export declare function ownPackageManagerDirs(input: {
  packageRoot: string;
  execPath?: string;
  platform?: NodeJS.Platform;
  trust?: ToolPathTrust;
}): string[];
export declare function appendOwnPackageManagerPath(currentPath: string | undefined, dirs: readonly string[]): string | undefined;
