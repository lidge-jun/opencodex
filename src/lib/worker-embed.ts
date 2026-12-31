import { WORKER_BUNDLES } from "../generated/worker-bundles.gen";

export function spawnWorker(devUrl: string | (() => string), key: string): Worker {
  const src = WORKER_BUNDLES[key];
  if (src) {
    const blobUrl = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    let worker: Worker;
    try {
      worker = new Worker(blobUrl);
    } catch (error) {
      URL.revokeObjectURL(blobUrl);
      throw error;
    }
    // Long-lived servers schedule workers repeatedly; release the blob URL
    // once the thread exits instead of leaking one per run.
    worker.addEventListener("close", () => URL.revokeObjectURL(blobUrl));
    return worker;
  }
  // A nested worker may have a Blob base URL, which cannot resolve a relative path.
  return new Worker(typeof devUrl === "function" ? devUrl() : devUrl);
}
