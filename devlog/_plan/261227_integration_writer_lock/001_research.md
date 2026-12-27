# Research: integration writer lock

## Reproduced on the unmodified code

- Two processes toggling one config: OpenCode, Hermes, OpenClaw and Kimi were inside the critical section together
  (2 to 9 overlaps in 20 entries); OpenCode also returned a false conflict. DSH, MCode, Command Code and Cline had none.
- A lock holding an unused PID: `IntegrationWriterLockBusyError` after 2005 ms, on every attempt.

## Other writers of `<config>.lock`

- DSH, `@deepseek-ai/dsh-atomic-write` 0.0.1-rc.1: `wx` create of `<pid>\n`, 20 to 200 ms backoff, two-second deadline,
  release by unconditional delete, no read of the contents. JSON contents are therefore compatible.
- Text search of the published Pi, Kimi Code, Cline, Command Code and OpenClaw packages found lock files for other paths,
  and none for the config file opencodex edits. Bundled code can hide a computed name, so an unknown lock format is
  treated as held until it is old.

## Options for the takeover step

| Option | Result |
| --- | --- |
| Delete after a second look | Two contenders can both pass the look, and the slower one deletes the new holder's lock. |
| Rename away, inspect, put back | A live lock can be moved for a moment, and a third process enters. |
| OS-released lock (SQLite, flock) | Safe among our processes, but DSH only sees the lock file, so both would be needed. |
| Exclusive claim file, same format and rule (chosen) | One remover at a time; a crashed remover is recovered by the same rule. |
