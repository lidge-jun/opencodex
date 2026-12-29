# Update Boot Probation

After an npm update swaps the package, a controller decides whether the new version works. It lives in
`src/update/boot-probation.mjs`.

The controller observes and records. It never stops, moves or starts a proxy or a package. A failure is
handed to the caller's `onFailed`. No caller passes one yet, so a `failed` verdict is only recorded and the
previous version stays in place. The automatic return to it is U-08b.

## Who starts it

`src/update/boot-probation-start.mjs` holds what the updater, the launcher and the proxy do for it.

- Before the update, `bin/ocx.mjs` writes into the journal what is lost afterwards: the `homeId`, the process that
  served, whether `config.json` and the state manifest existed, which stores were already damaged, and whether
  `/readyz` succeeded. The swap adds the `buildSha` of the staged version.
- The updater starts the controller right before it starts the new proxy, from the files of the previous version. A new
  package that cannot load a file is therefore judged as well. The dashboard update runs the same launcher.
- The launcher does it for `start` and for `service install`, `repair` and `start` when an open attempt has no controller.
- The new proxy does it when neither an updater nor a controller works on its attempt, at most twice
  (`src/update/backup-confirmation.ts`). A failed verdict stands for the proxy it judged. The next one is judged again. It also fills in the facts an older updater did not write. It takes the state manifest as absent before the update only
  when the retained previous version has no code that writes one. Without a Node outside the
  package it judges itself by the same rules, and then a proxy that dies gets no verdict.
- The launcher that waits for its proxy writes a note about it, `<home>/update/attempts/<attempt>/proxy-<id>.note.json`: which process it is, which start
  it belongs to, its place among the proxies of that attempt, and later how it ended. Every spawned proxy has an ID and a file of its own, because an updater
  that holds the journal lets several proxies share one start. So no launcher can replace or hide what another one wrote. The launcher, the
  controller and the next start carry the notes into the journal under its lock (`settleNotes` in `src/update/boot-probation-probe.mjs`), in any order and as
  often as they like with the same result. An updater can hold the journal for longer than a stop may take, and then the notes wait. They do not go
  into the record of a later update, and those of starts that the journal no longer lists are removed.
- `probation.spawned` is the last spawned proxy. While it provably lives, a start is under way, so one that hangs before it
  can be seen fails after the start limit. Without a start identity of the process this proves nothing.
- `probation.lastExit` is the exit of that proxy. The next start or the next proxy clears it. A crash of any other proxy only counts once, since it says nothing
  about the one that came after it (`probation.countedExits`). The clock decides nothing here.
- `probation.crashes` is the number of crashes that counted. The journal also has `startFailures`, which belongs to the [startup selector](update-startup-selector.md):
  it counts the starts of a service, whatever became of them, so the probation neither reads nor writes it.
- A proxy that ends without a crash while `runtime-port.json` names another living one gave way to it. Its note says `refused`, and it
  is no longer the last one, so the end of the serving proxy still counts.

An updater holds the activation lock until it ends, so the controller waits up to 15 minutes for it.
Its own limits begin after that.

A `confirmed` verdict leaves the phase at `probation`. The new proxy commits the attempt on it with
`confirmServingActivation`, which reads the verdict again under the lock, because it has the code that settles the snapshot and removes older versions. A version
without the self-check or without a readable update contract cannot be judged. Its attempt stays open and
the previous version is kept.

## What an update command reports

`src/update/boot-probation-result.mjs` decides it for npm updates that started the proxy again.

- `ocx update` exits 0 after one look in which nothing below counts against the version (`checkNewVersion`). It repeats the look for up to 30
  seconds while something does, and then exits 1 with the reasons. What cannot be proven is only named in a warning after 5 seconds. The previous version stays and the controller watches on in every case.
- A remote update (`ocx update --yes --json`) waits for the verdict after its child has ended and let go of the journal (`awaitVerdict`), at most until the 15 minutes of
  the whole update are over. A failed verdict gives exit 12 with `runtime-unhealthy`. A watch that ends without one gives exit 12 with `probation-unverified`.
- A connected client has no management surface and an older version has no self-check, so neither can get a verdict. For them the version and the process on the port decide, as before.

## What has to hold

`evaluateProbation` judges one sample. Every condition must hold for 120 seconds without a break.

