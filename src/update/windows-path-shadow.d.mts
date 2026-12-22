export interface WindowsPathOcxCandidate {
  readonly path: string;
  readonly realpath: string;
  readonly dir: string;
  readonly extension: string;
  readonly kind: "native-exe" | "script-shim";
}

export interface WindowsPathShadowResult {
  readonly shadowed: boolean;
  readonly first: WindowsPathOcxCandidate | null;
  readonly others: readonly WindowsPathOcxCandidate[];
  readonly currentIsShadowed: boolean;
  readonly warning: string | null;
}

export interface WindowsPathShadowOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly currentPath?: string;
  readonly exists?: (path: string) => boolean;
  readonly realpath?: (path: string) => string;
}

export declare function detectWindowsPathShadowing(
  options?: WindowsPathShadowOptions,
): WindowsPathShadowResult;
