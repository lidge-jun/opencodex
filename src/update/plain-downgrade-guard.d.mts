export const HOME_DOWNGRADE_PROBE_ARG: "__update-home-downgrade";
export function mayLowerVersion(current: string, target: string | null | undefined): boolean;
export function probeHomeDowngrade(
  run: (bin: string, args: string[], options: object) => { status: number | null; stdout?: unknown; error?: unknown; signal?: unknown },
  bun: string | undefined,
  entry: string,
  current: string,
  target: string | null | undefined,
  env: Record<string, string | undefined>,
): { blocked: boolean; notice: string | null };
