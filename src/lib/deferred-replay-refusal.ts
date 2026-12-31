export const deferredRefusals = new WeakMap<Response, { refused: boolean }>();

export function carryDeferredReplayRefusal(source: Response, wrapped: Response): Response {
  const verdict = deferredRefusals.get(source);
  if (verdict) deferredRefusals.set(wrapped, verdict);
  return wrapped;
}
