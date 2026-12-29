export function isBunExecutableBasename(base: string): boolean {
  return base === "bun" || base === "bun.exe" || base === "bun.native";
}