| Condition | Proof |
| --- | --- |
| Same home | The answer on the port proves the attestation secret in this home's runtime record, and the self-check reports the recorded `homeId`. |
| New process | It is not the process from before the update, by PID and start identity, and `version` and `buildSha` equal the installed ones. |
| Alive | `/healthz` answers `ok` without `package_tree_changed`. |
| Config | The served config came from the file. A home that had no file before the update passes. Defaults because the file is gone count against the version. Defaults because it could not use the file (`fallback`) count only when the version before could use the very same bytes (`probation.configBefore` is `readable`, and `probation.configDigest` matches). When that one was stopped or has no such check (`present`), when the file was edited since, or when nobody recorded whether there was a file, defaults are not provable. |
| State | No store is in a format this build refuses, every JSON document at a fixed place in the home that a rollback keeps can be parsed and has no later version than this build writes, and `state-manifest.json` is whole. The server writes it at startup, so one that is missing, damaged, without all its rows, or rebuilt from a damaged one by this very process leaves the formats unproven. A row the version before did not have is added at startup and is no damage. A manifest the server had to create counts only when the journal says that the version before wrote none (`probation.manifestBefore` is `absent`). |
| Management | `GET /api/system/health` succeeds with the admin token the proxy uses. |
| Request path | `POST /api/system/self-check` (`src/server/management/system-self-check.ts`) succeeds through the last stream chunk. |

A condition is false, true or not provable. Only a false one counts against the version. A sample with
something not provable, such as a token that only the service environment holds, neither confirms nor
fails, unless another condition is false. A false condition counts whatever else is not provable. Providers and the network are never asked, so an offline machine passes. `/readyz` only warns.

The server inspects the stores and the config file in a worker (`src/server/management/state-inspection-job.ts`), so a large file or a slow
disk does not hold up its requests. There is one inspection at a time, and no new one while the thread of the last still
hangs. Without an answer within eight seconds, state and config are not provable, and neither is a store larger than its owner keeps it.

Stores that were already damaged before the update, listed in `probation.stateUnprovenBefore`, only warn. So does a format
that the version before refused too (`probation.stateUnreadableBefore`). When that version could not judge the store, or
was not asked because it did not run or has no self-check, a refusal now is not provable either.

A proxy that drains refuses new requests, so its samples count neither way. Once it reports a shutdown, nothing that
process answers counts any more, also when its self-check no longer answers.

## What is not a failure

- A stop, a shutdown, a power loss or a sleep restarts the 120 seconds and counts nothing. A sleep is a wall
  clock ahead of the monotonic clock, or a wait far longer than asked, by more than 10 seconds. The clocks are
  also read while an answer or the journal lock is awaited.
- A runtime record that is missing, left behind or replaced says nothing about the cause, since a stop
  leaves the same traces. An exit counts only when the journal's `probation.lastExit` has the kind `error`.
  The launcher uses that kind only for a crash signal, the exit code that stands for one, or a crash code of Windows,
  and never after it passed on a signal itself. When a proxy crashes after it reported its shutdown, the controller changes the record to `signal`.
- A process counts as the proxy only when it proved its secret, when the system confirms its identity, or
  while a start is under way by the word of the launcher. A stranger that got the PID of a leftover record therefore fails nothing.
- A stop recorded for the new version ends the wait for its start, also when it came before the first look.
  It also ends the proof of that process: whoever has its PID afterwards has to prove itself again.
  As long as any exit but an error names the running process, nothing it answers counts, neither for the version nor against it.
  A process that said it is shutting down is kept in `probation.leaving`, so its crash is not counted by the next start either.
  Whoever starts it again clears `probation.lastExit` before the start. `lastExit.at` is the time of the record,
  which tells apart two exits that are equal otherwise.
- Where the system gives no start identity, a new process can have the PID of one that ended. It counts as
  new once it proved its secret. A verdict then relies on the PID and the record for the short wait for the lock. With the PID of the version before, its answers must also fit the new version.
- Time in which the runtime record cannot be read restarts the 120 seconds and the limits for a start and for false conditions.
- While a failure waits for the updater to end or for the lease, the proxy is still sampled. A recovery in that time ends the failure.
- A home without a running proxy waits. The start limit of 120 seconds applies only to a spawned process that lives, or after a crash.
  The word of the updater that it started a service is not enough: somebody can have stopped that service before the first look, and
  a service that runs Bun without the launcher, as on Windows, records no exit. Such a watch ends `suspended` with `not_started`.

