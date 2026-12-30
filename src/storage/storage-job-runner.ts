import { spawnWorker } from "../lib/worker-embed";
import {
  StorageWorkerAdmissionBusyError,
  terminateStorageWorker,
  tryReserveStorageWorker,
  withStorageWorkerSpawnGate,
} from "./worker-lifecycle";

const STORAGE_WORKER_TIMEOUT_MS = 10 * 60 * 1000;

type StorageWorkerMessage = Record<string, unknown>;

type StorageWorkerRunOptions<T> = {
  workerUrl: string;
  workerName: string;
  timeoutError: string;
  message: (requestId: string) => StorageWorkerMessage;
  onStart?: (worker: Worker, cancel: () => void) => void;
  onFinish?: (worker: Worker) => void;
};

export function runStorageWorker<T>(opts: StorageWorkerRunOptions<T>): Promise<T> {
  const reservation = tryReserveStorageWorker();
  if (!reservation) return Promise.reject(new StorageWorkerAdmissionBusyError());
  return withStorageWorkerSpawnGate(() => new Promise<T>((resolve, reject) => {
    const requestId = crypto.randomUUID();
    let settled = false;
    let worker: Worker;
    try {
      worker = spawnWorker(new URL(opts.workerUrl, import.meta.url).href, opts.workerName);
      reservation.bind(worker);
    } catch (error) {
      reservation.release();
      reject(error);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.onFinish?.(worker);
      void terminateStorageWorker(worker).then(fn, fn);
    };
    timer = setTimeout(() => finish(() => reject(new Error(opts.timeoutError))), STORAGE_WORKER_TIMEOUT_MS);
    const cancel = () => finish(() => reject(new Error("aborted")));
    opts.onStart?.(worker, cancel);
    worker.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (!data || typeof data !== "object") return;
      const msg = data as StorageWorkerMessage;
      if (msg.requestId !== requestId) return;
      if (msg.type === "done" && msg.result && typeof msg.result === "object") {
        finish(() => resolve(msg.result as T));
        return;
      }
      if (msg.type === "error") {
        const message = typeof msg.message === "string" ? msg.message : "worker_failed";
        finish(() => reject(new Error(message)));
      }
    };
    worker.onerror = (err: ErrorEvent) => {
      finish(() => reject(err.error instanceof Error ? err.error : new Error(err.message || "worker_failed")));
    };
    worker.postMessage({ type: "run", requestId, ...opts.message(requestId) });
  })).catch(error => {
    reservation.release();
    throw error;
  });
}
