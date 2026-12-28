import type { PnpmGlobalOwner, PnpmGlobalUpdateResult } from "./pnpm-global-install.mjs";

export declare function openManagedActivation(options: {
  home: string;
  packageDir: string;
  currentVersion: string;
  targetVersion: string;
} & ({ manager: "bun" } | { manager: "pnpm"; owner: PnpmGlobalOwner })): {
  beforeSpawn(): void;
  finishBun(status: number | null): string | undefined;
  finishPnpm(update: PnpmGlobalUpdateResult): string | undefined;
  release(): void;
};
