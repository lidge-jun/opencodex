/**
 * Which published release an update check may offer.
 *
 * The stable channel reads the one feed GitHub serves for the latest release. The preview channel is opt-in and also
 * looks for a newer preview: the release index supplies version numbers only, and the feed is the `latest.json` that the
 * preview's own immutable release carries. The index is not trusted. It cannot name a URL, a key or a signature, and a
 * stale one can only withhold an update. `desktop/src-tauri/src/updater_channel.rs` follows the same rules for the app.
 */
import { compareStrictSemver, parseStrictSemver } from "../lib/strict-semver";
import { DesktopAcquireError } from "./acquire";
import { admitDesktopCandidate, compareToInstalled, DesktopUpdateRefusal, parseDesktopFeed, type DesktopCandidate } from "./release";
import type { DesktopTarget } from "./targets";
import { DESKTOP_ACQUIRE_LIMITS, DESKTOP_RELEASE_INDEX_URL, DESKTOP_UPDATE_FEED_URL, desktopAssetUrl } from "./trust";

export type DesktopChannel = "latest" | "preview";

const INDEX_ID = "<id>tag:github.com,2008:https://github.com/lidge-jun/opencodex/releases</id>";
/** An entry id of the index. Titles and notes are XML-escaped there, so they cannot contain one. */
const ENTRY_ID = /<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/g;
const PREVIEW_TAG = /^v(\d+\.\d+\.\d+-preview\.\d{8}(?:\.\d+)?)$/;

/**
 * The preview versions the release index lists, newest first. An answer that is not the complete index of this repository
 * is refused: an error page or a cut-off one would otherwise read as "no previews".
 */
export function listedPreviews(index: Uint8Array): string[] {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(index); }
  catch { text = ""; }
  const tags = [...text.matchAll(ENTRY_ID)].map(match => match[1]!);
  if (!text.includes(INDEX_ID) || !text.trimEnd().endsWith("</feed>") || tags.length !== text.split("<entry>").length - 1) {
    throw new DesktopUpdateRefusal("feed_malformed", "the release list is not complete");
  }
  const versions = tags.flatMap(tag => parseStrictSemver(PREVIEW_TAG.exec(tag)?.[1]) ?? []);
  return versions.sort((left, right) => compareStrictSemver(right, left)).map(version => version.raw);
}

export interface ResolveInput {
  channel: DesktopChannel;
  installed: string;
  target: DesktopTarget;
  fetch(url: string, maxBytes: number): Promise<Uint8Array>;
  log(line: string): void;
  publicKey?: string;
}

/**
 * The release `channel` offers this installation. One that is not newer than the installed version is returned for the
 * report only. A newer one has passed {@link admitDesktopCandidate}.
 */
export async function resolveDesktopCandidate(input: ResolveInput): Promise<DesktopCandidate> {
  const { installed, target, publicKey } = input;
  const stable = parseDesktopFeed(await input.fetch(DESKTOP_UPDATE_FEED_URL, DESKTOP_ACQUIRE_LIMITS.maxFeedBytes), target);
  const stableIsNewer = compareToInstalled(installed, stable.version) === "newer";
  if (stableIsNewer) admitDesktopCandidate(stable, target, publicKey);
  if (input.channel === "preview") {
    try {
      const preview = await newestPreview(input, stable.version);
      if (preview) return preview;
    } catch (error) {
      // A person on previews must not get stuck on one, so a newer stable release is offered without the index.
      if (!stableIsNewer) throw error;
      input.log(`The preview channel could not be read (${error instanceof Error ? error.message : String(error)}); using the stable release ${stable.version}.`);
    }
  }
  return stable;
}

/** The newest usable preview above both the installed and the stable version. */
async function newestPreview(input: ResolveInput, stable: string): Promise<DesktopCandidate | null> {
  const { installed, target, publicKey } = input;
  for (const version of listedPreviews(await input.fetch(DESKTOP_RELEASE_INDEX_URL, DESKTOP_ACQUIRE_LIMITS.maxIndexBytes))) {
    if (compareToInstalled(installed, version) !== "newer" || compareToInstalled(stable, version) !== "newer") return null;
    let feed: Uint8Array;
    try { feed = await input.fetch(desktopAssetUrl(version, "latest.json"), DESKTOP_ACQUIRE_LIMITS.maxFeedBytes); }
    catch (error) {
      // The index also lists tags whose release is still a draft, for example one that is held.
      if (error instanceof DesktopAcquireError && error.status === 404) continue;
      throw error;
    }
    const candidate = parseDesktopFeed(feed, target, version);
    admitDesktopCandidate(candidate, target, publicKey);
    return candidate;
  }
  return null;
}