A version fails after three recorded errors when nothing but an error happened last, after a start that does not work within its limit, or after 30
seconds of false conditions in a proxy that had worked. Anything else ends without a verdict and leaves the
journal in `probation`, with the previous version in place. The watch ends after 15 minutes awake whatever happened in them. Only 120 seconds that are
already running may finish.

## One sample, one connection

`src/update/boot-probation-probe.mjs` sends `/healthz` with an attestation challenge first. The admin token
follows only after the proof, on the same TCP connection. When that connection closes, the sample ends:
whoever listens on the port next has proven nothing. A recorded name can stand for several addresses, and
another program can hold the port on one of them, so each is asked until one gives the proof. The answer to the challenge also carries a digest of the
admin token in use, keyed with the attestation secret (`src/lib/local-management-attestation.ts`). The probe
sends a token only when it matches, so a refusal is a fault of the version. The recorded host must be an address of this machine,
since another host could relay the challenge to the proxy. One that is not, such as the address of a network
the machine has left, makes the sample not provable.

## Ownership and the failure path

Only controllers write `owner`. A controller takes an attempt that has none, or whose owner is proven gone, by one
journal write under the journal lock. The PID of an owner means something only when
its `ownerScope` names the PID space of the controller. Before every verdict it reads the journal again
and compares the attempt, the owner, and the exact root, version and identity of the installation by the rule of
`externalInstallDecision` in `src/update/lkg.mjs`. A difference ends it without a verdict. A verdict is written only on the record and the process it was
judged on. When either changed in the meantime, such as by a stop, or the machine
slept, the controller looks again.

The check under the journal lock decides a confirmation. At that moment the 120 awake seconds are complete, with no
sleep, stop or change up to then, and the write follows in the same synchronous step. A sleep during that write comes
after the window and takes nothing from it, so the verdict stands. A failed verdict is checked again after its
write, because `onFailed` acts on it.

Before `onFailed` runs, the recorded parent must have ended, the controller must hold the ownership mutation
lease, and one more sample under the lease must still fail. A stop or a recovery during the wait returns it
to watching. When the parent or the lease does not let go in time, nothing is done. The same holds when the
controller itself is told to stop, up to the moment before the callback. Right before it, the journal, the
installation and the process are compared once more with those of the verdict.

## What the journal keeps

A verdict is `probation.verdict`: `result` (`confirmed` or `failed`), `reasons`, `warnings`, `checks` and `at`. `checks`
always lists `home`, `process`, `health`, `config`, `state`, `management`, `self-check` and `sustained` in this order,
each as `{ name, ok, reason? }` with `ok` true, false or null for not provable. A watch that ends `suspended`,
`inconclusive` or `blocked` leaves the same data in `probation.lastWatch`, with `outcome` in place of `result`.
That field is for diagnosis, and nothing may act on it. The same write removes `owner`. A `failed` verdict allows nothing by itself either, since a stop can
follow it. Only `onFailed` may move a package. The next controller removes both when it takes over.

## Where it runs

`src/update/boot-probation-launch.mjs` copies the controller and its imports to
`<home>/update/attempts/<attempt>/controller-<digest>` and starts it detached in `<home>/update`. The copies of earlier
attempts are removed by the next start, while it holds the journal lock. It refuses a runtime
or a home inside the package. Inside a systemd service it starts through the scope launcher of
`src/update/systemd-scope.mjs`, so a stop of the service does not reach it. When it cannot leave the service,
or cannot tell whether it is in one, it is not started. It gets a short list of environment variables, with the
admin token as the only credential.

Tests: `tests/update/boot-probation.test.ts`, `tests/update/boot-probation-controller.test.ts`,
`tests/update/boot-probation-launch.test.ts`, `tests/update/boot-probation-start.test.ts`, `tests/update/boot-probation-result.test.ts`,
`tests/update/update-backup-health.test.ts` and `tests/server/system-self-check.test.ts`.
`tests/update/update-rollback-launcher.test.ts` runs the published launcher over real proxies.
