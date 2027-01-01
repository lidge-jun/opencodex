const TRANSIENT_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRY_DELAYS_MS = Object.freeze([20, 40, 80, 160, 320, 640]);
const sleeper = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(sleeper, 0, 0, ms);
}

export function retryWindowsTransientFs(step, options = {}) {
  const platform = options?.platform ?? process.platform;
  const sleep = options?.sleep ?? sleepSync;
  const delays = options?.retryDelaysMs ?? RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return step(attempt);
    } catch (error) {
      if (platform !== "win32" || !TRANSIENT_CODES.has(error?.code) || attempt >= delays.length) throw error;
      sleep(delays[attempt]);
    }
  }
}
