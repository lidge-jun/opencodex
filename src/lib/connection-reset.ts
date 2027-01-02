export function isConnectionResetError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  // Aborts and timeouts are caller decisions / honest failures — never retryable.
  if (err.name === "AbortError" || err.name === "TimeoutError") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ECONNRESET" || code === "EPIPE") return true;
  const msg = err.message.toLowerCase();
  // Bun reports a retired pooled socket as "The connection was closed."
  // Callers still decide whether that reset may be replayed.
  return msg.includes("socket connection was closed unexpectedly")
    || msg.includes("connection reset by peer")
    || msg.includes("the connection was closed.");
}
