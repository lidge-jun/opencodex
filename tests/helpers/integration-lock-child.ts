/**
 * One writer process for the integration writer-lock tests.
 *
 * It reports "ready", waits for the parent's go file, and then runs its critical sections. Every section creates
 * one shared marker with `wx` and removes it again before leaving: a second process inside at the same time finds
 * the marker and records the overlap.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
// macOS and Windows creation identities come from native readers; register them as the CLI does.
import "../../src/lib/process-holder-native";
import type { IntegrationClientId } from "../../src/integrations/registry";
import { createIntegrationStateStore } from "../../src/integrations/store";
import { applyIntegrationCoordinated, disableIntegrationCoordinated } from "../../src/integrations/writer";
import { IntegrationWriterLockBusyError, withIntegrationWriterLock } from "../../src/integrations/writer-lock";
import type { OcxConfig } from "../../src/types";

export type IntegrationLockChildInput =
  | { mode: "toggle"; root: string; name: string; clientId: IntegrationClientId; home: string; storeRoot: string; iterations: number }
  | { mode: "takeover"; root: string; name: string; rounds: number }
  | { mode: "crash"; root: string; name: string; configPath: string };

export interface IntegrationLockChildReport {
  overlaps: number;
  entered: number;
  changed: number;
  refusals: string[];
}

const input = JSON.parse(process.argv[2]!) as IntegrationLockChildInput;
const report: IntegrationLockChildReport = { overlaps: 0, entered: 0, changed: 0, refusals: [] };

async function waitFor(path: string): Promise<void> {
  while (!existsSync(path)) await Bun.sleep(1);
}

async function occupy(marker: string): Promise<void> {
  report.entered += 1;
  try {
    writeFileSync(marker, input.name, { flag: "wx" });
  } catch {
    report.overlaps += 1;
    return;
  }
  await Bun.sleep(4);
  rmSync(marker, { force: true });
}

/** Contention past the lock's own deadline is a legal answer; a caller tries again. */
async function untilAdmitted<T>(operation: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof IntegrationWriterLockBusyError)) throw error;
    }
  }
}

async function toggle(options: Extract<IntegrationLockChildInput, { mode: "toggle" }>): Promise<void> {
  const marker = join(options.root, "inside");
  const write = {
    clientId: options.clientId,
    models: [{ namespaced: "openai/gpt-5.5", provider: "openai", id: "gpt-5.5", contextWindow: 400_000 }],
    config: {
      port: 10100, hostname: "127.0.0.1", defaultProvider: "mock",
      providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1" } },
    } as OcxConfig,
    port: 10100, env: {}, home: options.home, store: createIntegrationStateStore(options.storeRoot),
  };
  const inside = { revalidate: async () => { await occupy(marker); return null; } };
  await waitFor(join(options.root, "go"));
  for (let index = 0; index < options.iterations; index += 1) {
    for (const operation of [applyIntegrationCoordinated, disableIntegrationCoordinated]) {
      const outcome = await untilAdmitted(() => operation(write, inside));
      if (!outcome.ok) report.refusals.push(`${outcome.reason}: ${outcome.message}`);
      else if (outcome.changed) report.changed += 1;
    }
  }
}

async function takeover(options: Extract<IntegrationLockChildInput, { mode: "takeover" }>): Promise<void> {
  for (let round = 0; round < options.rounds; round += 1) {
    await waitFor(join(options.root, `go-${round}`));
    const configPath = join(options.root, `config-${round}.json`);
    await untilAdmitted(() => withIntegrationWriterLock(configPath, "integration:opencode",
      () => occupy(`${configPath}.inside`)));
    writeFileSync(join(options.root, `done-${round}-${options.name}`), "");
  }
}

writeFileSync(join(input.root, `ready-${input.name}`), "");
if (input.mode === "toggle") await toggle(input);
else if (input.mode === "takeover") await takeover(input);
else {
  // Die while holding the lock, as a killed proxy does: no release runs.
  await withIntegrationWriterLock(input.configPath, "integration:opencode", async () => {
    writeFileSync(join(dirname(input.configPath), "held"), "");
    process.kill(process.pid, "SIGKILL");
    await Bun.sleep(60_000);
  });
}
console.log(JSON.stringify(report));
