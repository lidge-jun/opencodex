/** Look at the files of the home in a worker, so that neither a large file nor a slow disk holds up the server. */
import { spawnWorker } from "../../lib/worker-embed";
import { stateManifestAtStartup } from "../../state/manifest";
import type { HomeInspection, HomeInspectionRequest } from "./state-inspection-worker";

/** The controller waits 12 seconds for the whole self-check, whose request runs at the same time. */
const INSPECTION_DEADLINE_MS = 8_000;

export interface HomeInspectionDeps { createWorker?: () => Worker; deadlineMs?: number }

let running: Promise<HomeInspection | undefined> | undefined;
/** The last worker, until its thread has ended. One that hangs in a read cannot be stopped from here. */
let ending: Promise<void> | undefined;

const createInspectionWorker = () => spawnWorker(new URL("./state-inspection-worker.ts", import.meta.url).href, "state-inspection-worker");

async function look({ createWorker = createInspectionWorker, deadlineMs = INSPECTION_DEADLINE_MS }: HomeInspectionDeps): Promise<HomeInspection | undefined> {
  let expire!: () => void;
  const expired = new Promise<undefined>(resolve => { expire = () => resolve(undefined); });
  const timer = setTimeout(expire, deadlineMs);
  try {
    // At most one thread, however often somebody asks while a disk does not answer.
    if (ending && await Promise.race([ending.then(() => true), expired]) === undefined) return undefined;
    const worker = createWorker();
    const ended = new Promise<void>(resolve => { worker.addEventListener("close", () => resolve(), { once: true }); }).then(() => { if (ending === ended) ending = undefined; });
    ending = ended;
    try {
      return await Promise.race([expired, new Promise<HomeInspection | undefined>(resolve => {
        worker.onmessage = event => resolve(event.data as HomeInspection);
        worker.onerror = event => { event.preventDefault(); resolve(undefined); };
        void ended.then(() => resolve(undefined));
        worker.postMessage({ env: { ...process.env }, atStartup: stateManifestAtStartup() } satisfies HomeInspectionRequest);
      })]);
    } finally { worker.terminate(); }
  } catch { return undefined; } finally { clearTimeout(timer); }
}

/** One look at a time, whose result everybody gets who asks while it runs. Undefined when there was no answer in time. */
export function inspectHome(deps: HomeInspectionDeps = {}): Promise<HomeInspection | undefined> {
  return running ??= look(deps).finally(() => { running = undefined; });
}

/** Until the thread of the last look has ended. */
export function homeInspectionEnded(): Promise<void> { return ending ?? Promise.resolve(); }
