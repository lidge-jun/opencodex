# CLI and dashboard parity

The dashboard has controls for settings that no dedicated `ocx` option sends, and some CLI metadata describes commands or HTTP calls that do not exist. This unit closes both gaps in ten slices. Slice 1 makes the metadata true and adds two tests that stop new gaps from appearing unnoticed. Slices 2 to 10 add the missing commands and can then run in parallel.

## Loop spec

| Field | Content |
|---|---|
| Archetype | Satisfy a written specification, one work-phase |
| Goal | Slice 1 lands alone, before the other slices branch |
| Non-goals | New command options, edits under `gui/`, handler behavior |
| Verifier | The commands in [010_registry_gate.md](010_registry_gate.md), then hosted CI on the pull request head |
| Stop condition | Pull request to `dev` is open, checks reported, no open P0 or P1 from the independent audit |
| Outcomes | DONE when ready to merge. The merge itself belongs to the coordinator |

## Order

| Slice | Content | Depends on |
|---|---|---|
| 1 | [010_registry_gate.md](010_registry_gate.md) | current `dev` |
| 2 to 10 | The gaps listed in [020_followups.md](020_followups.md) | Slice 1 |

Slice 1 comes first because every later slice adds rows to the capability files it splits and removes rows from the ledger it creates.
