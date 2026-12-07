# Pinned, orchestrator-friendly `ocx update` for every package install

Owner request 2026-12-05 (GOAT 2 fleet runtime updater). Base: dev 49a023147e.

## Problem

GOAT has to hold each machine to the OpenCodex version it offered (Home first, Children never
past it) and must not run npm itself, because that skips OpenCodex's stop, install, verify and
restart. The orchestrated contract `update.orchestrated/1` (#8103, first released 2.97.0)
already pins the version for npm, pnpm and Bun installs:

```bash
ocx update --plan --json --version <exact>
ocx update --yes  --json --version <exact> [--expect-plan <token>] [--not-after <unix-ms>]
```

A sandboxed npm install of 2.100.13 applies `--version 2.100.14` and exits 0 when `npm` is on
PATH. Three gaps make it unusable from an orchestrator:

1. **Package manager lookup depends on PATH.** GOAT and SSH run ocx by absolute path in a
   non-login shell. With node started by absolute path and no npm on PATH, the plan reports
   `target-unresolved` and apply refuses (exit 10), although the npm that owns the install
   sits next to the running Node and in the install's own prefix. Bun installs query the
   registry with npm too, and install with `bun` from PATH.
2. **Refusals are silent on stderr.** Every refusal and failure is only the stdout JSON; a caller
   that shows stderr (GOAT did) displays an empty reason.
3. **No explicit downgrade.** A lower `--version` always refuses with `downgrade-refused`;
   the owner asked for an explicit `--allow-downgrade`.

## Decisions

- Keep `ocx.update.plan/1` and `ocx.update.result/1` unchanged. They are published, versioned and
  already carry what the owner asked for under these names: `applied` and exit 0 (ok),
  `fromVersion`, `toVersion`, `installer` (install kind), `error` (stable code). The human
  sentence goes to stderr, so no JSON key changes.
- Exit codes stay: 0 verified or up to date, 10 refused before mutation, 11 failed with the
  previous version verified active, 12 unverified or still running, 64 usage.
- Desktop-owned installs keep refusing with `desktop-app-owned`; the Debian package
  (`/usr/bin/ocx`, owned by the desktop .deb, needs root) keeps planning as `installer-unknown`
  with the existing `deb-managed` owner action. Neither gains an installer.
- A version that is not published, or a registry that cannot answer, stays `target-unresolved`.

## Units (one PR each, against dev)

1. **Own package manager directories.** On Linux (macOS ACLs are invisible to stat; review round 4), an `ocx update` from a package install
   appends, after the caller's PATH, `<prefix>/bin` for an npm layout
   (`<prefix>/lib/node_modules/@bitkyc08/opencodex`) or `<BUN_INSTALL>/bin` for a Bun global layout,
   then (only after one of those) the running Node's directory for npm's env-node shebang. Every
   lexical component and symlink hop to the directory and to any npm, node or bun in it must be
   owned by the user or root, directories passed through must not be group/other-writable unless
   root-owned and sticky, and PATH receives the canonical directory (review rounds 1-2). The invoked shim is not evidence (review round 1), and pnpm keeps its own
   owner resolution, so pnpm still needs pnpm on PATH. A PATH entry the caller set still wins. Windows keeps its trusted npm resolution.
   Red-first: npm plan and apply with the fake npm only in the install's prefix and a PATH
   without it.
2. **stderr sentence for every non-zero orchestrated result and every plan that cannot apply**,
   from one code-to-sentence table shared by the Node launcher and the Bun entry.
3. **`--allow-downgrade`**, accepted only with `--version`, for plan and apply; the Node driver
   forwards it to its plan. Docs, capabilities grammar and skill surface follow.

Release: a stable patch from dev after the three merges, via the release train.

## Handoff

GOAT calls `ocx update --version <offered> --yes --json` for npm, pnpm and Bun installs whose
installed OpenCodex has the release with these fixes, and treats older installs as "update
OpenCodex manually once". Bun or npm installs on 2.97.0+ already work when the package manager is
on the PATH GOAT passes.
