/**
 * Check the desktop update feed of a verified release bundle with the clients' own rules.
 *
 * Every published release carries its own `latest.json`: GitHub serves the newest stable one as the stable feed, and the
 * opt-in preview channel reads the one inside a preview's release (`src/desktop-update/channel.ts`). A published release
 * is immutable, so a feed the clients would refuse cannot be repaired afterwards. `verify-release` therefore runs this
 * before npm publish and before the release becomes public:
 *
 * - release: the feed must exist and every signature must name this version.
 * - dry-run: a run without the updater key has no feed, which is allowed.
 * - resume: npm is already published and the original source is built again. It may predate signed versions, or have been
 *   released without the updater key, so both are warnings. Clients that need a signed version never take such a release.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseDesktopFeed, parseSha256Sidecar, verifySha256, verifySignedDesktopPayload,
} from "../src/desktop-update/release";
import { appImageTarget, debTarget, macosTarget, WINDOWS_MSI_TARGET } from "../src/desktop-update/targets";

const MODES = ["release", "dry-run", "resume"] as const;
export type FeedMode = typeof MODES[number];

export interface FeedCheck {
  version: string;
  dir: string;
  mode: FeedMode;
  /** Fixture key for tests only. */
  publicKey?: string;
}

/** The number of verified feed entries (0 when the bundle has no feed) and what the mode let pass. */
export function checkUpdateFeed({ version, dir, mode, publicKey }: FeedCheck): { entries: number; warnings: string[] } {
  const feedPath = join(dir, "latest.json");
  if (!existsSync(feedPath)) {
    if (mode === "release") throw new Error(`release ${version} has no desktop update feed; the updater signing key is required to publish`);
    return { entries: 0, warnings: [`${version} has no desktop update feed (no updater signing key); desktop apps cannot update to it`] };
  }
  const feed = readFileSync(feedPath);
  const targets = [WINDOWS_MSI_TARGET, macosTarget("arm64"), macosTarget("x64"), appImageTarget(), debTarget()];
  const warnings: string[] = [];
  for (const target of targets) {
    const candidate = parseDesktopFeed(feed, target, version);
    const asset = target.assetName(version);
    const bytes = readFileSync(join(dir, asset));
    const { signedVersion } = verifySignedDesktopPayload(bytes, candidate, target, publicKey);
    verifySha256(bytes, parseSha256Sidecar(readFileSync(join(dir, `${asset}.sha256`)), asset));
    if (signedVersion !== null) continue;
    const message = `the ${target.feedKey} signature does not name version ${version}; its source predates signed versions`;
    if (mode !== "resume") throw new Error(message);
    warnings.push(message);
  }
  return { entries: targets.length, warnings };
}

if (import.meta.main) {
  const argument = (name: string) => Bun.argv[Bun.argv.indexOf(name) + 1 || Bun.argv.length];
  const version = argument("--version"), dir = argument("--dir"), mode = MODES.find(known => known === argument("--mode"));
  if (!version || !dir || !mode) throw new Error("Usage: desktop-update-feed.ts --version <version> --dir <bundle> --mode <release|dry-run|resume>");
  const { entries, warnings } = checkUpdateFeed({ version, dir, mode });
  for (const warning of warnings) console.log(`::warning::${warning}`);
  if (entries) console.log(`Verified the desktop update feed of ${version}: ${entries} entries`);
}
