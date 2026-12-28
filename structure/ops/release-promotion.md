# Release promotion

Release holds, and the preview evidence that a stable release needs. The release workflow around them is in
[docs and release](docs-and-release.md#release-workflow).

## What a stable release needs

`scripts/release-promotion-check.ts` decides whether a commit may become a stable release. It requires both:

- `.github/release-hold.json` on `dev` is valid and names neither the candidate nor the preview it was tested as.
  A file that is missing, unreadable, malformed, of an unknown `schemaVersion` or of the wrong shape refuses the
  release. It never counts as "no holds".
- a published preview release was made from exactly this commit, and every tracked dependency lockfile of the commit
  has the SHA-256 digest that the preview recorded. Lockfiles are found in the commit by a name pattern (`*.lock`,
  `*-lock.json`, `*.resolved` and similar), so those of a new package or package manager count without a change to the
  script. They are read from the commit, because release builds stamp the version into `desktop/src-tauri/Cargo.lock`.

## Preview evidence

For a preview, `verify-release` writes `opencodex-preview-evidence.json` with the version, tag, commit and lockfile
digests after the bundle has passed verification. The file joins the digest-bound bundle and is attached to the preview's
GitHub release. The same input gives the same bytes, so a resumed run matches an asset that is already attached.
The stable check takes the newest preview tag at the commit, requires a published prerelease, and compares the
downloaded file with the digest that GitHub reports.

## Where the check runs

The check decides three times in `.github/workflows/release.yml`, and each time reads the hold file from a freshly fetched
`dev`. In the last two it fetches `dev` itself after it has read the evidence (`--hold-from-dev`), because the requests for
the evidence take time. A hold has to be on `dev` before that fetch. One that is merged later is too late for that step.

1. `scripts/ci/release-preflight.sh`, before anything is packaged. Dry runs and resumes are included.
2. `publish`, in the step of `npm publish` and directly before it. A hold merged while the run packaged stops it here. A
   resume publishes nothing to npm and skips this one.
3. `attach-release`, directly before the draft GitHub release becomes public, which is what desktop users receive.

`verify-release` also runs it to write the evidence of a preview, with the hold file of the workflow revision.
`scripts/release.ts latest` asks the same as the workflow before it dispatches, without the version, which only the
workflow derives. There is no option that skips the check.

A hold that is merged after `npm publish` cannot take the npm version back. It keeps the GitHub release a draft. That is a
partial publication: history reconciliation refuses later releases until the hold is removed and the run is
[resumed](docs-and-release.md#resuming-after-npm-publication), or a maintainer reconciles it by hand.

## Holding a release

To hold a release, merge an entry into `holds`. To release it again, remove the entry.

```json
{
  "schemaVersion": 1,
  "holds": [
    {
      "reason": "Corrupts saved sessions on Windows",
      "createdAt": "2026-12-28T09:00:00Z",
      "ownerNote": "Lift after the fix is verified",
      "commits": ["0123456789abcdef0123456789abcdef01234567"],
      "versions": ["2.101.0"],
      "tags": ["v2.101.0-preview.20261228.1"]
    }
  ]
}
```

`ownerNote` is optional, and one of `commits`, `versions` and `tags` is enough. Commits need the full SHA. A hold
stops stable promotion only. A preview is refused only by a hold on its own version or tag. A hold on its commit or
on the stable version, and a damaged hold file, are warnings there. Nothing that runs on a user's machine reads this file, so
`ocx` updates to published versions, rollback and repair do not depend on it.

## First stable release after the change

A preview from before this check has no evidence file. The first stable release after it therefore needs a new preview,
which has to come from a newer `dev` commit, because history reconciliation refuses a second preview of one source.
