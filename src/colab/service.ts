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
    registerAsyncOptionalShutdownHook("colab-runtimes", async deadlineMs => { await service?.runtimes.shutdown(deadlineMs); });
  }
  return service;
}

export function setColabServiceForTests(replacement: ColabService | undefined): void {
  service = replacement;
}

export async function cleanUpColabRuntimes(): Promise<void> {
  await colabService().runtimes.lookAfterSignInOrStartup();
}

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
