/**
 * The runtimes, jobs and file transfers of this process, and when they start and end with it.
 * Loaded by the Colab routes, a sign-out, and a server start that finds a ledger.
 */
import { registerAsyncOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import type { OAuthCredentials } from "../oauth/types";
import { getCredential } from "../oauth/store";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import { systemClock, type ColabClock } from "./clock";
import { ColabFiles } from "./files";
import { ColabJobs } from "./jobs";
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
  return { clock, runtimes, jobs: new ColabJobs(runtimes, clock), files: new ColabFiles(runtimes, clock) };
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

/** Called at the start of a server whose home has a ledger: delete what an earlier process left behind. */
export async function cleanUpColabRuntimes(): Promise<void> {
  const { runtimes } = colabService();
  if (await runtimes.lookOnce()) runtimes.look();
}

const identity = (credential: OAuthCredentials): string => credential.accountId ?? credential.email ?? credential.refresh;

/**
 * Give the runtimes back while the stored credential still works, then run `commit`, which removes
 * it or stores `replacement`. Signing in to the same account again keeps the runtimes.
 */
export async function endColabSignIn<T>(commit: () => Promise<T>, replacement?: OAuthCredentials): Promise<{ value: T; warning?: string }> {
  const current = getCredential(GOOGLE_COLAB_PROVIDER_ID);
  const ends = current && !(replacement && identity(current) === identity(replacement));
  const { value, left } = ends ? await colabService().runtimes.endAccount(commit) : { value: await commit(), left: [] };
  // An earlier sign-in of this account may have left runtimes that only it can stop.
  if (replacement) await cleanUpColabRuntimes();
  return left.length === 0 ? { value } : {
    value,
    warning: `Google did not confirm that ${left.join(", ")} stopped. ${left.length === 1 ? "It may go on using" : "They may go on using"} the Colab plan of the earlier account. Check it at https://colab.research.google.com under Manage sessions, or sign in to that account again and OpenCodex tries once more.`,
  };
}
