# 050 Bun 1.5.0 build brief

Implements the pin list in [010](010_bun_1_5_bump.md) on branch `chore/bun-1.5.0-eval`.

1. A Terra implementer in its own worktree, from `origin/dev`, moves the pins and current-version statements listed in
   010, regenerates `bun.lock` with Bun 1.5.0, and updates the Windows retention helper's version and `bun.exe` hash
   from the official release zip, checked against `SHASUMS256.txt`.
2. It runs `bun run typecheck`, the install-script and spawnSync tests, and `bun run test:changed`, and records
   which binary `scripts/test.ts` selected.
3. Any change the compile probe requires (an embedded compatibility manifest, a per-slice LC_UUID rewrite before
   codesign, or a desktop hold) comes as a separate commit with its own test.
4. The commit is pushed to `chore/bun-1.5.0-eval` and a draft PR opened, then a full `bun run test` runs on macOS.
5. A Terra reviewer reviews the head, with at most two rounds.
