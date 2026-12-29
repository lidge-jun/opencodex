import { test } from "bun:test";
import { checkInterruptedRefresh, checkPlainDowngrade } from "../helpers/update-plain-downgrade";

test.skipIf(process.platform === "win32").each(["pnpm"] as const)(
  "a plain %s update does not go below linked Children it cannot account for", checkPlainDowngrade, 240_000,
);

test.skipIf(process.platform === "win32").each(["pnpm"] as const)(
  "a plain %s update to an older version first finishes interrupted login refreshes", checkInterruptedRefresh, 240_000,
);
