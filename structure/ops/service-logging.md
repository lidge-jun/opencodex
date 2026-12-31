# Managed service logging

`src/cli/index.ts` activates `src/service/logging.ts` before CLI preflight only
for `start` with `OCX_SERVICE` set. The console sinks prefix every physical line
with UTC ISO-8601 time, including multiline diagnostics. Foreground output and
other CLI commands retain their existing format, even with an inherited marker.
Existing redaction stays in the producers; this adds no request-body capture or
diagnostic fields. Windows service-wrapper messages retain their wrapper format.

## Pool selection diagnostics

For an empty initial selection, `pool_selection_empty` records the distinct first exclusion
reasons at `before_dispatch`. Slot IDs stay private to the resolver. A usage limit can precede
credential checks. Before reporting quota as the sole cause, the resolver verifies native
Main under its existing ownership rules and checks the held stored accounts against a single
read-only snapshot. A missing credential or a current reauthentication requirement prevents
a quota-only diagnosis. Replacing a credential retires only generation-specific evidence.

## Combo diagnostics

`src/combos/resolve.ts` and `src/server/responses/core-combo.ts` name combos by their
position in configuration and targets by position plus the validated provider-id label from
`src/lib/error-destination.ts`. Failure, cooldown-wait, reprobe and JEV debug lines omit raw
combo aliases, model ids and URLs. JEV effort decision lines retain failed gates and decision usage
if the pinned target becomes unavailable before dispatch. After a paid decision, selection follows the [request-start snapshot and live spend rule](../providers/jev-decision.md#session-pin). The parent log captures completed decision usage before the post-decision recheck. A decision blocked by current key scope carries no decision usage. If the recheck throws, Responses, Chat and Messages finalize their usage row through the terminal HTTP response. The same parent decision field then reflects the final selection and pin reason.
`src/combos/request.ts` effort diagnostics retain the
validated provider and closed effort/capability fields, with no model field. The `capabilityPolicy: "union"`
effort clamp in `src/combos/request-capability.ts` logs a debug line on bridge and native Chat children with the same validated provider
label and the requested and sent rungs only; the unservable-image and no-window-fits warnings in `core-combo.ts` name no
combo, target or model. Operational
selection and cooldown keys remain internal. tests/responses/chat-error-body-normalization.test.ts
covers failure, wait, last-resort, reprobe and effort diagnostic output.

The same child log decides whether a 429 cools the combo target or only the serving account.
`core-combo.ts` reads the serving account from it, using the pool provider label
(`<provider>-p<hex>`), or the `main` account label that only pool and main-pool contexts stamp
(the main account logs under the bare provider name). It spares the target when the pool already
holds that account's own cooldown. For the main account this applies only in effective pool mode
(`providerCodexAccountMode`, which defaults to pool), where selection skips a cooled main. Direct
mode serves the caller-owned main without a local cooldown check, so a direct-mode 429 still cools
the target. tests/server/server-combo-main-account-cooldown.test.ts covers both modes end to
end, including main's recovery without a stale target cooldown (#8880).

The combo's request outcome and its child's [sealed upstream refusal](../usage-client-attribution.md#credential-recovery-attempts)
can have different statuses. Child finalization preserves the refusal's physical attempt.

When ladder exhaustion returns a child response, `adoptComboFailureLog` in
`src/server/responses/core-combo-failure.ts` finalizes that child's active attempt before copying its
diagnostics to the combo's logical row. The request context retains its resolved provider in `comboFailureProvider` and its failed child's route selector in `comboFailureRoute` for pre-turn
compaction policy checks. Both fields stay internal and the route trace keeps the initial pick.
A synthetic exhaustion response can retain child diagnostics. For example, the quota-cooldown
snapshot exit can adopt the last failed child's diagnostics before returning a synthetic 503 with
quota cooldown advice. Only HTTP 402 and 429 qualify as retained quota responses. A replay
refusal or an unsent automatic Pool placement hold cannot claim that slot. On exhaustion,
a skipped Pool candidate keeps its zero-send attempt row without replacing the last sent
target's response or diagnostics. If no target sent and the backup lacks a configured key,
the Pool quota response retains its own diagnostics. Local input-size refusals still reach
the client as context errors. When policy or budget ends the ladder after a Pool skip,
an earlier provider 413 receives the same context conversion as at normal exhaustion.
An HTTP 504 from a
[local web-search deadline](../data-planes/error-detail.md) is ineligible by status and carries
no upstream condition in the combo warning. The [combo fallback policy](../fallback-policy.md)
defines when a committed hosted-search stream counts as a target success.
Each physical attempt remains in the row's attempt history.

## Retention

Startup and once-per-minute checks rotate above 20 MiB. The previous archive
moves to `service.log.2`; the newest 20 MiB of the active file are copied into
`service.log.1` with a fixed 64 KiB buffer. The active inode is then truncated in
place, preserving the service manager's existing append descriptors. Both
archives stay bounded even when a legacy active log is already very large.
Archive paths join the config cleanup manifest.
If an uninstall tombstone prevents registration, the logger instead truncates an oversized active
file in place after the same identity checks, without creating archives or registering paths.

Rotation accepts only regular, singly linked active and archive leaves. The
active descriptor must match the inspected leaf's device and inode; POSIX opens
also use no-follow and nonblocking flags. A new archive is created exclusively,
not opened with truncation. Descriptor/leaf identities are checked while copying
and again before truncating the active inode, after flushing the new archive.
Unsafe leaves, observed replacements, and copy or flush failures skip truncation.
Parent directory aliases remain supported: rotation resolves only the parent,
uses its canonical path for exclusive archive creation, and rechecks the original
and canonical directory identities and both leaf paths against the descriptors.
It never resolves the leaf itself to bypass symlink rejection.
These checks are not an atomic
namespace lock: concurrent directory or hardlink changes can race a final check.

The timer is unreferenced and filesystem failures are swallowed. The active log
may exceed the threshold between checks. Copy-truncate can lose concurrent
writes, and the retained tail can begin partway through a line. There is no
per-write filesystem check and no timer when service logging is inactive.

tests/service/service-log.test.ts covers service-only timestamps, multiline
formatting, startup and periodic checks, bounded generations, failure handling,
continued writes through an append descriptor opened before rotation, unsafe
leaves, controlled identity replacements, exclusive archive creation, parent
aliases, and partial-copy/flush failures.

Union routing checks whether a destination can forward a named hosted Advisor before it counts that target toward the request’s media capability.

Upstream failure warnings from `src/server/request-log-terminal-status.ts` include provider and model identifiers only when bounded, identifier-shaped and credential-safe. The wire model is preferred; a distinct client selector is labeled separately and subject to the same checks.

## Refused service starts

A start refused because proxy ownership cannot be verified (the text `startupOwnershipRefusal` in `src/cli/start-owner-fence.ts` and the client fence in `src/cli/client-start-fence.ts` begin with, recognised by `isPacedStartRefusal`), or because client state is invalid, mismatched or awaiting a person (`client startup refused: …`, an interrupted disconnect or an unsafe rotation), prints its reason on one line and exits 1. Every service manager restarts a failed start within seconds (systemd `Restart=on-failure` with `RestartSec=5`, launchd `KeepAlive` on a failed exit, the Windows task wrapper on any child exit), so as a service (`OCX_SERVICE`) the refused process first waits (`src/service/start-refusal-backoff.ts`): 5 s, doubling for each consecutive refusal, at most 15 minutes, with the count in `service-start-refusals.json` beside the log. A refusal an hour after the previous one starts the series again. If the process cannot save the count, it waits the full 15 minutes even if the address returns.

After saving the count for an `address-unavailable` refusal, the process reads the configured and recorded addresses once. Changes to `hostname` or the runtime record during the wait take effect on the next start. The process waits the full delay without polling interfaces if reading the addresses throws or if `readConfigDiagnostics({ passive: true })` returns `source: "fallback"` (defaults or salvaged values). A validation error with `source: "file"` still permits polling. Otherwise, every 5 seconds the process reads the interface list. An empty or unreadable list cannot end the wait. A nonempty list ends it when neither address is missing (`isMissingInterfaceAddress`). A scoped IPv6 address must match the interface name or numeric scope ID. Unset addresses, names, loopback, wildcard and IPv4-mapped addresses never count as missing. Each attempt still re-checks ownership, so the service starts by itself once the condition clears. The pacing lives in the process, so service definitions installed by older versions get it without a repair. tests/service/service-start-refusal-backoff.test.ts covers the schedule, the record and the dispatch.
