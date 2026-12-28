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

People who opted in receive a published preview as a desktop update
([desktop update channels](desktop-update-channels.md)).

## Where the check runs

The check decides three times in `.github/workflows/release.yml`, and each time reads the hold file from a freshly fetched
`dev`. In the last two it fetches `dev` itself after it has read the evidence (`--hold-from-dev`), because the requests for
the evidence take time. A hold has to be on `dev` before that fetch. One that is merged later is too late for that step.

1. `scripts/ci/release-preflight.sh`, before anything is packaged. Dry runs and resumes are included.
2. `publish`, in the step of `npm publish` and directly before it. A hold merged while the run packaged stops it here. A
   resume publishes nothing to npm and skips this one.
3. `attach-release`, after the upload and before the draft GitHub release becomes public, which is what desktop users
   receive. Only the last verification of the remote assets follows it, so that nothing slow separates that verification
   from the publication. A preview needs no source commit here, because only its hold is checked.

`verify-release` also runs it to write the evidence of a preview, with the hold file of the workflow revision.
`scripts/release.ts latest` asks the same as the workflow before it dispatches, without the version, which only the
workflow derives. There is no option that skips the check.

When the check cannot fetch `dev` in `publish` or `attach-release`, the hold file counts as unreadable. That refuses a
stable release. A preview goes on with a warning, so that one npm already has does not stay an unfinished draft for this
reason. Its source commit is not fetched in `attach-release` either. The preflight job fetches `dev` in a step of its own
and stops both channels when that fails. It runs before anything is published, so the run can be dispatched again.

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
normally stops stable promotion only. It also refuses a preview when it names the exact version or tag of that preview. A
hold on the commit of a preview or on the stable version, and a damaged hold file, are warnings there. Nothing that runs on a
user's machine reads this file, so `ocx` updates to published versions, rollback and repair do not depend on it.

## Cutover checklist

A release run keeps the workflow revision it was dispatched with. One that started before this check was merged never
reads the hold file. Before relying on holds, run the commands below as a Bash script and work through its output. The script
stops at the first request that fails, and before any comparison while a release run is unfinished. Use nothing from a run
of the script that did not print the line that starts with `compared`.

1. Wait for the release runs first. The first part lists the unfinished runs of `release.yml` and stops if there are any.
   Let every run of an older revision finish, or cancel it while its `publish` job has not started. Cancelling later can
   leave a version on npm without its GitHub release. Then run the whole script again and dispatch no release meanwhile. A
   comparison made while an older run was unfinished does not count, because that run can still publish or leave a draft.
   Never use a re-run in GitHub Actions for a failed run of `release.yml` from before this check. A re-run stays on its old
   workflow revision, which reads no hold.
2. The second part lists all drafts. It needs an account that can write to the repository, because others do not see
   drafts. Finish every stable draft as described below.
3. The third part compares npm with the public GitHub releases and prints each npm version without one, including versions
   that have no draft either. Like history reconciliation, it looks at everything published since the older one of two
   publications: the latest stable and the latest preview, by npm's publication time. Reconcile every printed version first.
   History reconciliation refuses each new release until that is done.
4. Release a new preview from a newer `dev` commit. A preview from before this check has no evidence file, and history
   reconciliation refuses a second preview of one source. The first stable release after the check needs that preview.

```bash
set -euo pipefail
work="$(mktemp -d)"
# 1. Unfinished runs. The comparisons below count only when there are none.
for status in requested queued pending waiting in_progress; do
  gh run list --repo lidge-jun/opencodex --workflow release.yml --status "$status" --limit 1000 \
    --json databaseId,status,headSha,url --jq '.[] | [.databaseId, .status, .headSha, .url] | @tsv' >> "$work/runs.txt"
done
if [ -s "$work/runs.txt" ]; then
  cat "$work/runs.txt"
  echo 'Release runs are unfinished. Nothing was compared. Run this again when they have ended.'
  exit 1
fi
# 2. Drafts
releases='repos/lidge-jun/opencodex/releases?per_page=100'
gh api --paginate "$releases" --jq '.[] | select(.draft) | [.tag_name, .prerelease] | @tsv'
# 3. npm versions without a public GitHub release
gh api --paginate "$releases" --jq '.[] | select(.draft | not) | .tag_name' > "$work/public.txt"
curl -fsS https://registry.npmjs.org/@bitkyc08%2Fopencodex > "$work/npm.json"
test -s "$work/public.txt"
jq -r --rawfile public "$work/public.txt" '
  .time as $time | (.versions | keys) as $all | ($public | split("\n")) as $done
  # The rule of release-history.cjs: exactly the form of toISOString, and a date that exists
  | def canonical: type == "string" and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$")
      and ((.[0:19] + "Z") as $second | (try ($second | fromdateiso8601 | todateiso8601) catch null) == $second);
    if all($all[]; $time[.] | canonical) then . else error("an npm version has no valid publication time") end
  | ([$all[] | select(contains("-preview."))] | max_by($time[.])) as $preview
  | ([$all[] | select(contains("-preview.") | not)] | max_by($time[.])) as $stable
  | ([$time[$preview], $time[$stable]] | min) as $since
  | "compared \($all | length) npm versions, looking at those since \($since)",
    ($all[] | select($time[.] >= $since and ("v" + . | IN($done[]) | not)) | "\(.)\t\($time[.])")' "$work/npm.json"
```

