import type { PnpmGlobalOwner, PnpmGlobalUpdateResult } from "./pnpm-global-install.mjs";

type ManagedInstaller = { manager: "bun" } | { manager: "pnpm"; owner: PnpmGlobalOwner };

export declare function openManagedActivation(options: {
  home: string;
  packageDir: string;
  currentVersion: string;
  targetVersion: string;
} & ManagedInstaller): {
  beforeSpawn(): void;
  finishBun(status: number | null): string | undefined;
  finishPnpm(update: PnpmGlobalUpdateResult): string | undefined;
  release(): void;
};

export declare function settleManagedActivation(options: {
  home: string;
  packageDir: string;
  currentVersion: string;
  warn?: (line: string) => void;
} & ManagedInstaller): void;
