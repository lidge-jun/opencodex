/**
 * One integration change that kills its own process at a chosen step.
 *
 * SIGKILL runs no handler and no cleanup, so what is left on disk is what a crash leaves. Every step before the chosen
 * one is the production code. Without a step the change completes.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// macOS and Windows creation identities come from native readers; register them as the CLI does.
import "../../src/lib/process-holder-native";
import { atomicWriteFileNoFollow } from "../../src/config/atomic-write";
import type { IntegrationIO } from "../../src/integrations/config-io";
import type { IntegrationClientId } from "../../src/integrations/registry";
import { createIntegrationStateStore, type IntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegrationCoordinated, disableIntegrationCoordinated, overwriteIntegrationCoordinated,
  refreshIntegrationCoordinated, restoreIntegrationCoordinated,
} from "../../src/integrations/writer";
import type { OcxConfig } from "../../src/types";

/** In the order a change passes them. */
export const CRASH_STEPS = [
  "before-pending", "pending-written", "half-temp-file", "temp-file-written",
  "client-file-replaced", "ownership-written", "half-row", "row-written",
] as const;
export type CrashStep = typeof CRASH_STEPS[number];
/** From here on the client file holds the change. */
export const FIRST_LANDED_STEP = CRASH_STEPS.indexOf("client-file-replaced");

export type CrashOperation = "apply" | "refresh" | "overwrite" | "disable" | "restore";

export interface IntegrationCrashChildInput {
  clientId: IntegrationClientId;
  operation: CrashOperation;
  home: string;
  storeRoot: string;
  step?: CrashStep;
  /** For "restore". */
  opId?: string;
  /** For "restore" over a file that changed since. */
  confirmDrift?: boolean;
  /** What the client resolves its paths and settings from. Nothing of this machine by default. */
  env?: Record<string, string>;
  /** For a client with two files: which of the files it writes the step is about. The first one when omitted. */
  file?: number;
  /** This step fails instead, so the writes after it are the ones that put the files back. */
  failing?: "ownership-written" | "row-written";
  /** Behave like a version that knows nothing of pending files. */
  older?: boolean;
}

export const CRASH_MODEL = { namespaced: "openai/gpt-5.5", provider: "openai", id: "gpt-5.5", contextWindow: 400_000 };
export const CRASH_CONFIG = {
  port: 10100, hostname: "127.0.0.1", defaultProvider: "mock",
  providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1" } },
} as OcxConfig;

function die(): never {
  process.kill(process.pid, "SIGKILL");
  // Windows terminates asynchronously; nothing else may run meanwhile.
  for (;;) Bun.sleepSync(1_000);
}

/** A store as a version without pending files uses it. */
export function olderVersion(store: IntegrationStateStore): IntegrationStateStore {
  return { ...store, listPendingOperations: () => [], beginPendingOperation: () => {}, endPendingOperation: () => {} };
}

function crashing(
  store: IntegrationStateStore, step: CrashStep, file = 1, failing?: IntegrationCrashChildInput["failing"],
): { store: IntegrationStateStore; io: IntegrationIO } {
  const io = store.io();
  let written = 0;
  const after = <Args extends unknown[]>(run: (...args: Args) => void, at: CrashStep) =>
    (...args: Args): void => {
      if (failing === at) throw new Error("no space");
      run(...args);
      if (step === at) die();
    };
  return {
    store: {
      ...store,
      beginPendingOperation: transaction => {
        if (step === "before-pending") die();
        store.beginPendingOperation(transaction);
        if (step === "pending-written") die();
      },
    },
    io: {
      ...io,
      writeText: (path, text, expected) => {
        written += 1;
        if (written !== file) return io.writeText(path, text, expected);
        if (step === "half-temp-file") {
          writeFileSync(`${path}.ocx.${process.pid}.1.tmp`, text.slice(0, Math.ceil(text.length / 2)), { mode: 0o600 });
          die();
        }
        if (step === "temp-file-written") {
          atomicWriteFileNoFollow(path, text, undefined, { syncBeforeRename: true, afterTempWrite: die });
        }
        io.writeText(path, text, expected);
        if (step === "client-file-replaced") die();
      },
      removeFile: (path, expected) => {
        written += 1;
        io.removeFile(path, expected);
        if (written === file && step === "client-file-replaced") die();
      },
      putRecord: after(io.putRecord, "ownership-written"),
      dropRecord: after(io.dropRecord, "ownership-written"),
      appendJournal: entry => {
        if (failing === "row-written") throw new Error("no space");
        if (step === "half-row") {
          const row = JSON.stringify(entry);
          appendFileSync(join(store.root, "journal.jsonl"), row.slice(0, Math.ceil(row.length / 2)), { mode: 0o600 });
          die();
        }
        io.appendJournal(entry);
        if (step === "row-written") die();
      },
    },
  };
}

if (import.meta.main) {
  const input = JSON.parse(process.argv[2]!) as IntegrationCrashChildInput;
  const current = createIntegrationStateStore(input.storeRoot);
  const store = input.older ? olderVersion(current) : current;
  const write = {
    clientId: input.clientId, models: [CRASH_MODEL], config: CRASH_CONFIG, port: CRASH_CONFIG.port!, env: input.env ?? {}, home: input.home,
    ...(input.step === undefined ? { store } : crashing(store, input.step, input.file, input.failing)),
  };
  const outcome = await {
    apply: () => applyIntegrationCoordinated(write),
    refresh: () => refreshIntegrationCoordinated(write),
    overwrite: () => overwriteIntegrationCoordinated(write),
    disable: () => disableIntegrationCoordinated(write),
    restore: () => restoreIntegrationCoordinated({ ...write, opId: input.opId!, ...(input.confirmDrift ? { confirmDrift: true } : {}) }),
  }[input.operation]();
  console.log(JSON.stringify(outcome));
}
