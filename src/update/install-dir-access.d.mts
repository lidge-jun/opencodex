export type InstallDirWriteProbeResult =
  | { readonly ok: true; readonly dir: string }
  | {
    readonly ok: false;
    readonly dir: string;
    readonly code: string;
    readonly systemDir: boolean;
    readonly message: string;
  };

export interface InstallDirWriteProbeOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly join?: (dir: string, name: string) => string;
  readonly nonce?: () => string;
}

export declare function isWindowsSystemInstallDir(dir: string, env?: NodeJS.ProcessEnv): boolean;
export declare function installDirWriteRemediation(input: {
  code?: string;
  systemDir: boolean;
  platform?: NodeJS.Platform;
}): string;
export declare function probeInstallDirectoryWritable(
  dir: string,
  options?: InstallDirWriteProbeOptions,
  open?: (path: string, flags: number, mode?: number) => number,
  close?: (fd: number) => void,
  remove?: (path: string) => void,
): InstallDirWriteProbeResult;
