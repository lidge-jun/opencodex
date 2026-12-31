import { collectReservedProviderNames } from "../providers/login-only";
import type { OcxConfig } from "../types";

interface LaunchNotice {
  detail: string;
  action: string;
}

export function printProviderReadiness(
  providers: OcxConfig["providers"],
  codexEnvKeyReadiness: LaunchNotice | null | undefined,
  codexDesktopEnvKeyNotice: LaunchNotice | null | undefined,
): void {
  const reservedProviderNames = collectReservedProviderNames(providers);
  if (reservedProviderNames.length > 0) {
    console.log("\nProvider names");
    for (const line of reservedProviderNames) console.log(`  !!     ${line}`);
  }

  console.log("\nCodex env_key launch readiness");
  if (codexEnvKeyReadiness) {
    console.log(`  !!     ${codexEnvKeyReadiness.detail}`);
    console.log(`         Action: ${codexEnvKeyReadiness.action}`);
  } else {
    console.log("  ok     no broken OpenCodex env_key launch path detected");
  }
  if (codexDesktopEnvKeyNotice) {
    console.log(`  note   ${codexDesktopEnvKeyNotice.detail}`);
    console.log(`         Action: ${codexDesktopEnvKeyNotice.action}`);
  }
}
