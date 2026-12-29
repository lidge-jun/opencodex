import { test } from "bun:test";
import { runNpmOrchestration } from "../helpers/update-npm-orchestration";

// A single hosted process timed out after 120 s even when it ran only the entry file.
test.skipIf(process.platform === "win32").each(["parent apply", "parent uncertainty"] as const)(
  "npm orchestration: %s", runNpmOrchestration, 240000,
);
