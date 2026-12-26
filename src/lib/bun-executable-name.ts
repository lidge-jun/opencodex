/**
 * True for the file names a Bun binary runs under, given a lower-case basename.
 * Vite+ installs `bun` as a wrapper script around a binary named `bun.native`,
 * and that is the name its processes show.
 */
export function isBunExecutableBasename(base: string): boolean {
  return base === "bun" || base === "bun.exe" || base === "bun.native";
}