## Reconciling an interrupted release

These steps are for a version that npm has while its GitHub release is still a draft or missing. For each of them, first
confirm that npm's `gitHead` for the version, its `v<version>` tag if there is one, and the intended source are the same commit.
Never change a GitHub release that is already public.

A held version is not finished by any of these steps. That means a stable version that a hold names in any way, and a preview
whose exact version or tag a hold names. Its GitHub release stays a draft until the hold is removed. A stable version also
waits while the hold file on `dev` is damaged.

A fresh version that is not held is the way to supersede it. But as long as npm has the held version without a public GitHub
release, history reconciliation can refuse every new release. The project owner then decides between two ways: remove the
hold once its reason is settled and resume, or remove the held version from npm, as far as npm's rules allow it, and make sure
that no npm dist-tag names it any more. Never make the held version public only to get past reconciliation.

**A preview from before the check.** [Resume](docs-and-release.md#resuming-after-npm-publication) it. The resumed run uses the
current revision, writes the evidence file and attaches it.

**A stable version from before the check.** A resume on the current revision is refused, because its preview has no
evidence. Do not re-run the original run and do not revert the check: both would finish the release on a revision that reads
no hold. Lift only the evidence rule, and only for this version:

1. Find every preview of the commit without the missing file. Run the commands below as a Bash script and take all versions
   that npm or the tags name, because an interrupted preview can lack its tag. Normally the preview's version comes from the
   evidence, and without it a hold that names only the preview would go unnoticed.
   - A version printed with `source unknown` has no valid `gitHead` on npm, or was removed from npm. Establish its commit
     from its tag or from the run that published it. Do this for every such version, whatever its date, because commit dates
     can be wrong. While the commit of one of them is unknown, do not make the exception, because it could be a preview of
     this commit.
   - If every source is known and none is a preview of this commit, the version was never tested as one. The pull request of
     the next step has to say so, and the project owner decides.
2. Merge a reviewed pull request that lets `evaluatePromotion` accept exactly this stable version at exactly this commit
   without preview evidence. It passes the versions of those previews to the hold matching (`holdProblems`) beside the stable
   version. Every other check of the hold file stays as it is. Tests show that each of these still refuses the version: a hold
   on the commit, on the stable version or tag, only on the preview's version, only on the preview's tag, and a damaged hold file.
3. Resume the version. The preflight and the check before the draft becomes public still read the hold file.
4. Revert that pull request before any other release, and name both changes in the notes of the reconciliation.

```bash
set -euo pipefail
commit='<full source SHA>'
npm_history="$(mktemp)"
git fetch --tags origin
[[ "$commit" =~ ^[0-9a-f]{40}$ ]]
git cat-file -e "$commit^{commit}"
git tag --points-at "$commit" --list 'v*-preview.*'
curl -fsS https://registry.npmjs.org/@bitkyc08%2Fopencodex > "$npm_history"
jq -r --arg commit "$commit" '.versions as $versions | .time as $time
  | ($versions | keys) + ($time | keys) | unique[] | select(contains("-preview.")) | . as $version
  | ($versions[$version].gitHead // "" | tostring) as $source
  | if $source == $commit then "\($version)\tthis commit"
    elif $source | test("^[0-9a-f]{40}$") | not then "\($version)\tsource unknown, published \($time[$version] // "at an unknown time")"
    else empty end' "$npm_history"
echo 'searched npm and the tags'
```

**A preview draft made with the check, after the check was reverted.** Without the check no hold is enforced, so make no
stable release until it is back. When reverting, keep `.github/release-hold.json` on `dev`, so that holds can still be read
and added. The reverted workflow does not read it, so it would make a held preview public.

Leave the draft alone until the check is back on `dev`, and resume it then. The restored workflow reads the holds and needs
none of the steps below. Only when a release cannot wait for that may the project owner decide to finish the preview on the
reverted revision:

1. Read the holds yourself: `.github/release-hold.json` on the current `dev`, and as it was directly before the revert, with
   `git show <revert commit>^:.github/release-hold.json`. Both have to be readable and valid. If either is missing, unreadable
   or damaged, stop until it is settled which holds were meant.
2. If a hold names the exact version or tag of the preview, stop. Do not delete the evidence file, do not resume and do not
   publish the draft. Only a hold that was removed on purpose no longer counts. Proceed as described above for a held version.
3. Otherwise delete `opencodex-preview-evidence.json` from the draft, because the reverted revision does not know the file and
   refuses a draft that has it. Read the holds on `dev` once more and resume directly after that.
4. Nothing enforces a hold that is merged after that reading. Agree with the other maintainers that none is merged for this
   preview until the run has ended. If one is needed after all, cancel the whole run at once and check that the release is
   still a draft. Once it is public, the hold is too late, and the release must not be changed.

The preview then has no evidence, so it cannot be promoted after the check is back.

**A resume that refuses the assets of a draft.** The resumed run builds the bundle again, and a file with another digest than
the attached one stops it. Delete the assets of that draft and resume again.
