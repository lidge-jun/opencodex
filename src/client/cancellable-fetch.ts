export function cancellableFetch(rawFetch: typeof fetch, signal: AbortSignal | undefined): typeof fetch {
  if (!signal) return rawFetch;
  return Object.assign(async (...[input, init = {}]: Parameters<typeof fetch>) => {
    signal.throwIfAborted();
    const signals = [signal, init.signal, input instanceof Request ? input.signal : undefined]
      .filter((candidate): candidate is AbortSignal => candidate != null);
    return rawFetch(input, { ...init, signal: AbortSignal.any(signals), redirect: "manual" });
  }, { preconnect: rawFetch.preconnect });
}
