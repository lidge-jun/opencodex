/**
 * The runtimes, jobs and file transfers of this process, and when they start and end with it.
 * Loaded by the Colab routes, a sign-out, and a server start that finds a ledger.
 */
import { registerAsyncOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { systemClock, type ColabClock } from "./clock";
import { ColabConnections } from "./connection";
import { ColabFiles } from "./files";
import { ColabJobs } from "./jobs";
import { ColabKernels } from "./kernel";
import { ColabRuntimes, type ColabRuntimesOptions } from "./runtimes";

export interface ColabService {
  readonly clock: ColabClock;
  readonly runtimes: ColabRuntimes;
  readonly jobs: ColabJobs;
  readonly files: ColabFiles;
}

export function createColabService(options: ColabRuntimesOptions): ColabService {
  const { clock } = options;
  const runtimes = new ColabRuntimes(options);
  const connections = new ColabConnections(runtimes, clock);
  return { clock, runtimes, jobs: new ColabJobs(runtimes, new ColabKernels(connections, clock), clock), files: new ColabFiles(runtimes, connections, clock) };
}

let service: ColabService | undefined;

export function colabService(): ColabService {
  if (!service) {
    service = createColabService({ clock: systemClock });
    // A stopping proxy gives its runtimes back. The ledger covers what it cannot finish in time.
    registerAsyncOptionalShutdownHook("colab-runtimes", async deadlineMs => { await service?.runtimes.shutdown(deadlineMs); });
  }
  return service;
}

/** Tests bring their own clock. Undefined goes back to a fresh service. */
export function setColabServiceForTests(replacement: ColabService | undefined): void {
  service = replacement;
}

/**
 * Delete what an earlier process or an earlier sign-in of a saved account left behind. Called after
 * a sign-in and at the start of a server whose home has a ledger.
 */
export async function cleanUpColabRuntimes(): Promise<void> {
  const { runtimes } = colabService();
  if (await runtimes.lookOnce()) runtimes.look();
}

/** Give the runtimes of an account back while its credential still works, then run `commit`, which removes it. */
export async function endColabSignIn<T>(account: string, commit: () => Promise<T>): Promise<{ value: T; warning?: string; cleanupIncomplete?: true }> {
  const { value, left, complete } = await colabService().runtimes.endAccount(account, commit);
  if (left.length === 0 && complete) return { value };
  return {
    value,
    cleanupIncomplete: true,
    warning: [
      ...(left.length > 0 ? [`Google did not confirm that ${left.join(", ")} stopped. ${left.length === 1 ? "It may go on using" : "They may go on using"} the Colab plan of that account.`] : []),
      ...(complete ? [] : ["OpenCodex could not read its list of Colab runtimes (colab-runtimes.json), so one that it does not know of may go on using the Colab plan of that account."]),
      `The account was removed. Do not repeat the removal. Check it at https://colab.research.google.com under Manage sessions${left.length > 0 ? ", or sign in to that account again and OpenCodex tries once more" : ""}.`,
    ].join(" "),
  };
}
