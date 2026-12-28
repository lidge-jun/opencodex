# Release Home Fixtures

Update and rollback tests need a home folder that a published release really wrote.
`tests/fixtures/homes/` holds such homes, one directory per release and platform, for example
`v2.100.38/linux-x64`:

| Entry | Content |
| --- | --- |
| `manifest.json` | Release version, npm integrity, git tag and commit, platform, and size, mode and SHA-256 of every file |
| `clean/` | `~/.opencodex` after the release finished its own shutdown |
| `interrupted/` | The same home after a second start that was killed in the middle of a reply |

`tests/update/update-release-home-fixture.test.ts` compares every file with the manifest and the
manifest with the release pinned in the script. `.gitattributes` turns off line-ending conversion for
these files, because their hashes are over the captured bytes. A loose file beside the releases, beside
the platform copies or inside a copy fails the check.

`clean/` holds one conversation pinned to a pool account in `codex-affinity.sqlite`. The release restores
pins only after a clean shutdown, so `interrupted/` keeps the row but the next start discards it.

## Using a fixture

Restore a home with `restoreReleaseHome` from `tests/helpers/release-home.ts`, and do not copy the files
directly. Account pins and the response cache expire 24 hours after their last use, and spend history after
7 days, so a build that opens a plain copy deletes them. The helper moves all those times to now by the
same amount. It also restores file modes and empty directories, which git does not keep.

## Capturing a release

`scripts/capture-fixture-home.ts` runs the published npm package and stores the result:

```bash
bun scripts/capture-fixture-home.ts --version 2.100.38 --temp-home
```

`--replace` captures an existing fixture again. A new release first needs an entry in
`PINNED_RELEASES` with its npm integrity and git commit. The Bun running the script must be the version
that release ships.

On Windows, pass `--temp-root` with a directory outside the user profile, for example `C:\ocx-fixture`.
The release stores absolute paths, so a root inside the profile would put the account name in the fixture,
and the script refuses it. macOS is refused because a temporary `HOME` does not isolate the login Keychain
or launchd.

## Safety contract

`scripts/lib/fixture-home-guard.ts` decides before the first write, process or network call. It refuses:

- a run without `--temp-home` or `--home`,
- a home or output directory that is, contains or lies inside real OpenCodex, Codex or Claude state,
  including through a link or a configured `OPENCODEX_HOME`, `CODEX_HOME` or `CLAUDE_CONFIG_DIR`,
- a home outside the temporary root, or a temporary root inside the real home,
- port 10100, where live installs listen.

The real home comes from the operating system (`/etc/passwd`, or the known-folder API on Windows) in addition
to the environment, because a rewritten `HOME` or `USERPROFILE` would hide it.

The release then runs with a new environment, a `PATH` of system directories and no optional packages,
so it inherits no setting or credential and has no native keychain addon. Its proxy variables name a local listener
that refuses every connection and reports the requested hosts, and a local server stands in for the model
provider. The listener is not a firewall: code that opens a direct connection is not stopped by it. The
Codex, Grok and Claude integrations and the Claude intercept are off, because they use state outside
`HOME` or create a private key. Homes with those integrations on are not covered by these fixtures.

## Content rules

Accounts, keys and prompts are made up. Random values that the release generates for itself, such as
salts and the attestation secret in `runtime-port.json`, belong to the deleted temporary home.
`scripts/lib/fixture-home-manifest.ts` replaces what identifies the capturing machine (boot id, start ticks,
host and namespace digests, device and inode numbers) with made-up values of the same length and lists those fields under
`neutralized`. The release's own dependency ranges are resolved when a capture runs, so the manifest lists
the installed versions under `dependencies`. A capture that still
contains personal data, the host name or a path of any user account is discarded.

The files keep the temporary home's absolute path and ports. The manifest records them under `captured`,
so a test that relocates a home can substitute them.

The parity harness publishes selected fixture contracts under
`native/ocx-e2e/cases/homes/`. `native/ocx-e2e/drive/swap.ts` resolves those cases only through
the checked-in synthetic fixture roots, then materializes them in the existing temporary-home
guard. The swap driver records exact file bytes and SHA-256 values, proves a previous → current → previous
reopen sequence using the checkout's current TypeScript engine, then runs a spawned updater refusal check against a synthetic future `state-manifest.json` format.
The swap driver compares changes observed in its isolated temporary-root snapshot. It uses the checkout's TypeScript engine for each leg and does not execute a published v2.100.38 package binary.
