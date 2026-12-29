# Container State

An image upgrade replaces the package outside OpenCodex, so the start of the new image takes the
[state snapshot](../runtime.md) that the npm updater takes before its package swap
(`src/update/state-snapshot.mjs`, `src/update/state-restore.mjs`). The image runs `docker/prepare-state.ts`
as a Bun preload, in the server process and before the CLI entry:

1. It refuses to start, before it has written anything, when a restore was interrupted or an update record in
   `backups/` cannot rule that out, as [the CLI does](../runtime.md), when the home
   records a format outside the range of this image or when `config.json` has a later version. A damaged
   manifest refuses at this point only if a row that is still readable shows such a format, because the server of
   the same image rebuilds it.
2. It takes both [server locks](../home-lease.md#two-locks-for-a-server) and checks again. The locks stay held
   until the server has its own references.
3. It compares the id file of the image with `container-image.json` in the volume. The last build step writes a
   random id, which BuildKit reuses only while every earlier input and the Dockerfile are unchanged. The same
   id takes no snapshot, so a crash loop never replaces the clean copy with changed state. An image without this
   record is noticed by the manifest it writes, whose leading rows are not those of the recorded image. No release
   before this record writes a manifest. Such an image leaves no trace when someone starts it by hand after a newer
   one has failed. The rollback command does not depend on that, because it clears the id in the record.
4. For another id it saves the state with the formats that the image which ran last recorded, reads every copy
   back and then records itself. It does so for a volume that looks new as well, because a server also runs
   without `config.json` and nothing shows reliably that none ever did. If that record is lost or cannot be
   right, the formats in the manifest count. A higher version in `config.json` counts as well, and the copy
   then names no version, because the image that wrote the manifest cannot read it. A home without a manifest
   counts as written in the formats of the recorded image, or without a record in the fixed pre-contract
   formats. It first gets a manifest that says so, because a snapshot without one cannot be restored after a
   later format. For the same reason a damaged manifest stops the upgrade. The previous image has to rebuild
   it first. If the record is unusable as well, nothing shows which image that is, so every image refuses and
   names the manual steps. On failure the attempt is removed, also when only the record could not be written,
   and the server does not start. Nothing else has changed except the lock files, because taking the home
   raises its writer epoch, which must never go back. A process killed before the record is written leaves an
   extra copy, and the next start makes its own.

The previous snapshot is retired when its image can also read the state saved now. `docker/state.ts restore`
runs with the new image while the hub is stopped, before the image is switched, and can be repeated. It changes
nothing when another image used the volume last, or when the previous image reads everything. Otherwise it
restores only the stores that image cannot read and never a login. It first checks with
`previousVersionReadsState`, which only reads, because `restoreState` marks a refused attempt as failed and then
no image could start, not even the new one. The manifest is written last, as the order of the snapshot entries
has it. Until then it names the later formats, so a repeated restore finds every store that is left. Before it restores anything, the command runs the
[login drain](../providers/credential-refresh.md#going-back-to-an-older-version), because the previous image may not
know the records of interrupted refreshes. If a login cannot be protected, it refuses and restores nothing. Only an
unfinished restore is finished first, because no image starts until then. While a
restore of another snapshot is unfinished, or may be, it refuses as well, because an earlier image may start
without that check. A restore by name never changes the default snapshot, so finishing that one does not change
where the rollback goes. The version inside `config.json` counts as well as the manifest, because a start can
fail between the two writes. `restart: unless-stopped` starts the same image again and is documented as such,
never as a rollback. A damaged manifest stops a restore before it changes anything, except on the way back to
another image that ran last, whose start writes it again. A container command that replaces the default one
bypasses all of this.

`tests/service/container-state.test.ts` covers the rules, and `tests/service/container-state-rollback.test.ts`
runs the real image command, the healthcheck and the command blocks of the guide without a Docker daemon.
`scripts/ci/docker-smoke.ts` builds the image, waits for the healthcheck and recreates the container in CI.
