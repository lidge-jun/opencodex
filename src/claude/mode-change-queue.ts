/**
 * One change of how Claude Desktop or the Claude CLI connects at a time. Both write desktopMode and the first-party env in
 * Claude Code's settings.json, wait in between for other writers, and take back what they saved when a later step fails. That
 * must not be the choice of another request, or the env it relies on.
 */
let last: Promise<unknown> = Promise.resolve();

/** Do not call it from inside such a change: that would wait for itself. */
export function afterClaudeModeChange<T>(change: () => Promise<T>): Promise<T> {
  const next = last.then(change);
  last = next.catch(() => {}); // its own caller reports that
  return next;
}
